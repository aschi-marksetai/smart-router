import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreEnvironmentVariable } from "./environment.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { guardSubagent, hookOutput } from "../src/guard.ts";
import {
  normalizeCodexbar,
  readCachedQuota,
  type QuotaProvider,
} from "../src/quota.ts";
import {
  resetAwareQuota,
  resetBalance,
  resetWarnings,
  RESET_EXPIRY_WARNING_MS,
} from "../src/resets.ts";
import { formatStats, statsReport, statsWindow } from "../src/stats.ts";
import fixtures from "./fixtures/codexbar/resets.json";

const NOW = Date.parse("2099-01-04T00:00:00Z");
function pool(): QuotaProvider {
  const normalized = normalizeCodexbar(fixtures.codex, NOW);
  if (!normalized) throw new Error("invalid fixture");
  return normalized;
}

test("normalizes Codex credits and Claude text without inferring coverage or dates", () => {
  const codex = pool();
  expect(codex.resets).toEqual({
    available: 2,
    credits: [
      { expiresAt: "2099-01-06T00:00:00Z", coverage: "weekly" },
      { expiresAt: "2099-01-05T00:00:00Z", coverage: "weekly" },
    ],
    expiryText: null,
    observedAt: new Date(NOW).toISOString(),
  });
  const claude = normalizeCodexbar(fixtures.claude, NOW);
  expect(claude?.resets).toEqual({
    available: 1,
    credits: [],
    expiryText: "Expires Jan 5 at 2:00 PM",
    observedAt: new Date(NOW).toISOString(),
  });
  expect(claude?.resetInventory).toContain("coverage unknown");
  expect(claude?.adjustedPaceGap).toBe(-30);
  const invalid = structuredClone(fixtures.codex);
  invalid.usage.codexResetCredits.credits[0].status = "redeemed";
  invalid.usage.codexResetCredits.credits[1].expires_at = "invalid";
  expect(normalizeCodexbar(invalid, NOW)?.resets?.credits).toEqual([]);
  invalid.usage.codexResetCredits.credits = [];
  expect(
    normalizeCodexbar(
      { ...invalid, usage: { ...invalid.usage, codexResetCredits: {} } },
      NOW,
    )?.resets?.credits,
  ).toEqual([]);
  invalid.usage.codexResetCredits.credits = [
    {
      ...fixtures.codex.usage.codexResetCredits.credits[0],
      title: "Unknown reset",
    },
  ];
  expect(normalizeCodexbar(invalid, NOW)?.resets?.credits[0].coverage).toBe(
    "unknown",
  );
  for (const details of [
    [null],
    [{ rows: null }],
    [
      {
        rows: [
          null,
          {},
          { label: "Limit Reset Credits", value: "unavailable" },
        ],
      },
    ],
  ])
    expect(
      normalizeCodexbar(
        { ...fixtures.claude, usage: { ...fixtures.claude.usage, details } },
        NOW,
      )?.resets,
    ).toBeUndefined();
  const withoutText = { label: "Limit Reset Credits", value: "0 available" };
  expect(
    normalizeCodexbar(
      {
        ...fixtures.claude,
        usage: { ...fixtures.claude.usage, details: [{ rows: [withoutText] }] },
      },
      NOW,
    )?.resets?.expiryText,
  ).toBeNull();
});

test("adjusts once for the earliest usable weekly expiry before refresh", () => {
  const original = pool();
  expect(resetBalance(original, NOW)).toMatchObject({
    adjustedPaceGap: -7.5,
    resetAdjusted: true,
  });
  for (const expiresAt of [
    "2099-01-09T00:00:00Z",
    original.weeklyResetsAt,
    new Date(NOW).toISOString(),
    "2099-01-03T00:00:00Z",
  ])
    expect(
      resetBalance(
        {
          ...original,
          resets: {
            ...original.resets!,
            credits: [{ coverage: "weekly", expiresAt }],
          },
        },
        NOW,
      ),
    ).toMatchObject({ adjustedPaceGap: -30, resetAdjusted: false });
  expect(
    resetBalance({ ...original, weeklyWindowMinutes: undefined }, NOW)
      .resetAdjusted,
  ).toBe(false);
  expect(
    resetBalance(
      { ...original, resets: { ...original.resets!, available: 0 } },
      NOW,
    ).resetAdjusted,
  ).toBe(false);
  expect(
    resetBalance(
      {
        ...original,
        resets: {
          ...original.resets!,
          credits: [{ coverage: "unknown", expiresAt: "2099-01-05T00:00:00Z" }],
        },
      },
      NOW,
    ).adjustedPaceGap,
  ).toBe(-30);
  expect(resetBalance({ ...original, paceGap: 40 }, NOW).adjustedPaceGap).toBe(
    40,
  );
  expect(
    resetBalance({ ...original, resets: undefined }, NOW).resetInventory,
  ).toBeNull();
  expect(
    resetAwareQuota({ codex: original, claude: null }, NOW).claude,
  ).toBeNull();
  expect(resetWarnings(null, NOW)).toEqual([]);
});

