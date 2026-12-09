import type { QuotaProvider, QuotaSnapshot, ResetInventory } from "./quota.ts";

export const RESET_REDEEM_USED_PERCENT = 90;
export const RESET_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1_000;
const MILLISECONDS_PER_MINUTE = 60_000;
const FULL_PERCENT = 100;

export type ResetBalance = {
  adjustedPaceGap: number;
  resetAdjusted: boolean;
  resetInventory: string | null;
  resetWarnings: string[];
};

type ResetCredit = ResetInventory["credits"][number];

function usableCredits(
  resets: ResetInventory | undefined,
  now: number,
): ResetCredit[] {
  if (!resets || resets.available <= 0) return [];
  return resets.credits
    .filter(({ expiresAt }) => Date.parse(expiresAt) > now)
    .sort(
      (left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt),
    );
}

function adjustedGap(
  pool: QuotaProvider,
  covering: ResetCredit | undefined,
  now: number,
): Pick<ResetBalance, "adjustedPaceGap" | "resetAdjusted"> {
  const expiry = Date.parse(covering?.expiresAt ?? "");
  const refresh = Date.parse(pool.weeklyResetsAt);
  const windowLength =
    (pool.weeklyWindowMinutes ?? 0) * MILLISECONDS_PER_MINUTE;
  const start = refresh - windowLength;
  const resetAdjusted =
    windowLength > 0 && expiry > now && expiry < refresh && expiry > start;
  const adjustedPaceGap = resetAdjusted
    ? Math.min(
        FULL_PERCENT,
        ((pool.weeklyUsedPercent + pool.paceGap) * windowLength) /
          (expiry - start),
      ) - pool.weeklyUsedPercent
    : pool.paceGap;
  return { adjustedPaceGap, resetAdjusted };
}

function redeemWarnings(
  pool: QuotaProvider,
  usable: ResetCredit[],
  nextExpiry: string,
  now: number,
): string[] {
  const nearLimit =
    pool.weeklyUsedPercent >= RESET_REDEEM_USED_PERCENT &&
    usable.some(({ coverage }) => coverage === "weekly");
  const expiring = usable.some(
    ({ expiresAt }) => Date.parse(expiresAt) - now <= RESET_EXPIRY_WARNING_MS,
  );
  if (!nearLimit && !expiring) return [];
  return [
    `${pool.resets?.available} resets left, next expires ${nextExpiry}; redeem manually when near the limit`,
  ];
}

function inventoryLabel(
  resets: ResetInventory | undefined,
  nextExpiry: string,
): string | null {
  if (!resets) return null;
  const coverage = resets.credits.some((credit) => credit.coverage === "weekly")
    ? "weekly coverage"
    : "coverage unknown";
  return `${resets.available} resets; next expiry ${nextExpiry}; ${coverage}; observed ${resets.observedAt}`;
}

export function resetBalance(
  pool: QuotaProvider,
  now = Date.now(),
): ResetBalance {
  const usable = usableCredits(pool.resets, now);
  const covering = usable.find(({ coverage }) => coverage === "weekly");
  const nextExpiry =
    usable[0]?.expiresAt ?? pool.resets?.expiryText ?? "unknown";
  return {
    ...adjustedGap(pool, covering, now),
    resetInventory: inventoryLabel(pool.resets, nextExpiry),
    resetWarnings: redeemWarnings(pool, usable, nextExpiry, now),
  };
}

export function resetAwareQuota(
  quota: QuotaSnapshot,
  now = Date.now(),
): QuotaSnapshot {
  return Object.fromEntries(
    Object.entries(quota).map(([harness, pool]) => [
      harness,
      pool ? { ...pool, ...resetBalance(pool, now) } : pool,
    ]),
  );
}

export function resetWarnings(
  quota: QuotaSnapshot | null,
  now = Date.now(),
): string[] {
  return Object.entries(quota ?? {}).flatMap(([harness, pool]) =>
    pool
      ? resetBalance(pool, now).resetWarnings.map(
          (warning) => `${harness}: ${warning}`,
        )
      : [],
  );
}
