import { logger } from '@librechat/data-schemas';
import type { CostTier } from 'librechat-data-provider';

export type FeatureKey = 'agents' | 'image_gen' | 'voice' | 'web_search';

export interface ModelEntry {
  cost_tier: CostTier;
  feature?: FeatureKey;
}

/**
 * Registry of known models → { cost_tier, feature? }.
 * Seeded from graupel.yaml.example across 5 providers.
 *
 * cheap: gpt-5-mini, claude-haiku-4-5, gemini-2.5-flash, gemini-2.5-flash-lite, grok-3-mini, deepseek-chat
 * mid:   claude-sonnet-4-5, gemini-2.5-pro, grok-4, deepseek-reasoner
 * expensive: gpt-5, claude-opus-4-5
 */
export const MODEL_REGISTRY: Record<string, ModelEntry> = {
  // OpenAI — GPT-5 family
  'gpt-5': { cost_tier: 'expensive' },
  'gpt-5-mini': { cost_tier: 'cheap' },

  // Anthropic — Claude family
  'claude-haiku-4-5': { cost_tier: 'cheap' },
  'claude-sonnet-4-5': { cost_tier: 'mid' },
  'claude-opus-4-5': { cost_tier: 'expensive' },

  // Google — Gemini 2.5 family
  'gemini-2.5-flash': { cost_tier: 'cheap' },
  'gemini-2.5-flash-lite': { cost_tier: 'cheap' },
  'gemini-2.5-pro': { cost_tier: 'mid' },

  // xAI — Grok family
  'grok-3-mini': { cost_tier: 'cheap' },
  'grok-4': { cost_tier: 'mid' },

  // DeepSeek
  'deepseek-chat': { cost_tier: 'cheap' },
  'deepseek-reasoner': { cost_tier: 'mid' },
};

/** Returns the cost tier for a model ID. Falls back to 'mid' and warns for unknown models. */
export function getModelTier(modelId: string): CostTier {
  const entry = MODEL_REGISTRY[modelId];
  if (!entry) {
    logger.warn('[modelRegistry] unknown model, defaulting to mid tier', modelId);
    return 'mid';
  }
  return entry.cost_tier;
}
