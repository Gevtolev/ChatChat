import { logger } from '@librechat/data-schemas';
import { CREDIT_DISPLAY_DIVISOR } from 'librechat-data-provider';
import type { PlanCode } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import type { ISubscriptionLean, IQuotaLean } from '@librechat/data-schemas';
import { getActiveSubscription } from './applyPlanChange';
import { isEnabled } from '~/utils';
import { PLANS } from './plans';
import { analytics } from '~/analytics';
import { getModelTier } from './modelRegistry';
import type { FeatureKey } from './modelRegistry';

export interface GatingDeps {
  getActiveSubscriptionRecord: (userId: Types.ObjectId) => Promise<ISubscriptionLean | null>;
  /** Returns the user's spendable tokenCredits, resetting them to the plan's
   *  grant first when a month has elapsed. It never *decrements*: the charge
   *  happens in `spendTokens` once the generation has finished and its real
   *  token counts are known, and a gate that also debited would bill every turn
   *  twice. */
  refreshMonthlyGrant: (args: {
    userId: Types.ObjectId;
    credits: number;
  }) => Promise<number | null>;
  /** Price per token for the model being called, used to estimate this call's
   *  cost before it runs. */
  getMultiplier: (params: {
    model?: string;
    endpoint?: string;
    tokenType?: 'prompt' | 'completion';
    inputTokenCount?: number;
    endpointTokenConfig?: Record<string, Record<string, number>> | null;
  }) => number;
  /** Only used for `lifetime_message_limit` (the free tier). Credit-metered
   *  plans never touch it. */
  incrementQuota: (args: {
    userId: Types.ObjectId;
    periodStart: Date;
    limit: number;
  }) => Promise<IQuotaLean | null>;
}

/** Fixed `period_start` for the never-resetting free-tier counter. */
const LIFETIME_EPOCH = new Date(0);

/**
 * Checks whether a user is allowed to use a model (and optional feature).
 *
 * Throws `Error(JSON.stringify({ code, ... }))` on denial — callers parse the
 * JSON payload to extract `code` and surface the right UI message. Returns the
 * plan it resolved, which the caller would otherwise have to look up again.
 *
 * Four denial codes (lowercase, matching the future ErrorTypes enum values):
 *   - 'upgrade_required_model'  — model tier blocked by current plan
 *   - 'feature_not_available'   — feature flag disabled on current plan
 *   - 'upgrade_required_quota'  — message quota exhausted for the current period
 *   - 'insufficient_credits'    — credit allowance cannot cover this call
 */