test("warns inclusively at 90 percent and 24 hours, never for expired or unknown coverage text", () => {
  const original = pool();
  const beforeExpiryWarning = NOW - 1;
  expect(
    resetBalance({ ...original, weeklyUsedPercent: 89.9 }, beforeExpiryWarning)
      .resetWarnings,
  ).toEqual([]);
  expect(
    resetBalance({ ...original, weeklyUsedPercent: 90 }, beforeExpiryWarning)
      .resetWarnings[0],
  ).toContain("2 resets left, next expires 2099-01-05T00:00:00Z");
  expect(resetBalance(original, NOW).resetWarnings[0]).toContain(
    "redeem manually",
  );
  const expiry = Date.parse("2099-01-05T00:00:00Z");
  expect(expiry - NOW).toBe(RESET_EXPIRY_WARNING_MS);
  expect(
    resetBalance(original, Date.parse("2099-01-07T00:00:00Z")).resetWarnings,
  ).toEqual([]);
  expect(
    resetBalance(normalizeCodexbar(fixtures.claude, NOW)!, NOW).resetWarnings,
  ).toEqual([]);
  expect(
    resetBalance(
      { ...original, resets: { ...original.resets!, credits: [] } },
      NOW,
    ).resetInventory,
  ).toContain("next expiry unknown");
});

test("guard and stats share the adjusted gap and expose manual reset guidance", async () => {
  const quota = {
    codex: pool(),
    claude: { ...pool(), resets: undefined, paceGap: 30 },
  };
  const decision = await guardSubagent(
    { harness: "codex" },
    {
      loadConfig: async () => ({
        ...DEFAULT_CONFIG,
        harnesses: { codex: { enabled: true }, claude: { enabled: true } },
      }),
      readQuota: async () => ({ quota, ageMs: 0 }),
      now: () => NOW,
    },
  );
  expect(decision.decision).toBe("warn");
  expect(hookOutput(decision)).toContain("2 resets left");
  const otherPool = await guardSubagent(
    { harness: "claude" },
    {
      loadConfig: async () => DEFAULT_CONFIG,
      readQuota: async () => ({ quota, ageMs: 0 }),
      now: () => NOW,
    },
  );
  expect(otherPool).toEqual({ decision: "allow", message: "" });
  const denied = await guardSubagent(
    { harness: "codex" },
    {
      loadConfig: async () => ({
        ...DEFAULT_CONFIG,
        harnesses: { codex: { enabled: true }, claude: { enabled: true } },
      }),
      readQuota: async () => ({
        quota: { ...quota, codex: { ...quota.codex, paceGap: -50 } },
        ageMs: 0,
      }),
      now: () => NOW,
    },
  );
  expect(denied.decision).toBe("deny");
  expect(denied.message).toContain("2 resets left");
  const report = statsReport({
    entries: [],
    window: statsWindow({}, null, NOW),
    quota,
    pinWarnings: [],
    guardDecisions: [],
    externalCostUsd: {},
    now: NOW,
  });
  expect(report.pools.codex.paceGap).toBe(-7.5);
  const text = formatStats(report);
  expect(text).toContain("Router comparison");
  expect(text).toContain("reset-adjusted");
  expect(text).toContain("observed 2099-01-04");
  expect(text).toContain("WARNING: 2 resets left");
});

test("cache retains inventory and reevaluates expiry; old cache without resets still loads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-router-resets-"));
  const previous = process.env.SMART_ROUTER_STATE_DIR;
  process.env.SMART_ROUTER_STATE_DIR = directory;
  const quota = { codex: pool() };
  let fetches = 0;
  const read = (now: number) =>
    readCachedQuota(DEFAULT_CONFIG, 4 * RESET_EXPIRY_WARNING_MS, {
      now: () => now,
      getQuota: async () => {
        fetches++;
        return quota;
      },
    });
  try {
    await read(NOW);
    expect(
      JSON.parse(await readFile(join(directory, "quota-cache.json"), "utf8"))
        .quota.codex.resets.available,
    ).toBe(2);
    const expired = await read(NOW + 3 * RESET_EXPIRY_WARNING_MS);
    if ("error" in expired.quota) throw new Error("expected snapshot");
    expect(expired.quota.codex?.resetAdjusted).toBe(false);
    expect(fetches).toBe(1);
    const {
      resets,
      weeklyWindowMinutes,
      adjustedPaceGap,
      resetAdjusted,
      resetInventory,
      resetWarnings,
      ...old
    } = pool();
    await writeFile(
      join(directory, "quota-cache.json"),
      JSON.stringify({ fetchedAt: NOW, quota: { codex: old } }),
    );
    const cached = await read(NOW);
    if ("error" in cached.quota) throw new Error("expected old snapshot");
    expect(cached.quota.codex?.paceGap).toBe(-30);
    expect(cached.quota.codex?.adjustedPaceGap).toBe(-30);
    expect(cached.quota.codex?.resets).toBeUndefined();
  } finally {
    restoreEnvironmentVariable("SMART_ROUTER_STATE_DIR", previous);
    await rm(directory, { recursive: true, force: true });
  }
});
