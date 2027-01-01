// Shared by policy validation, the setup wizard and the growth workers.
// Keep this module independent of the optional runtime and the control DB.
export const defaultGrowthCron = '0 3 * * *';
export const defaultGrowthTimezone = 'Asia/Tokyo';

export function growthTimezone(env: NodeJS.ProcessEnv) {
  return env.GROWTH_TIMEZONE?.trim() || defaultGrowthTimezone;
}

export const growthLimits = {
  GROWTH_MAX_EXPERIMENTS: { initial: 6, max: 1_000_000_000 },
  GROWTH_MAX_COMMITS_PER_DAY: { initial: 3, max: 1_000_000_000 },
  GROWTH_MAX_RUNTIME_MINUTES: { initial: 30, max: 1440 },
  GROWTH_MAX_RETRIES: { initial: 2, max: 5 },
  GROWTH_CANDIDATES: { initial: 3, max: 5 },
  GROWTH_ROLLBACK_MIN_SAMPLES: { initial: 20, max: 1_000_000_000 },
  GROWTH_ROLLBACK_DROP_PERCENT: { initial: 20, max: 100 },
  GROWTH_STALE_DAYS: { initial: 90, max: 3650 },
} as const;

type GrowthLimitKey = keyof typeof growthLimits;
export const growthLimitKeys = Object.keys(growthLimits) as GrowthLimitKey[];

export function validGrowthLimit(key: GrowthLimitKey, value: string) {
  return /^\d+$/.test(value) && Number(value) <= growthLimits[key].max;
}

export function growthLimit(env: NodeJS.ProcessEnv, key: GrowthLimitKey) {
  const value = env[key];
  if (value === undefined || value === '') return growthLimits[key].initial;
  if (!validGrowthLimit(key, value)) throw new Error('Invalid ' + key);
  return Number(value);
}