export async function checkBillingAccess(
  args: {
    userId: string | Types.ObjectId;
    modelId: string;
    /** Visitors always retain model and feature restrictions during test bypass. */
    isGuest?: boolean;
    featureFlag?: FeatureKey;
    /**
     * Prompt tokens this call is about to send, for refusing one the balance
     * cannot cover. Optional: a caller that cannot estimate skips the check
     * rather than blocking, since a missing number is not evidence of anything.
     */
    promptTokens?: number;
    endpoint?: string;
    endpointTokenConfig?: Record<string, Record<string, number>> | null;
  },
  deps: GatingDeps,
): Promise<PlanCode> {
  const userId =
    typeof args.userId === 'string' ? (args.userId as unknown as Types.ObjectId) : args.userId;

  const sub = await getActiveSubscription(userId, deps);

  /** A `plan_code` with no entry in `PLANS` used to read as `undefined` and
   *  throw on the next line — meaning every message that user sent returned a
   *  500, with nothing naming the cause. Retiring a plan code is what creates
   *  that row: the schema enum only constrains writes, so rows written before
   *  the code was removed survive and keep resolving to nothing. Replacing
   *  `pro_m`/`pro_q`/`pro_h` with the Plus/Pro/Max tiers was exactly that
   *  change, and it was safe only because those three had no rows.
   *
   *  Fall back to `free` rather than to the old crash: it matches what an
   *  account with no subscription at all already gets, and least privilege is
   *  the right default for a plan we cannot identify. Logged at warn because a
   *  user silently downgraded is a support ticket nobody can otherwise explain. */
  const plan = PLANS[sub.plan_code] ?? PLANS.free;
  if (PLANS[sub.plan_code] === undefined) {
    logger.warn(
      `[checkBillingAccess] unknown plan_code '${sub.plan_code}' for user ${String(userId)} — falling back to free`,
    );
  }

  /**
   * Testing-phase escape hatch. It exempts tier, feature and credit
   * enforcement — but never the free tier's message cap, which is checked
   * below regardless.
   *
   * That asymmetry is the point: the cap is the free tier's *only* limit, so a
   * flag meant for testing would otherwise turn every free account into
   * unmetered access. Everything else it switches off is recoverable; that one
   * is not.
   */
  const bypassEnforcement = isEnabled(process.env.DISABLE_BILLING_GATING);

  if (!bypassEnforcement || args.isGuest === true) {
    const tier = getModelTier(args.modelId);

    if (!plan.allowed_cost_tiers.includes(tier)) {
      throw new Error(
        JSON.stringify({
          code: 'upgrade_required_model',
          current_plan: plan.code,
          required_tier: tier,
        }),
      );
    }

    if (args.featureFlag !== undefined && !plan.features[args.featureFlag]) {
      throw new Error(JSON.stringify({ code: 'feature_not_available', feature: args.featureFlag }));
    }
  }

  /** A message-count cap is a product rule, not a billing allowance: the free
   *  tier is measured in messages people can understand rather than in credits
   *  they cannot, and it holds even with billing gating disabled. Counted
   *  atomically so concurrent requests cannot overrun it. */
  if (plan.lifetime_message_limit > 0) {
    const q = await deps.incrementQuota({
      userId,
      periodStart: LIFETIME_EPOCH,
      limit: plan.lifetime_message_limit,
    });
    if (q === null) {
      /** The free tier's message cap, not a spent paid allowance — the two are
       *  separate product decisions and the upgrade funnel needs to tell them
       *  apart. This one *is* the conversion moment. */
      analytics.quotaExhausted(String(userId), {
        plan: plan.code,
        limit_type: 'trial_messages',
      });
      throw new Error(
        JSON.stringify({
          code: 'upgrade_required_quota',
          used: plan.lifetime_message_limit,
          limit: plan.lifetime_message_limit,
        }),
      );
    }
  }

  if (bypassEnforcement) {
    return plan.code;
  }

  /** Plans that grant credits are metered by balance. A missing Balance row
   *  reads as zero rather than as unlimited — a user whose grant never landed
   *  must be told to upgrade, not handed free capacity.
   *
   *  This is also where the monthly reset lands. Doing it on read means the
   *  allowance renews on the user's next request rather than on a cron tick, so
   *  there is no scheduler to run, and an account nobody uses costs no writes. */
  if (plan.monthly_token_credits > 0) {
    const credits =
      (await deps.refreshMonthlyGrant({
        userId,
        credits: plan.monthly_token_credits,
      })) ?? 0;
    /**
     * Refuse a call the balance cannot cover, not merely one made at zero.
     *
     * Spending clamps at zero, so a user with one credit left could start a
     * request costing millions and we would absorb the difference. Estimating
     * from the prompt is what upstream's `checkBalance` does and the only part
     * of that system worth borrowing — its refill increments where ours
     * overwrites, which would roll over credits we sell as expiring.
     *
     * Prompt tokens only. Completion length is unknowable beforehand, so this
     * bounds the overdraft rather than eliminating it; a caller that cannot
     * estimate at all falls back to the old `<= 0` behaviour.
     */
    const estimatedCost =
      args.promptTokens != null && args.promptTokens > 0
        ? args.promptTokens *
          Math.abs(
            deps.getMultiplier({
              model: args.modelId,
              endpoint: args.endpoint,
              tokenType: 'prompt',
              endpointTokenConfig: args.endpointTokenConfig,
              /** Selects the premium long-context rate where a model has one.
               *  Omitting it priced every call at the base rate — under-
               *  estimating precisely the large prompts this check exists to
               *  catch, and by the widest margin. */
              inputTokenCount: args.promptTokens,
            }),
          )
        : 0;

    if (credits <= 0 || credits < estimatedCost) {
      /**
       * Its own code rather than `upgrade_required_quota`, which is a *message*
       * count — the free tier's, and the only thing its wording fits.
       * Reusing it here told a paying customer they had "reached your quota of
       * 14950000 messages", a sentence that is wrong about the unit, the number
       * and, when the balance merely cannot cover one large prompt, the fact.
       *
       * Reported in display credits because that is the only unit the user has
       * ever been shown; the client has no divisor until entitlements load, and
       * an error must not depend on a separate request having succeeded.
       */
      /** Answers "is the allowance set right?" — `credits_at_block` shows
       *  whether people stop at zero or are refused while still holding a
       *  balance too small for the model they picked. */
      analytics.quotaExhausted(String(userId), {
        plan: plan.code,
        limit_type: 'credits',
        credits_at_block: Math.max(0, Math.floor(credits / CREDIT_DISPLAY_DIVISOR)),
      });
      throw new Error(
        JSON.stringify({
          code: 'insufficient_credits',
          remaining: Math.max(0, Math.floor(credits / CREDIT_DISPLAY_DIVISOR)),
          required: Math.ceil(estimatedCost / CREDIT_DISPLAY_DIVISOR),
        }),
      );
    }
  }

  /** The resolved plan, so callers that already paid for this lookup can label
   *  telemetry with it instead of querying the subscription a second time. */
  return plan.code;
}
