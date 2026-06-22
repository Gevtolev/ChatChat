import type { Types } from 'mongoose';
import type { ISubscriptionLean, IQuotaLean } from '@librechat/data-schemas';
import { getActiveSubscription } from './applyPlanChange';
import { PLANS } from './plans';
import { getModelTier } from './modelRegistry';
import type { FeatureKey } from './modelRegistry';

export interface GatingDeps {
  getActiveSubscriptionRecord: (userId: Types.ObjectId) => Promise<ISubscriptionLean | null>;
  incrementQuota: (args: {
    userId: Types.ObjectId;
    periodStart: Date;
    limit: number;
  }) => Promise<IQuotaLean | null>;
}

/**
 * Checks whether a user is allowed to use a model (and optional feature).
 *
 * Throws `Error(JSON.stringify({ code, ... }))` on denial — callers parse the
 * JSON payload to extract `code` and surface the right UI message.
 *
 * Three denial codes (lowercase, matching the future ErrorTypes enum values):
 *   - 'upgrade_required_model'  — model tier blocked by current plan
 *   - 'feature_not_available'   — feature flag disabled on current plan
 *   - 'upgrade_required_quota'  — monthly message quota exhausted
 */
export async function checkBillingAccess(
  args: { userId: string | Types.ObjectId; modelId: string; featureFlag?: FeatureKey },
  deps: GatingDeps,
): Promise<void> {
  const userId =
    typeof args.userId === 'string' ? (args.userId as unknown as Types.ObjectId) : args.userId;

  const sub = await getActiveSubscription(userId, deps);
  const plan = PLANS[sub.plan_code];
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

  if (plan.monthly_message_limit > 0) {
    const q = await deps.incrementQuota({
      userId,
      periodStart: sub.current_period_start,
      limit: plan.monthly_message_limit,
    });
    if (q === null) {
      throw new Error(
        JSON.stringify({
          code: 'upgrade_required_quota',
          used: plan.monthly_message_limit,
          limit: plan.monthly_message_limit,
        }),
      );
    }
  }
}
