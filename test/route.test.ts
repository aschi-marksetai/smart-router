import { restoreEnvironmentVariable } from "./environment.ts";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig, type Config } from "../src/config.ts";
import type { DoctorResult } from "../src/doctor.ts";
import type { QuotaProvider } from "../src/quota.ts";
import {
  CODEX_DANGER_FULL_ACCESS_SANDBOX,
  CODEX_WORKSPACE_WRITE_SANDBOX,
  chooseCodexSandbox,
  defaultRouteDeps,
  needsStoppingPoint,
  parseJevReply,
  pinnedRoute,
  readPreferencesSnapshot,
  savePreferencesSnapshot,
  previousAttemptFrom,
  route,
  shouldUseClaudeBrowser,
  type JevClient,
  type RouteDeps,
  type RouteOptions,
  OPENROUTER_SYSTEM_ONE_URL,
  OPENROUTER_ZDR_URL,
  routeQuestions,
  isRouteRecord,
  routeSummary,
} from "../src/route.ts";

const detection: DoctorResult = {
  jev: { provider: "typesafe", keyEnv: "TYPESAFE_API_KEY", keySet: false },
  harnesses: {
    claude: { installed: true, version: "1", authed: true },
    codex: { installed: true, version: "1", authed: true },
    pi: { installed: true, version: "1", authed: true },
  },
  providers: {},
  codexbar: { installed: true },
  candidates: [
    "claude:opus@high",
    "codex:terra@high",
    "pi:openrouter/model@medium",
  ],
  availableModels: [],
};

const config: Config = {
  ...DEFAULT_CONFIG,
  harnesses: {
    claude: { enabled: true, auth: "subscription" },
    codex: { enabled: true, auth: "subscription" },
    pi: { enabled: true },
  },
  models: [
    {
      id: "claude:opus",
      harness: "claude",
      model: "opus",
      tier: 4,
      efforts: ["high"],
    },
    {
      id: "codex:terra",
      harness: "codex",
      model: "terra",
      tier: 2,
      efforts: ["low", "high"],
    },
    {
      id: "pi:openrouter/model",
      harness: "pi",
      model: "openrouter/model",
      vendor: "example",
      family: "example",
      efforts: ["medium"],
    },
  ],
  defaultModelId: "codex:terra",
  defaultEffort: "high",
};

function pool(
  weeklyUsedPercent: number,
  paceGap = 0,
  modelWindows: QuotaProvider["modelWindows"] = [],
): QuotaProvider {
  return {
    weeklyUsedPercent,
    weeklyResetsAt: "soon",
    fiveHourUsedPercent: 1,
    pace: "fine",
    paceGap,
    modelWindows,
  };
}

function jevReply(
  choice: string,
  probabilities: Record<string, number> = { [choice]: 0.9 },
  confidence = 0.9,
  effort = "high",
) {
  return {
    model: "jev-test-1",
    answers: {
      model: { choice, confidence, probabilities },
      effort: { choice: effort, probabilities: { [effort]: 1 } },
      needsBrowser: { noul: 0.2 },
      statesStoppingPoint: { noul: 0.8 },
      needsNetwork: { noul: 0.1 },
      needsFullAccess: { noul: 0.1 },
    },
  };
}

function deps(
  overrides: Partial<RouteDeps> = {},
  modelChoice = "claude:opus",
): RouteDeps {
  const client: JevClient = {
    systemOne: async () => jevReply(modelChoice),
  };
  return {
    config,
    client,
    doctor: async () => detection,
    getQuota: async () => ({
      quota: { claude: pool(90), codex: pool(10) },
      ageMs: 0,
    }),
    preferences: "prefer subscriptions",
    // 0.99 is above every experiment probability, so both arms are off unless a test says otherwise.
    random: () => 0.99,
    repoContext: async () => null,
    recentOutcomes: async () => ({}),
    savePreferences: async () => {},
    ...overrides,
  };
}

function record(result: Awaited<ReturnType<typeof route>>) {
  if (!("pick" in result)) throw new Error("expected a route record");
  return result;
}

test("reads route preferences and treats a missing file as empty", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-router-route-"));
  const previous = process.env.SMART_ROUTER_CONFIG_DIR;
  process.env.SMART_ROUTER_CONFIG_DIR = directory;
  try {
    const preferences = defaultRouteDeps(config).preferences;
    if (typeof preferences !== "function")
      throw new Error("missing preferences loader");
    expect(await preferences()).toBe("");
    await writeFile(join(directory, "preferences.md"), "prefer Codex");
    expect(await preferences()).toBe("prefer Codex");
    await rm(join(directory, "preferences.md"));
    await mkdir(join(directory, "preferences.md"));
    await expect(preferences()).rejects.toThrow();
  } finally {
    restoreEnvironmentVariable("SMART_ROUTER_CONFIG_DIR", previous);
    await rm(directory, { recursive: true, force: true });
  }
});

test("matches confidential path globs", async () => {
  const result = await route(
    "task",
    { cwd: "/work/secret/task", dryRun: true },
    deps({
      config: { ...config, rules: { confidentialPathGlobs: ["**/secret/**"] } },
    }),
  );
  expect(
    "preferences" in result && result.candidates.map(({ id }) => id),
  ).toEqual(["claude:opus", "codex:terra", "pi:openrouter/model"]);
});

test("applies quota and confidential rules", async () => {
  const result = await route(
    "task",
    { confidential: true },
    deps({
      config: { ...config, rules: { quotaCutoffPercent: { claude: 85 } } },
    }),
  );
  expect("candidates" in result && result.candidates).toEqual([
    "codex:terra",
    "pi:openrouter/model",
  ]);
});

test("matches configured confidential model patterns", async () => {
  const result = await route(
    "task",
    { confidential: true },
    deps({
      config: {
        ...config,
        rules: { confidentialExcludedModels: ["codex:*", "pi:openrouter/*"] },
      },
    }),
  );
  expect("candidates" in result && result.candidates).toEqual(["claude:opus"]);
});

function candidateIds(result: Awaited<ReturnType<typeof route>>): string[] {
  return "preferences" in result
    ? result.candidates.map(({ id }) => id)
    : result.candidates;
}

test.each([
  ["router effort", "codex:terra", 0.9, false, false],
  ["hard review", "codex:sol", 0.9, false, false],
  ["low confidence", "codex:terra", 0.1, false, false],
  ["offline", "codex:terra", 0.9, true, true],
  ["pick outside scope", "claude:opus", 0.9, false, true],
])(
  "Codex scope preserves routing and fallback: %s",
  async (name, choice, confidence, offline, fellBack) => {
    const result = await route(
      "Review the change; stop after the review.",
      { harnessOnly: "codex", hint: name },
      deps({
        config: {
          ...config,
          defaultModelId: "claude:opus",
          rules: { confidenceFloor: 0.5 },
          models: [
            ...config.models,
            { ...config.models[1], id: "codex:sol", model: "sol" },
          ],
        },
        doctor: async () => ({
          ...detection,
          candidates: [...detection.candidates, "codex:sol@high"],
        }),
        client: {
          systemOne: async (request) => {
            expect(
              request.state.candidates.map(({ harness }) => harness),
            ).toEqual(["codex", "codex"]);
            if (offline) throw new Error("offline");
            return jevReply(
              choice,
              { [choice]: 0.9 },
              confidence,
              name === "hard review" ? "high" : "low",
            );
          },
        },
      }),
    );
    expect(result).toMatchObject({
      pick: `${fellBack ? "codex:terra" : choice}@${fellBack || name === "hard review" ? "high" : "low"}`,
      candidates: ["codex:terra", "codex:sol"],
      fellBack,
      lowConfidence: name === "low confidence",
    });
  },
);

test.each([false, true])(
  "Codex scope fails without candidates (dryRun=%s)",
  async (dryRun) => {
    await expect(
      route(
        "review",
        { harnessOnly: "codex", dryRun },
        deps({
          config: {
            ...config,
            rules: {
              confidentialPathGlobs: ["**"],
              confidentialExcludedModels: ["codex:*"],
            },
          },
        }),
      ),
    ).rejects.toThrow("No route candidates available for harness codex");
  },
);

test("Claude scope and claudeOnly retain Claude candidates and fallback", async () => {
  for (const options of [
    { harnessOnly: "claude" },
    { claudeOnly: true },
  ] as const) {
    const result = await route("review", options, deps({}, "codex:terra"));
    expect(result).toMatchObject({
      pick: "claude:opus@high",
      candidates: ["claude:opus"],
      fellBack: true,
    });
  }
});

test("requires cached OpenRouter ZDR models for confidential routing", async () => {
  const previousState = process.env.SMART_ROUTER_STATE_DIR;
  const directory = await mkdtemp(join(tmpdir(), "smart-router-zdr-"));
  process.env.SMART_ROUTER_STATE_DIR = directory;
  let calls = 0;
  const mockFetch = Object.assign(
    async () => {
      calls++;
      if (calls === 2) throw new Error("offline");
      return new Response(JSON.stringify({ data: [{ model_id: "model" }] }));
    },
    { preconnect: () => {} },
  );
  const globalFetch = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
  const zdrConfig = { ...config, rules: { confidentialRequireZdr: true } };
  try {
    const routeConfig = {
      ...zdrConfig,
      models: [
        ...zdrConfig.models,
        {
          ...config.models[2],
          id: "pi:openrouter/other",
          model: "openrouter/other",
        },
      ],
    };
    const doctorWithExtra = async () => ({
      ...detection,
      candidates: [...detection.candidates, "pi:openrouter/other@medium"],
    });
    const routeDeps = deps({
      config: routeConfig,
      doctor: doctorWithExtra,
    });
    const options = { confidential: true, dryRun: true };
    const kept = ["claude:opus", "codex:terra", "pi:openrouter/model"];
    for (let attempt = 0; attempt < 2; attempt++)
      expect(candidateIds(await route("task", options, routeDeps))).toEqual(
        kept,
      );
    expect(calls).toBe(1);
    expect(globalFetch.mock.calls[0][0]).toBe(OPENROUTER_ZDR_URL);
    await rm(join(directory, "openrouter-zdr.json"));
    const failed = await route("task", { confidential: true }, routeDeps);
    expect(candidateIds(failed)).toEqual(["claude:opus", "codex:terra"]);
    expect("reason" in failed && failed.reason).toContain(
      "OpenRouter ZDR list unavailable",
    );
  } finally {
    globalFetch.mockRestore();
    restoreEnvironmentVariable("SMART_ROUTER_STATE_DIR", previousState);
    await rm(directory, { recursive: true, force: true });
  }
});

test("OpenRouter Jev ZDR client sends the direct endpoint request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-router-route-"));
  const previousConfigDirectory = process.env.SMART_ROUTER_CONFIG_DIR;
  process.env.SMART_ROUTER_CONFIG_DIR = directory;
  await writeFile(
    join(directory, "config.json"),
    JSON.stringify({
      jev: { provider: "typesafe", apiKeyEnv: "TYPESAFE_API_KEY" },
    }),
  );
  const loadedConfig = await loadConfig();
  loadedConfig.jev.provider = "openrouter";
  loadedConfig.jev.zdr = true;
  let received:
    { input: string | URL | Request; init?: RequestInit } | undefined;
  const fixture =
    '{"model":"typesafe/jev-1.13-20260917","answers":{"kind":{"type":"choice","choice":"animal","probabilities":{"animal":1,"vehicle":0},"confidence":1}},"usage":{"input_tokens":312,"output_tokens":31,"cost":0.000013104},"id":"gen-dec-1","provider":"TypeSafe"}';
  const client = defaultRouteDeps(
    { ...loadedConfig, jev: config.jev },
    async (input, init) => {
      received = { input, init };
      return new Response(fixture);
    },
  ).client;
  process.env.OPENROUTER_API_KEY = "test-key";
  try {
    const request = {
      state: {
        preferences: "",
        task: "task",
        hint: null,
        cwd: "/",
        quota: null,
        candidates: [],
      },
      model: "typesafe/jev-1.13-20260917",
      questions: routeQuestions([]),
    };
    const response = await client.systemOne(request, loadedConfig.jev);
    expect(received?.input).toBe(OPENROUTER_SYSTEM_ONE_URL);
    expect(received?.init?.headers).toEqual({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(received?.init?.body));
    expect([
      body.model,
      body.state.task,
      "questions" in body,
      body.provider.zdr,
    ]).toEqual(["typesafe/jev-1.13-20260917", "task", true, true]);
    expect(JSON.stringify(response)).toBe(JSON.stringify(JSON.parse(fixture)));
  } finally {
    delete process.env.OPENROUTER_API_KEY;
    restoreEnvironmentVariable(
      "SMART_ROUTER_CONFIG_DIR",
      previousConfigDirectory,
    );
    await rm(directory, { recursive: true });
  }
});

test.each([
  [true, "Jev: claude:opus 0.90 · Claude on pace, Codex on pace"],
  [
    false,
    "Jev: claude:opus 0.90 · quota disabled; quota limits and pace tilt skipped",
  ],
])("reports Jev selection with quota enabled=%s", async (enabled, reason) => {
  const result = await route(
    "task",
    { hint: "why" },
    deps({ config: { ...config, quota: { ...config.quota, enabled } } }),
  );
  expect(result).toMatchObject({
    version: 2,
    kind: "routed",
    pick: "claude:opus@high",
    fellBack: false,
    reason: `${reason} · router incumbent: typesafe/${config.jev.model}`,
    rawPick: "claude:opus",
    tiltChanged: false,
    lowConfidence: false,
    limitsRelaxed: false,
    warnings: [],
  });
  const { inputs } = record(result);
  expect(inputs).toMatchObject({
    hint: "why",
    jevModel: config.jev.model,
    jevServedModel: "jev-test-1",
  });
  expect(inputs.preferencesSha256).toHaveLength(64);
  expect(inputs.quota === null).toBe(!enabled);
  expect(inputs.quotaLatencyMs === null).toBe(!enabled);
  expect(inputs.routingLatencyMs).toBeGreaterThanOrEqual(0);
});

test("keeps the weighted pick below the confidence floor and flags it", async () => {
  const result = await route(
    "task",
    {},
    deps({
      config: { ...config, rules: { confidenceFloor: 0.8 } },
      client: {
        systemOne: async () =>
          jevReply("claude:opus", { "claude:opus": 0.7 }, 0.7),
      },
    }),
  );
  expect(result).toMatchObject({
    kind: "routed",
    pick: "claude:opus@high",
    fellBack: false,
    lowConfidence: true,
  });
  expect(record(result).reason).toContain("low confidence 0.70 (floor 0.80)");
});

test("falls back when Jev gives no probability to an eligible candidate", async () => {
  const result = await route("task", {}, deps({}, "codex:unknown"));
  expect(result).toMatchObject({
    kind: "fallback",
    pick: "codex:terra@high",
    fellBack: true,
    rawPick: null,
    needsBrowser: null,
  });
  expect(record(result).reason).toContain(
    "fallback to codex:terra: Jev picked codex:unknown and gave no probability to an eligible candidate",
  );
});

test("clamps the selected effort to the model's supported efforts", async () => {
  const result = await route(
    "task",
    {},
    deps({
      client: {
        systemOne: async () => ({
          answers: {
            model: {
              choice: "codex:terra",
              confidence: 0.9,
              probabilities: { "codex:terra": 0.9 },
            },
            effort: { choice: "xhigh", probabilities: { xhigh: 1 } },
            needsBrowser: { noul: 0.1 },
            statesStoppingPoint: { noul: 0.8 },
            needsNetwork: { noul: 0 },
            needsFullAccess: { noul: 0 },
          },
        }),
      },
    }),
  );
  expect("pick" in result && result.pick).toBe("codex:terra@high");
});

test("clamps by known effort rank regardless of declaration order", async () => {
  const result = await route(
    "task",
    {},
    deps({
      config: {
        ...config,
        models: [
          {
            id: "codex:terra",
            harness: "codex",
            model: "terra",
            efforts: ["high", "low"],
          },
        ],
      },
      doctor: async () => ({
        ...detection,
        candidates: ["codex:terra@high", "codex:terra@low"],
      }),
      client: {
        systemOne: async () => ({
          answers: {
            model: {
              choice: "codex:terra",
              confidence: 0.9,
              probabilities: { "codex:terra": 0.9 },
            },
            effort: { choice: "xhigh", probabilities: {} },
            needsBrowser: { noul: 0 },
            statesStoppingPoint: { noul: 1 },
            needsNetwork: { noul: 0 },
            needsFullAccess: { noul: 0 },
          },
        }),
      },
    }),
  );
  expect("pick" in result && result.pick).toBe("codex:terra@high");
});

test("clamps using the model's configured effort order", async () => {
  const result = await route(
    "task",
    {},
    deps({
      config: {
        ...config,
        models: [
          {
            id: "codex:terra",
            harness: "codex",
            model: "terra",
            efforts: ["minimal", "standard", "deep"],
          },
        ],
      },
      doctor: async () => ({
        ...detection,
        candidates: [
          "codex:terra@minimal",
          "codex:terra@standard",
          "codex:terra@deep",
        ],
      }),
      client: {
        systemOne: async () => ({
          answers: {
            model: {
              choice: "codex:terra",
              confidence: 0.9,
              probabilities: { "codex:terra": 0.9 },
            },
            effort: { choice: "custom", probabilities: {} },
            needsBrowser: { noul: 0 },
            statesStoppingPoint: { noul: 1 },
            needsNetwork: { noul: 0 },
            needsFullAccess: { noul: 0 },
          },
        }),
      },
    }),
  );
  expect("pick" in result && result.pick).toBe("codex:terra@standard");
});

test("an unavailable default no longer overrides a valid Jev pick", async () => {
  const result = await route(
    "task",
    {},
    deps({ config: { ...config, defaultModelId: "" } }, "codex:terra"),
  );
  expect(result).toMatchObject({ kind: "routed", pick: "codex:terra@high" });
});

test("returns state without calling Jev when dry-running", async () => {
  let called = false;
  const result = await route(
    "task",
    { dryRun: true },
    deps({
      client: {
        systemOne: async () => {
          called = true;
          throw new Error("Jev should not be called during a dry run");
        },
      },
    }),
  );
  expect(called).toBe(false);
  expect("task" in result && result.task).toBe("task");
});

test("falls back when Jev throws", async () => {
  const result = await route(
    "task",
    {},
    deps({
      client: { systemOne: async () => Promise.reject(new Error("offline")) },
    }),
  );
  expect(result).toMatchObject({
    kind: "fallback",
    pick: "codex:terra@high",
    fellBack: true,
    reason: "fallback to codex:terra: offline · Claude on pace, Codex on pace",
    needsBrowser: null,
    statesStoppingPoint: null,
    needsNetwork: null,
    needsFullAccess: null,
  });
});

test("passes through Jev's stopping-point score", async () => {
  const result = await route("task", {}, deps());
  expect("statesStoppingPoint" in result && result.statesStoppingPoint).toBe(
    0.8,
  );
});

test("includes capabilities in Jev candidate descriptions", async () => {
  const client = deps().client;
  await route(
    "task",
    {},
    deps({
      client: {
        systemOne: async (request) => {
          expect(request.questions.model.criteria["claude:opus"]).toContain(
            "logged-in Chrome",
          );
          expect(request.questions.model.criteria["codex:terra"]).toContain(
            "no browser or screenshots",
          );
          return client.systemOne(request);
        },
      },
    }),
  );
});

test("enables Chrome for requested or routed Claude browser work", () => {
  expect(shouldUseClaudeBrowser("claude", undefined, 0.6)).toBe(true);
  expect(shouldUseClaudeBrowser("claude", true, null)).toBe(true);
  expect(shouldUseClaudeBrowser("claude", undefined, 0.5)).toBe(false);
  expect(shouldUseClaudeBrowser("codex", true, 0.9)).toBe(false);
});

test("chooses Codex sandboxes from route scores", () => {
  const defaults = {
    configuredSandbox: CODEX_WORKSPACE_WRITE_SANDBOX,
    autoSandbox: true,
    allowFullAccess: true,
    routingRan: true,
    needsNetwork: 0,
    needsBrowser: 0,
    needsFullAccess: 0,
  };
  const cases = [
    [{ needsFullAccess: 0.6 }, CODEX_DANGER_FULL_ACCESS_SANDBOX, false],
    [{ needsBrowser: 0.6 }, CODEX_DANGER_FULL_ACCESS_SANDBOX, false],
    [{ needsNetwork: 0.6 }, CODEX_WORKSPACE_WRITE_SANDBOX, true],
    [{ autoSandbox: false }, CODEX_WORKSPACE_WRITE_SANDBOX, false],
    [
      { needsNetwork: null, needsFullAccess: null },
      CODEX_WORKSPACE_WRITE_SANDBOX,
      false,
    ],
    [{ callerSandbox: "read-only", needsFullAccess: 0.6 }, "read-only", false],
  ] as const;
  for (const [options, sandbox, usesNetworkAccess] of cases)
    expect(chooseCodexSandbox({ ...defaults, ...options })).toEqual({
      sandbox,
      usesNetworkAccess,
    });
});

test("requires a stopping point only for configured Jev picks", () => {
  const result = {
    pick: "codex:terra@high",
    fellBack: false,
    statesStoppingPoint: 0.4,
  };
  expect(
    needsStoppingPoint(
      { ...config, rules: { stoppingPointRequiredFor: ["codex:terra"] } },
      result,
    ),
  ).toBe(true);
  expect(needsStoppingPoint(config, result)).toBe(false);
  expect(needsStoppingPoint(config, { ...result, fellBack: true })).toBe(false);
});

for (const provider of ["openrouter", "typesafe", "openai"] as const) {
  for (const key of [undefined, ""]) {
    test(`${provider} falls back without a request when the key is ${String(key)}`, async () => {
      const keyEnv =
        provider === "openai"
          ? "OPENAI_API_KEY"
          : provider === "openrouter"
            ? "OPENROUTER_API_KEY"
            : "TYPESAFE_API_KEY";
      const previousKey = process.env[keyEnv];
      restoreEnvironmentVariable(keyEnv, key);
      const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
        new Error("unexpected request"),
      );
      try {
        const routeConfig: Config = {
          ...config,
          jev: { ...config.jev, provider, apiKeyEnv: "", zdr: true },
        };
        const result = await route(
          "task",
          {},
          {
            ...deps(),
            ...defaultRouteDeps(routeConfig),
            doctor: async () => detection,
            getQuota: deps().getQuota,
            preferences: "",
          },
        );
        expect(result).toMatchObject({
          pick: "codex:terra@high",
          fellBack: true,
        });
        expect(record(result).reason).toContain(
          `${keyEnv} is not set (needed by jev.provider=${provider}; checked the environment and the smart-router .env files)`,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
        restoreEnvironmentVariable(keyEnv, previousKey);
      }
    });
  }
}

for (const provider of ["openrouter", "typesafe"] as const) {
  test(`${provider} SDK client uses the configured Jev key when present`, async () => {
    const keyEnv = "SMART_ROUTER_TEST_JEV_KEY";
    const previousKey = process.env[keyEnv];
    process.env[keyEnv] = "test-jev-key";
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ answers: {} }),
    );
    try {
      const routeConfig: Config = {
        ...config,
        jev: { ...config.jev, provider, apiKeyEnv: keyEnv, zdr: false },
      };
      const state = await route("task", { dryRun: true }, deps());
      if (!("preferences" in state)) throw new Error("missing route state");
      const response = await defaultRouteDeps(routeConfig).client.systemOne({
        state,
        model: config.jev.model,
        questions: routeQuestions(state.candidates),
      });
      expect(JSON.stringify(response)).toBe('{"answers":{}}');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        new Headers(fetchSpy.mock.calls[0][1]?.headers).get("authorization"),
      ).toBe("Bearer test-jev-key");
    } finally {
      fetchSpy.mockRestore();
      restoreEnvironmentVariable(keyEnv, previousKey);
    }
  });
}

const balanceConfig: Config = {
  ...config,
  harnesses: {
    claude: { enabled: true, auth: "subscription" },
    codex: { enabled: true, auth: "subscription" },
  },
  // prettier-ignore
  models: [
    { id: "claude:fable", harness: "claude", model: "fable", efforts: ["medium", "high"], tier: 4, taste: true },
    { id: "claude:haiku", harness: "claude", model: "haiku", efforts: ["medium", "high"], tier: 1 },
    { id: "codex:terra", harness: "codex", model: "terra", efforts: ["low", "high", "xhigh", "ultra"], tier: 2 },
    { id: "codex:sol", harness: "codex", model: "sol", efforts: ["high"], tier: 3 },
    { id: "codex:custom", harness: "codex", model: "custom", efforts: ["high"] },
  ],
  rules: {
    quotaCutoffPercent: { claude: 95, codex: 95 },
    modelWindowCutoffPercent: 95,
    paceTilt: 1,
  },
  defaultModelId: "codex:sol",
};
const balanceDetection: DoctorResult = {
  ...detection,
  candidates: balanceConfig.models.flatMap(({ id, efforts }) =>
    efforts.map((effort) => `${id}@${effort}`),
  ),
};
const fableWindow = (usedPercent: number, paceGap = 0) => [
  {
    label: "Fable only",
    usedPercent,
    resetsAt: "soon",
    paceGap,
    models: ["claude:*fable*"],
  },
];

function balanceDeps(
  quota: Record<string, QuotaProvider | null>,
  probabilities: Record<string, number>,
  overrides: Partial<RouteDeps> = {},
): RouteDeps {
  const [choice] = Object.keys(probabilities);
  return deps({
    config: balanceConfig,
    doctor: async () => balanceDetection,
    getQuota: async () => ({ quota, ageMs: 1500 }),
    client: { systemOne: async () => jevReply(choice, probabilities) },
    ...overrides,
  });
}

test("a pool at its cutoff is excluded with a recorded reason", async () => {
  const result = record(
    await route(
      "task",
      {},
      balanceDeps(
        { claude: pool(40), codex: pool(100) },
        { "codex:sol": 0.8, "claude:haiku": 0.2 },
      ),
    ),
  );
  expect(result.pick).toBe("claude:haiku@high");
  expect(result.candidates).toEqual(["claude:fable", "claude:haiku"]);
  expect(result.excluded).toContainEqual({
    id: "codex:sol",
    reason: "codex pool at 100% (cutoff 95%)",
    kind: "quota",
  });
  expect(result.limitsRelaxed).toBe(false);
  expect(result.reason).toContain(
    "quota limits excluded 3 of 5 candidates: codex pool at 100% (cutoff 95%)",
  );
});

test("a full model window excludes only the models it covers", async () => {
  const result = record(
    await route(
      "task",
      {},
      balanceDeps(
        { claude: pool(40, 0, fableWindow(97)), codex: pool(40) },
        { "claude:fable": 0.9, "claude:haiku": 0.1 },
      ),
    ),
  );
  expect(result.candidates).not.toContain("claude:fable");
  expect(result.candidates).toContain("claude:haiku");
  expect(result.excluded).toEqual([
    {
      id: "claude:fable",
      reason: "Fable only window at 97% (cutoff 95%)",
      kind: "quota",
    },
  ]);
});

test("limits relax to the least-used pool instead of failing, and dry runs show it", async () => {
  const quota = { claude: pool(97, 0, fableWindow(99)), codex: pool(99) };
  const relaxedDeps = balanceDeps(quota, { "claude:fable": 0.9 });
  const result = record(await route("task", {}, relaxedDeps));
  expect(result).toMatchObject({
    kind: "routed",
    pick: "claude:fable@high",
    candidates: ["claude:fable", "claude:haiku"],
    limitsRelaxed: true,
  });
  expect(result.excluded.map(({ id }) => id)).toEqual([
    "codex:terra",
    "codex:sol",
    "codex:custom",
  ]);
  expect(result.reason).toContain(
    "limits relaxed to the least-used pool (claude)",
  );
  const dryRun = await route("task", { dryRun: true }, relaxedDeps);
  expect(dryRun).toMatchObject({ limitsRelaxed: true });
  expect("excluded" in dryRun && dryRun.excluded).toHaveLength(3);
});

test("relaxing quota limits never brings back a confidential exclusion", async () => {
  const result = record(
    await route(
      "task",
      { confidential: true },
      balanceDeps(
        { claude: pool(96), codex: pool(99) },
        { "codex:sol": 0.9 },
        {
          config: {
            ...balanceConfig,
            rules: {
              ...balanceConfig.rules,
              confidentialExcludedModels: ["claude:*"],
            },
          },
        },
      ),
    ),
  );
  expect(result.candidates).toEqual([
    "codex:terra",
    "codex:sol",
    "codex:custom",
  ]);
  expect(result.limitsRelaxed).toBe(true);
  expect(result.excluded).toContainEqual({
    id: "claude:fable",
    reason: "excluded for confidential work",
    kind: "confidential",
  });
});

test("the pace tilt moves the pick off a pool that is over pace", async () => {
  const quota = { claude: pool(80, -25), codex: pool(5, 50) };
  const probabilities = { "claude:fable": 0.43, "codex:sol": 0.22 };
  const tilted = record(
    await route("task", {}, balanceDeps(quota, probabilities)),
  );
  expect(tilted).toMatchObject({
    pick: "codex:sol@high",
    rawPick: "claude:fable",
    tiltChanged: true,
  });
  expect(tilted.weights["claude:fable"]).toBeCloseTo(Math.exp(-0.25));
  expect(tilted.weightedScores["codex:sol"]).toBeCloseTo(0.22 * Math.exp(0.5));
  expect(tilted.reason).toBe(
    `Jev: claude:fable 0.43, codex:sol 0.22 · Claude 25 pts over pace, Codex 50 in reserve · tilt changed pick from claude:fable · router incumbent: typesafe/${config.jev.model}`,
  );
  const untilted = record(
    await route(
      "task",
      {},
      balanceDeps(quota, probabilities, {
        config: {
          ...balanceConfig,
          rules: { ...balanceConfig.rules, paceTilt: 0 },
        },
      }),
    ),
  );
  expect(untilted).toMatchObject({
    pick: "claude:fable@high",
    tiltChanged: false,
  });
});

test("a covered model is weighted by its window when that gap is tighter", async () => {
  const result = record(
    await route(
      "task",
      {},
      balanceDeps(
        { claude: pool(40, 20, fableWindow(90, -30)), codex: pool(40, 20) },
        { "claude:fable": 0.5, "claude:haiku": 0.4 },
      ),
    ),
  );
  expect(result.weights["claude:fable"]).toBeCloseTo(Math.exp(-0.3));
  expect(result.weights["claude:haiku"]).toBeCloseTo(Math.exp(0.2));
  expect(result.pick).toBe("claude:haiku@high");
});

test("a Jev failure uses the default, else the first candidate of the pool with most reserve", async () => {
  const offline = {
    client: { systemOne: async () => Promise.reject(new Error("offline")) },
  };
  const withDefault = record(
    await route(
      "task",
      {},
      balanceDeps({ claude: pool(10, 40), codex: pool(60, -10) }, {}, offline),
    ),
  );
  expect(withDefault.pick).toBe("codex:sol@high");
  const defaultExcluded = record(
    await route(
      "task",
      {},
      balanceDeps({ claude: pool(10, 40), codex: pool(100, -40) }, {}, offline),
    ),
  );
  expect(defaultExcluded).toMatchObject({
    kind: "fallback",
    pick: "claude:fable@high",
  });
  const noDefault = record(
    await route(
      "task",
      {},
      balanceDeps(
        { claude: pool(60, -10), codex: pool(10, 40) },
        {},
        {
          ...offline,
          config: {
            ...balanceConfig,
            defaultModelId: "",
            defaultEffort: "none",
          },
        },
      ),
    ),
  );
  expect(noDefault.pick).toBe("codex:terra@low");
});

test.each([
  ["no answers", {}],
  ["a non-object reply", "nope"],
  [
    "a missing model answer",
    { answers: { ...jevReply("claude:opus").answers, model: undefined } },
  ],
  [
    "a non-string choice",
    {
      answers: {
        ...jevReply("claude:opus").answers,
        model: { choice: 1, confidence: 0.5, probabilities: {} },
      },
    },
  ],
  [
    "missing probabilities",
    {
      answers: {
        ...jevReply("claude:opus").answers,
        model: { choice: "claude:opus", confidence: 0.5 },
      },
    },
  ],
  [
    "a NaN confidence",
    jevReply("claude:opus", { "claude:opus": 0.9 }, Number.NaN),
  ],
  ["a probability above 1", jevReply("claude:opus", { "claude:opus": 1.5 })],
  ["a negative probability", jevReply("claude:opus", { "claude:opus": -0.1 })],
  [
    "a missing noul",
    { answers: { ...jevReply("claude:opus").answers, needsNetwork: {} } },
  ],
  [
    "a missing effort answer",
    { answers: { ...jevReply("claude:opus").answers, effort: null } },
  ],
])("%s from Jev becomes a fallback, not a crash", async (_name, reply) => {
  expect(() => parseJevReply(reply)).toThrow("Invalid Jev reply");
  const result = record(
    await route("task", {}, deps({ client: { systemOne: async () => reply } })),
  );
  expect(result).toMatchObject({ kind: "fallback", pick: "codex:terra@high" });
  expect(result.reason).toContain("Invalid Jev reply");
});

test("parseJevReply accepts a reply without a served model", () => {
  const { model: _served, ...reply } = jevReply("claude:opus");
  expect(parseJevReply(reply)).toMatchObject({
    servedModel: null,
    model: { choice: "claude:opus", confidence: 0.9 },
    needsBrowser: 0.2,
  });
});

test("notes missing quota readings in the reason", async () => {
  const partial = record(
    await route(
      "task",
      {},
      balanceDeps({ claude: null, codex: pool(10) }, { "claude:haiku": 0.9 }),
    ),
  );
  expect(partial.reason).toContain(
    "no quota reading for claude; its limits and pace tilt skipped",
  );
  const missing = record(
    await route(
      "task",
      {},
      balanceDeps(
        {},
        { "claude:haiku": 0.9 },
        {
          getQuota: async () => ({
            quota: { error: "codexbar not installed" },
            ageMs: 0,
          }),
        },
      ),
    ),
  );
  expect(missing.reason).toContain(
    "codexbar not installed; quota limits and pace tilt skipped",
  );
  expect(missing.inputs.quota).toBeNull();
});

test("records scope exclusions for tool flags, confined mode and appended prompts", async () => {
  const exclusions = async (options: Parameters<typeof route>[1]) =>
    record(await route("task", options, deps())).excluded;
  expect(await exclusions({ claudeOnly: true })).toContainEqual({
    id: "codex:terra",
    reason: "the tool flags need a Claude model",
    kind: "scope",
  });
  expect(await exclusions({ confined: true })).toContainEqual({
    id: "codex:terra",
    reason: "not available in confined mode",
    kind: "scope",
  });
  expect(
    await exclusions({ confined: true, confinedCodexAvailable: true }),
  ).toEqual([
    {
      id: "pi:openrouter/model",
      reason: "not available in confined mode",
      kind: "scope",
    },
  ]);
  expect(await exclusions({ appendSystemPromptFile: "/tmp/prompt" })).toEqual([
    {
      id: "pi:openrouter/model",
      reason: "pi does not take an appended system prompt",
      kind: "scope",
    },
  ]);
});

test("a pin passes the confidential filters or fails with a clear error", async () => {
  const piModel = config.models[2];
  await expect(
    pinnedRoute(
      piModel,
      "medium",
      { confidential: true },
      deps({
        config: {
          ...config,
          rules: { confidentialExcludedModels: ["pi:openrouter/*"] },
        },
      }),
    ),
  ).rejects.toThrow(
    "pi:openrouter/model cannot be pinned for confidential work: excluded for confidential work",
  );
  const previousState = process.env.SMART_ROUTER_STATE_DIR;
  const directory = await mkdtemp(join(tmpdir(), "smart-router-pin-zdr-"));
  process.env.SMART_ROUTER_STATE_DIR = directory;
  const zdrDeps = (models: string[] | null) =>
    deps({
      config: { ...config, rules: { confidentialRequireZdr: true } },
      fetch: async () => {
        if (!models) throw new Error("offline");
        return Response.json({
          data: models.map((model_id) => ({ model_id })),
        });
      },
    });
  try {
    await expect(
      pinnedRoute(piModel, "medium", { confidential: true }, zdrDeps(null)),
    ).rejects.toThrow("OpenRouter ZDR list unavailable");
    await expect(
      pinnedRoute(
        piModel,
        "medium",
        { confidential: true },
        zdrDeps(["other"]),
      ),
    ).rejects.toThrow("no zero-data-retention endpoint");
    await rm(join(directory, "openrouter-zdr.json"));
    const allowed = await pinnedRoute(
      piModel,
      "medium",
      { confidential: true, hint: "why" },
      zdrDeps(["model"]),
    );
    expect(allowed).toMatchObject({
      version: 2,
      kind: "pinned",
      pick: "pi:openrouter/model@medium",
      reason: "pinned by caller",
      warnings: [],
      inputs: { hint: "why", jevModel: null, preferencesSha256: null },
    });
  } finally {
    restoreEnvironmentVariable("SMART_ROUTER_STATE_DIR", previousState);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a pin warns, without blocking, when it works against the quota balance", async () => {
  const [fable] = balanceConfig.models;
  const sol = balanceConfig.models[3];
  const pin = (
    model: typeof fable,
    quota: Record<string, QuotaProvider | null>,
  ) => pinnedRoute(model, "high", {}, balanceDeps(quota, {}));
  const overCutoff = await pin(sol, { claude: pool(40), codex: pool(100) });
  expect(overCutoff.warnings).toEqual([
    "codex:sol is over its quota cutoff: codex pool at 100% (cutoff 95%)",
  ]);
  expect(overCutoff.reason).toBe(
    "pinned by caller · codex:sol is over its quota cutoff: codex pool at 100% (cutoff 95%)",
  );
  const overWindow = await pin(fable, {
    claude: pool(40, 0, fableWindow(96)),
    codex: pool(40),
  });
  expect(overWindow.warnings).toEqual([
    "claude:fable is over its quota cutoff: Fable only window at 96% (cutoff 95%)",
  ]);
  const overPace = await pin(fable, {
    claude: pool(80, -21),
    codex: pool(5, 61),
  });
  expect(overPace.warnings).toEqual([
    "Claude is 21 pts over pace while Codex has 61 in reserve; let the router choose instead of pinning",
  ]);
  for (const quota of [
    { claude: pool(80, -21), codex: pool(50, 10) },
    { claude: pool(80, -10), codex: pool(5, 61) },
    { claude: pool(80, -21), codex: null },
  ])
    expect((await pin(fable, quota)).warnings).toEqual([]);
  const disabled = await pinnedRoute(
    fable,
    "high",
    {},
    balanceDeps(
      {},
      {},
      {
        config: {
          ...balanceConfig,
          quota: { ...config.quota, enabled: false },
        },
      },
    ),
  );
  expect(disabled).toMatchObject({
    warnings: [],
    inputs: { quota: null, quotaLatencyMs: null },
  });
});

test("retry --up keeps only stronger candidates and tells Jev about the previous attempt", async () => {
  const quota = { claude: pool(10), codex: pool(10) };
  const previousAttempt = previousAttemptFrom(
    {
      harness: "codex",
      model: "terra",
      effort: "high",
      status: "failed",
      error: "tests failed",
      lastResult: `${"x".repeat(3000)}tail`,
    },
    "missed the edge case",
  );
  expect(previousAttempt).toMatchObject({
    model: "codex:terra",
    effort: "high",
    status: "failed",
    error: "tests failed",
    note: "missed the edge case",
  });
  expect(previousAttempt.resultTail).toHaveLength(2000);
  expect(previousAttempt.resultTail.endsWith("tail")).toBe(true);
  expect(
    previousAttemptFrom({
      harness: "codex",
      model: "terra",
      effort: "high",
      status: "done",
    }),
  ).toMatchObject({ error: null, resultTail: "", note: null });
  let sentState: unknown;
  const result = record(
    await route(
      "task",
      {
        previousAttempt,
        strongerThan: { modelId: "codex:terra", effort: "high" },
      },
      balanceDeps(
        quota,
        { "codex:terra": 0.6, "codex:sol": 0.3 },
        {
          client: {
            systemOne: async ({ state }) => {
              sentState = state;
              return jevReply(
                "codex:terra",
                { "codex:terra": 0.6, "codex:sol": 0.3 },
                0.9,
                "low",
              );
            },
          },
        },
      ),
    ),
  );
  expect(sentState).toMatchObject({ previousAttempt });
  expect(result.candidates).toEqual([
    "claude:fable",
    "codex:terra",
    "codex:sol",
  ]);
  // The same model stays only at efforts above the previous one.
  expect(result.pick).toBe("codex:terra@xhigh");
  expect(result.excluded).toContainEqual({
    id: "claude:haiku",
    reason: "not stronger than codex:terra@high",
    kind: "escalation",
  });
  expect(result.excluded).toContainEqual({
    id: "codex:custom",
    reason: "not stronger than codex:terra@high",
    kind: "escalation",
  });
  await expect(
    route(
      "task",
      { strongerThan: { modelId: "claude:fable", effort: "high" } },
      balanceDeps(quota, { "claude:fable": 0.9 }),
    ),
  ).rejects.toThrow(
    "no available candidate is stronger than claude:fable@high",
  );
  const fromUntiered = record(
    await route(
      "task",
      { strongerThan: { modelId: "codex:custom", effort: "low" } },
      balanceDeps(quota, { "codex:custom": 0.9 }),
    ),
  );
  expect(fromUntiered.candidates).toEqual(["codex:custom"]);
});

function judgedReply(
  choice: string,
  probabilities: Record<string, number>,
  difficulty: string,
  needsTaste: number,
) {
  const reply = jevReply(choice, probabilities);
  return {
    ...reply,
    answers: {
      ...reply.answers,
      difficulty: { choice: difficulty, probabilities: { [difficulty]: 0.8 } },
      needsTaste: { noul: needsTaste },
    },
  };
}

test("every routed decision records shadow picks and the judgments, without running them", async () => {
  const quota = { claude: pool(50, 5), codex: pool(50, 5) };
  const probabilities = { "claude:fable": 0.6, "codex:terra": 0.3 };
  const result = record(
    await route(
      "task",
      {},
      balanceDeps(quota, probabilities, {
        client: {
          systemOne: async ({ questions }) => {
            expect(Object.keys(questions.difficulty.criteria)).toEqual([
              "trivial",
              "bounded",
              "hard",
              "frontier",
            ]);
            expect(questions.needsTaste).toBeDefined();
            return judgedReply("claude:fable", probabilities, "bounded", 0.1);
          },
        },
      }),
    ),
  );
  expect(result).toMatchObject({
    kind: "routed",
    policy: "jev",
    pick: "claude:fable@high",
    judgments: {
      difficulty: "bounded",
      difficultyProbabilities: { bounded: 0.8 },
      needsTaste: 0.1,
    },
    shadow: {
      rawJev: "claude:fable@high",
      weighted: "claude:fable@high",
      fixedDefault: "codex:sol@high",
      judgments: "codex:terra@high",
    },
    warnings: [],
    inputs: { quotaAgeMs: 1500 },
  });
});

test("the judgment policy picks from difficulty and taste, and records the Jev pick as the shadow", async () => {
  const quota = { claude: pool(50, 5), codex: pool(50, 5) };
  const probabilities = { "codex:terra": 0.7, "claude:fable": 0.2 };
  const judgmentConfig = {
    ...balanceConfig,
    rules: { ...balanceConfig.rules, policy: "judgments" as const },
  };
  const judged = (difficulty: string, needsTaste: number) =>
    route(
      "task",
      {},
      balanceDeps(quota, probabilities, {
        config: judgmentConfig,
        client: {
          systemOne: async () =>
            judgedReply("codex:terra", probabilities, difficulty, needsTaste),
        },
      }),
    );
  const tasteful = record(await judged("bounded", 0.9));
  expect(tasteful).toMatchObject({
    policy: "judgments",
    pick: "claude:fable@high",
    shadow: { weighted: "codex:terra@high", judgments: "claude:fable@high" },
    warnings: [],
  });
  expect(tasteful.reason).toContain(
    "Judgments: bounded, taste 0.90 picked claude:fable",
  );
  expect(record(await judged("hard", 0.1)).pick).toBe("codex:sol@high");
  // An unknown difficulty label leaves no judgment pick: the weighted Jev pick runs, with a warning.
  const unjudged = record(await judged("impossible", 0.1));
  expect(unjudged).toMatchObject({
    policy: "jev",
    policyRelaxed: true,
    pick: "codex:terra@high",
    judgments: null,
    shadow: { judgments: null },
    warnings: [
      "Jev gave no usable difficulty or taste judgment; used the weighted Jev pick",
    ],
  });
  expect(tasteful.policyRelaxed).toBe(false);
  // A reply with a broken taste answer is still a usable routing reply.
  const reply = judgedReply("codex:terra", probabilities, "hard", 0.1);
  expect(
    parseJevReply({
      ...reply,
      answers: { ...reply.answers, needsTaste: { noul: 7 } },
    }).judgments,
  ).toBeNull();
});

test("experiment arms are drawn per route, recorded, and add state only when on", async () => {
  const quota = { claude: pool(50), codex: pool(50) };
  const probabilities = { "codex:sol": 0.9 };
  const states: any[] = [];
  const experimentDeps = (random: number, experiments?: object) =>
    balanceDeps(quota, probabilities, {
      config: {
        ...balanceConfig,
        rules: {
          ...balanceConfig.rules,
          experiments: experiments ?? {
            repoContext: 0.5,
            outcomeFeedback: 0.5,
          },
        },
      },
      random: () => random,
      repoContext: async (cwd) => {
        expect(cwd).toBe("/work/repo");
        return { trackedFiles: 12, topExtensions: [".ts"], hasTests: true };
      },
      recentOutcomes: async (modelIds) =>
        Object.fromEntries(
          modelIds.map((id) => [
            id,
            {
              runs: 1,
              failed: 0,
              retried: 0,
              escalatedFrom: 0,
              ratedGood: 1,
              ratedBad: 0,
            },
          ]),
        ),
      client: {
        systemOne: async ({ state }) => {
          states.push(state);
          return jevReply("codex:sol", probabilities);
        },
      },
    });
  const on = record(
    await route("task", { cwd: "/work/repo" }, experimentDeps(0.1)),
  );
  expect(on.experiments).toEqual({ repoContext: "on", outcomeFeedback: "on" });
  expect(states[0].repo).toEqual({
    trackedFiles: 12,
    topExtensions: [".ts"],
    hasTests: true,
  });
  expect(Object.keys(states[0].recentOutcomes)).toEqual(on.candidates);
  const off = record(
    await route("task", { cwd: "/work/repo" }, experimentDeps(0.9)),
  );
  expect(off.experiments).toEqual({
    repoContext: "off",
    outcomeFeedback: "off",
  });
  expect(states[1]).not.toHaveProperty("repo");
  expect(states[1]).not.toHaveProperty("recentOutcomes");
  const pinnedArms = record(
    await route(
      "task",
      { cwd: "/work/repo" },
      experimentDeps(0.5, { repoContext: 1, outcomeFeedback: 0 }),
    ),
  );
  expect(pinnedArms.experiments).toEqual({
    repoContext: "on",
    outcomeFeedback: "off",
  });
  const dryRun = await route(
    "task",
    { cwd: "/work/repo", dryRun: true },
    experimentDeps(0.1),
  );
  expect(dryRun).toMatchObject({
    experiments: { repoContext: "on", outcomeFeedback: "on" },
    repo: { trackedFiles: 12 },
  });
  // A fallback still records the arms that shaped the request.
  const offline = record(
    await route(
      "task",
      { cwd: "/work/repo" },
      {
        ...experimentDeps(0.1),
        client: { systemOne: async () => Promise.reject(new Error("offline")) },
      },
    ),
  );
  expect(offline).toMatchObject({
    kind: "fallback",
    experiments: { repoContext: "on", outcomeFeedback: "on" },
    shadow: null,
    judgments: null,
  });
});

test("the default dependencies read recent outcomes from saved sessions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-router-route-"));
  const previousState = process.env.SMART_ROUTER_STATE_DIR;
  process.env.SMART_ROUTER_STATE_DIR = directory;
  try {
    const defaults = defaultRouteDeps(config);
    expect(await defaults.recentOutcomes(["codex:terra"])).toEqual({
      "codex:terra": {
        runs: 0,
        failed: 0,
        retried: 0,
        escalatedFrom: 0,
        ratedGood: 0,
        ratedBad: 0,
      },
    });
    expect(await defaults.recentDownshifts?.()).toEqual([]);
    expect(defaults.random()).toBeLessThan(1);
    expect(await defaults.repoContext(directory)).toBeNull();
    expect(
      await defaultRouteDeps({
        ...config,
        quota: { ...config.quota, enabled: false },
      }).getQuota(),
    ).toEqual({ quota: { error: "quota disabled" }, ageMs: 0 });
  } finally {
    restoreEnvironmentVariable("SMART_ROUTER_STATE_DIR", previousState);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a route saves the preferences it was decided with, once per distinct text", async () => {
  const saved: [string, string][] = [];
  const recording = {
    savePreferences: async (sha256: string, text: string) => {
      saved.push([sha256, text]);
    },
  };
  const result = record(await route("task", {}, deps(recording)));
  expect(saved).toEqual([
    [result.inputs.preferencesSha256 ?? "", "prefer subscriptions"],
  ]);
  // A dry run decides nothing, so it saves nothing.
  await route("task", { dryRun: true }, deps(recording));
  expect(saved).toHaveLength(1);
  const directory = await mkdtemp(join(tmpdir(), "smart-router-route-"));
  const previousState = process.env.SMART_ROUTER_STATE_DIR;
  process.env.SMART_ROUTER_STATE_DIR = directory;
  try {
    const hash = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const first = hash("first text");
    const snapshotPath = join(directory, "preferences", `${first}.md`);
    expect(await readPreferencesSnapshot(first)).toBeNull();
    await defaultRouteDeps(config).savePreferences(first, "first text");
    expect(await readPreferencesSnapshot(first)).toBe("first text");
    // Written under a temporary name and renamed into place: nothing else is left behind.
    expect(await readdir(join(directory, "preferences"))).toEqual([
      `${first}.md`,
    ]);
    // An intact snapshot is not written again.
    const savedAt = (await stat(snapshotPath)).mtimeMs;
    await Bun.sleep(5);
    await savePreferencesSnapshot(first, "first text");
    expect((await stat(snapshotPath)).mtimeMs).toBe(savedAt);
    // A snapshot cut short by a crash does not hash to its name, so the next route rewrites it.
    await writeFile(snapshotPath, "first te");
    await savePreferencesSnapshot(first, "first text");
    expect(await readPreferencesSnapshot(first)).toBe("first text");
    await mkdir(join(directory, "preferences", "dir.md"));
    await expect(readPreferencesSnapshot("dir")).rejects.toThrow();
    // A snapshot that cannot be written is an error, and leaves no temporary file.
    await chmod(join(directory, "preferences"), 0o500);
    await expect(savePreferencesSnapshot(hash("new"), "new")).rejects.toThrow();
    await chmod(join(directory, "preferences"), 0o700);
    expect((await readdir(join(directory, "preferences"))).sort()).toEqual(
      [`${first}.md`, "dir.md"].sort(),
    );
  } finally {
    restoreEnvironmentVariable("SMART_ROUTER_STATE_DIR", previousState);
    await rm(directory, { recursive: true, force: true });
  }
});

test("the judgment policy keeps its tier and taste requirement when quota excludes every qualifying model", async () => {
  // Claude holds the only taste model and is over its cutoff, so Jev is only asked about Codex.
  const quota = { claude: pool(99, -30), codex: pool(10, 40) };
  const probabilities = { "codex:terra": 0.7, "codex:sol": 0.2 };
  const judged = (
    difficulty: string,
    needsTaste: number,
    models = balanceConfig.models,
  ) =>
    route(
      "task",
      {},
      balanceDeps(quota, probabilities, {
        config: {
          ...balanceConfig,
          models,
          rules: { ...balanceConfig.rules, policy: "judgments" },
        },
        doctor: async () => ({
          ...balanceDetection,
          candidates: models.flatMap(({ id, efforts }) =>
            efforts.map((effort) => `${id}@${effort}`),
          ),
        }),
        client: {
          systemOne: async () =>
            judgedReply("codex:terra", probabilities, difficulty, needsTaste),
        },
      }),
    );
  const relaxed = record(await judged("frontier", 0.9));
  // Not the weighted pick (tier 2) and not a tier-1 model: quota is relaxed inside the qualifying set.
  expect(relaxed).toMatchObject({
    policy: "judgments",
    policyRelaxed: false,
    limitsRelaxed: true,
    pick: "claude:fable@high",
    shadow: { weighted: "codex:terra@high", judgments: "claude:fable@high" },
    warnings: [],
  });
  expect(relaxed.reason).toContain(
    "every model meeting the judgment requirement was over a quota cutoff; limits relaxed within those models",
  );
  // The same judgments as a shadow do not mark the Jev-policy route as relaxed.
  const shadowOnly = record(
    await route(
      "task",
      {},
      balanceDeps(quota, probabilities, {
        client: {
          systemOne: async () =>
            judgedReply("codex:terra", probabilities, "frontier", 0.9),
        },
      }),
    ),
  );
  expect(shadowOnly).toMatchObject({
    policy: "jev",
    policyRelaxed: false,
    limitsRelaxed: false,
    pick: "codex:terra@high",
    shadow: { judgments: "claude:fable@high" },
  });
  // No taste model exists at all: the weighted pick runs, and the record says the policy was relaxed.
  const withoutTasteModels = balanceConfig.models.filter(({ taste }) => !taste);
  const unmet = record(await judged("frontier", 0.9, withoutTasteModels));
  expect(unmet).toMatchObject({
    policy: "jev",
    policyRelaxed: true,
    pick: "codex:terra@high",
    shadow: { judgments: null },
    warnings: [
      "no candidate meets the judgment policy's requirement (frontier, taste 0.90) even without quota limits; used the weighted Jev pick",
    ],
  });
});

test("a pool's cutoff of null turns its limit off without touching the other pool", async () => {
  const result = record(
    await route(
      "task",
      {},
      balanceDeps(
        { claude: pool(100), codex: pool(100) },
        { "codex:sol": 0.9 },
        {
          config: {
            ...balanceConfig,
            rules: {
              ...balanceConfig.rules,
              quotaCutoffPercent: { claude: 95, codex: null },
            },
          },
        },
      ),
    ),
  );
  expect(result).toMatchObject({
    pick: "codex:sol@high",
    limitsRelaxed: false,
  });
  expect(result.excluded.every(({ id }) => id.startsWith("claude:"))).toBe(
    true,
  );
});

test("hard constraints survive malformed Jev, full quotas, limit relaxation and pins", async () => {
  const options = {
    excludeVendor: ["anthropic"],
    distinctFrom: ["pi:openrouter/model"],
  };
  const full = deps({
    client: { systemOne: async () => ({}) },
    getQuota: async () => ({
      quota: { claude: pool(100), codex: pool(100) },
      ageMs: 0,
    }),
  });
  const result = record(await route("task", options, full));
  expect(result.pick).toBe("codex:terra@high");
  expect(result.limitsRelaxed).toBe(true);
  expect(result.shadow).toBeNull();
  expect(result.constraints).toMatchObject({
    ...options,
    distinctBy: "family",
    sources: { excludeVendor: "flag" },
  });
  await expect(
    pinnedRoute(config.models[0], "high", options, full),
  ).rejects.toThrow("pin violates constraints");
  await expect(
    route("task", { excludeVendor: ["anthropic", "openai", "example"] }, full),
  ).rejects.toThrow("No candidates survive");
  await expect(
    route(
      "task",
      { excludeVendor: ["anthropic"], harnessOnly: "claude" },
      full,
    ),
  ).rejects.toThrow("No route candidates");
});

test("seats jointly skip an over-pace pool while reserve exists and report distinct shortfall", async () => {
  const { routeSeats } = await import("../src/route.ts");
  const panel = await routeSeats(
    "task",
    { seats: 5, distinctBy: "vendor" },
    deps({
      getQuota: async () => ({
        quota: { claude: pool(80, -40), codex: pool(10, 50) },
        ageMs: 0,
      }),
    }),
  );
  expect(panel.picks[0]).toMatchObject({ pick: "codex:terra@high" });
  expect(panel.returned).toBe(3);
  expect(panel.warnings[0]).toContain("requested 5, returned 3");
  expect(
    new Set(
      panel.picks.map((pick) =>
        "pick" in pick ? pick.pick.split("@")[0] : "",
      ),
    ).size,
  ).toBe(3);
  await expect(routeSeats("task", { seats: 0 }, deps())).rejects.toThrow(
    "positive integer",
  );
  await expect(
    routeSeats("task", { seats: 2, dryRun: true }, deps()),
  ).rejects.toThrow("dry-run");
  await expect(
    routeSeats(
      "task",
      { seats: 2, excludeVendor: ["anthropic", "openai", "example"] },
      deps(),
    ),
  ).rejects.toThrow("No candidates survive");
});

test("quota exhaustion cannot restore another member of an excluded family", async () => {
  const anotherTerra = {
    ...config.models[1],
    id: "codex:terra-2",
    model: "terra-2",
  };
  const configured = {
    ...config,
    models: [...config.models, anotherTerra],
    harnesses: { ...config.harnesses, pi: { enabled: false } },
  };
  const result = record(
    await route(
      "task",
      { distinctFrom: ["codex:terra"] },
      deps({
        config: configured,
        doctor: async () => ({
          ...detection,
          candidates: [...detection.candidates, "codex:terra-2@high"],
        }),
        client: { systemOne: async () => ({}) },
        getQuota: async () => ({
          quota: { claude: pool(100), codex: pool(1) },
          ageMs: 0,
        }),
      }),
    ),
  );
  expect(result.pick).toBe("claude:opus@high");
  expect(result.candidates).toEqual(["claude:opus"]);
  expect(result.limitsRelaxed).toBe(true);
});

test("panel records exclude only their peers and retry state does not share arrays", async () => {
  const { routeSeats, routingConstraints } = await import("../src/route.ts");
  const caller = ["pi:openrouter/model"];
  const panel = await routeSeats(
    "task",
    { seats: 3, distinctFrom: caller },
    deps(),
  );
  const picks = panel.picks.map((pick) => record(pick));
  expect(picks).toHaveLength(2);
  for (const pick of picks) {
    const own = pick.pick.split("@")[0];
    expect(pick.constraints?.distinctFrom).toEqual([
      ...caller,
      ...picks
        .filter((other) => other !== pick)
        .map((other) => other.pick.split("@")[0]),
    ]);
    expect(pick.constraints?.distinctFrom).not.toContain(own);
  }
  const snapshot = routingConstraints({
    distinctFrom: caller,
    excludeVendor: caller,
  });
  caller.push("changed");
  expect(snapshot.distinctFrom).not.toContain("changed");
  expect(snapshot.excludeVendor).not.toContain("changed");
});

test("effort filtering and floor raising happen before Jev and report exclusions", async () => {
  const configured = {
    ...config,
    models: config.models.map((model) =>
      model.harness === "codex"
        ? { ...model, efforts: ["low", "high", "xhigh", "ultra"] }
        : model,
    ),
  };
  const floor = record(
    await route(
      "task",
      { role: "feature" },
      deps({ config: configured }, "codex:terra"),
    ),
  );
  expect(floor.pick).toBe("codex:terra@xhigh");
  expect(floor.kind).toBe("routed");
  expect(floor.excluded).toContainEqual({
    id: "claude:opus",
    reason: "role feature effort floor xhigh, ceiling xhigh",
    kind: "scope",
  });
  const explicit = record(await route("task", { effort: "low" }, deps()));
  expect(explicit.pick).toBe("codex:terra@low");
  expect(
    explicit.excluded.some(
      ({ id, reason }) =>
        id === "claude:opus" && reason.includes("explicit effort low"),
    ),
  ).toBe(true);
  const { routeSeats } = await import("../src/route.ts");
  const short = await routeSeats("task", { seats: 3, effort: "low" }, deps());
  expect(short.returned).toBe(1);
  expect(short.warnings[0]).toContain("shortfall");
  await expect(route("task", { role: "feature" }, deps())).rejects.toThrow(
    "effort floor xhigh",
  );
});

test("seat balance exclusions are panel-only and disabled quota is not fetched", async () => {
  const { routeSeats } = await import("../src/route.ts");
  const balance = deps({
    getQuota: async () => ({
      quota: { claude: pool(80, -40), codex: pool(10, 50) },
      ageMs: 0,
    }),
  });
  const single = record(await route("task", { role: "arena-runner" }, balance));
  expect(
    single.excluded.some(({ reason }) => reason.includes("seat balance")),
  ).toBe(false);
  const panel = await routeSeats("task", { seats: 2 }, balance);
  expect(
    record(panel.picks[0]).excluded.some(({ reason }) =>
      reason.includes("seat balance"),
    ),
  ).toBe(true);
  await routeSeats(
    "task",
    { seats: 2 },
    deps({
      config: { ...config, quota: { ...config.quota, enabled: false } },
      getQuota: async () => {
        throw new Error("must not fetch");
      },
    }),
  );
});

test("judgment and fixed-default shadows cannot restore excluded identities", async () => {
  const configured = {
    ...config,
    rules: { ...config.rules, policy: "judgments" as const },
    models: config.models.map((model) => ({ ...model, tier: 4, taste: true })),
  };
  const reply = jevReply("claude:opus", {
    "claude:opus": 0.9,
    "codex:terra": 0.1,
  });
  const result = record(
    await route(
      "task",
      { excludeVendor: ["anthropic"] },
      deps({
        config: configured,
        client: {
          systemOne: async () => ({
            ...reply,
            answers: {
              ...reply.answers,
              difficulty: { choice: "hard", probabilities: { hard: 1 } },
              needsTaste: { noul: 1 },
            },
          }),
        },
      }),
    ),
  );
  expect(result.pick).toStartWith("codex:terra");
  expect(result).toMatchObject({
    kind: "routed",
    policy: "judgments",
    shadow: { judgments: "codex:terra@high" },
  });
  const excludedDefault = record(
    await route("task", { excludeVendor: ["openai"] }, deps()),
  );
  expect(excludedDefault.shadow?.fixedDefault).toBeNull();
});

function panelDeps(
  quota = { claude: pool(70, -40), codex: pool(10, 50) },
): RouteDeps {
  const models = [
    {
      id: "codex:terra",
      harness: "codex" as const,
      model: "terra",
      tier: 2,
      efforts: ["high"],
    },
    {
      id: "codex:sol",
      harness: "codex" as const,
      model: "sol",
      tier: 3,
      efforts: ["high"],
    },
    {
      id: "codex:luna",
      harness: "codex" as const,
      model: "luna",
      tier: 1,
      efforts: ["high"],
    },
    {
      id: "claude:sonnet",
      harness: "claude" as const,
      model: "sonnet",
      tier: 2,
      efforts: ["high"],
    },
    {
      id: "claude:opus",
      harness: "claude" as const,
      model: "opus",
      tier: 4,
      efforts: ["high"],
    },
    {
      id: "claude:haiku",
      harness: "claude" as const,
      model: "haiku",
      tier: 1,
      efforts: ["high"],
    },
    {
      id: "codex:unranked",
      harness: "codex" as const,
      model: "unranked",
      efforts: ["high"],
    },
  ];
  return deps(
    {
      config: { ...config, models },
      doctor: async () => ({
        ...detection,
        candidates: models.map(({ id }) => `${id}@high`),
      }),
      getQuota: async () => ({ quota, ageMs: 0 }),
    },
    "codex:terra",
  );
}

test("panel roles spread vendors before pace balance and retain family distinctness", async () => {
  const { routeSeats } = await import("../src/route.ts");
  for (const role of ["arena-runner", "interrogate-reviewer"] as const) {
    const panel = await routeSeats("task", { role }, panelDeps());
    expect(panel.returned).toBe(3);
    expect(record(panel.picks[0]).pick).toBe("codex:terra@high");
    expect(record(panel.picks[1]).pick).toStartWith("claude:");
    expect(record(panel.picks[1]).warnings.join(" ")).toContain(
      "over pace balance",
    );
    expect(record(panel.picks[0]).constraints).toMatchObject({
      vendorSpread: true,
      minimumTier: 2,
      sources: { vendorSpread: "role", minimumTier: "role" },
    });
    expect(
      new Set(panel.picks.map((pick) => record(pick).pick.split("@")[0])).size,
    ).toBe(3);
  }
  const overridden = await routeSeats(
    "task",
    { role: "arena-runner", distinctBy: "family", seats: 2 },
    panelDeps(),
  );
  expect(overridden.picks.map((pick) => record(pick).pick)).toEqual([
    "codex:terra@high",
    "codex:sol@high",
  ]);
  expect(record(overridden.picks[0]).constraints).toMatchObject({
    vendorSpread: false,
    sources: { vendorSpread: "flag", distinctBy: "flag" },
  });
});

test("spread falls back to used vendors without relaxing exhausted pools or model windows", async () => {
  const { routeSeats } = await import("../src/route.ts");
  for (const reason of [
    "exhausted",
    "window",
    "excluded",
    "distinct",
    "effort",
    "tier",
    "missing-tier",
  ] as const) {
    const base = panelDeps({
      claude: pool(reason === "exhausted" ? 95 : 70, -40),
      codex: pool(10, 50),
    });
    if (reason === "window")
      base.getQuota = async () => ({
        quota: {
          codex: pool(10, 50),
          claude: pool(70, -40, [
            {
              label: "all Claude",
              resetsAt: "soon",
              models: ["claude:*"],
              usedPercent: 95,
              paceGap: -40,
            },
          ]),
        },
        ageMs: 0,
      });
    if (reason === "effort")
      base.config = {
        ...base.config,
        models: base.config.models.map((model) =>
          model.harness === "claude" ? { ...model, efforts: ["low"] } : model,
        ),
      };
    const claudeTier = reason === "tier" ? 1 : undefined;
    if (reason === "tier" || reason === "missing-tier")
      base.config = {
        ...base.config,
        models: base.config.models.map((model) =>
          model.harness === "claude" ? { ...model, tier: claudeTier } : model,
        ),
      };
    const panel = await routeSeats(
      "task",
      {
        role: "arena-runner",
        ...(reason === "excluded" ? { excludeVendor: ["anthropic"] } : {}),
        ...(reason === "distinct"
          ? { distinctFrom: ["claude:sonnet", "claude:opus", "claude:haiku"] }
          : {}),
      },
      base,
    );
    expect(panel.returned).toBe(2);
    expect(
      panel.picks.every((pick) => record(pick).pick.startsWith("codex:")),
    ).toBe(true);
    expect(panel.warnings.join(" ")).toContain(
      "could not cover more than one vendor",
    );
  }
});

test("review role tier floors record missing and weak tiers while pins override the floor", async () => {
  const base = panelDeps();
  for (const role of [
    "arena-runner",
    "interrogate-reviewer",
    "cross-judge",
    "second-opinion",
  ] as const) {
    const result = record(
      await route("task", { role, excludeVendor: [] }, base),
    );
    expect(result.excluded).toContainEqual({
      id: "codex:luna",
      reason: "minimum tier 2; model tier 1",
      kind: "scope",
    });
    expect(result.excluded).toContainEqual({
      id: "codex:unranked",
      reason: "minimum tier 2; model tier missing",
      kind: "scope",
    });
  }
  const haiku = base.config.models.find(({ model }) => model === "haiku");
  if (!haiku) throw new Error("missing fixture");
  expect(
    (await pinnedRoute(haiku, "high", { role: "arena-runner" }, base)).pick,
  ).toBe("claude:haiku@high");
  await expect(
    route(
      "task",
      { role: "arena-runner" },
      { ...base, config: { ...base.config, models: [haiku] } },
    ),
  ).rejects.toThrow("minimum-tier=2");
});

test("arena judge excludes all runner families even under quota pressure", async () => {
  const base = panelDeps({ claude: pool(100, -60), codex: pool(99, -50) });
  const extra = {
    id: "codex:astra",
    harness: "codex" as const,
    model: "astra",
    tier: 4,
    efforts: ["high"],
  };
  base.config = {
    ...base.config,
    models: [
      ...base.config.models,
      extra,
      { ...extra, id: "codex:terra-2", model: "terra-2" },
      { ...extra, id: "codex:sol-2", model: "sol-2" },
    ],
  };
  base.doctor = async () => ({
    ...detection,
    candidates: base.config.models.map(({ id }) => `${id}@high`),
  });
  const distinctFrom = ["codex:terra", "codex:sol", "claude:sonnet"];
  const judge = record(
    await route(
      "task",
      { role: "cross-judge", excludeVendor: ["anthropic"], distinctFrom },
      base,
    ),
  );
  expect(judge.pick).toBe("codex:astra@high");
  expect(judge.limitsRelaxed).toBe(true);
  expect(judge.candidates).toEqual(["codex:astra"]);
});

function openAIReply(questions: ReturnType<typeof routeQuestions>) {
  return {
    model: "gpt-6-luna",
    answers: Object.entries(questions).map(([name, question]) => {
      if (question.type !== "choice")
        return { name, type: "predicate", probability: 0.8 };
      const values = Object.keys(question.criteria);
      return {
        name,
        type: "choice",
        choice: values[0],
        confidence: 0.9,
        probabilities: values.map((value, index) => ({
          value,
          probability: index === 0 ? 1 : 0,
        })),
      };
    }),
  };
}

for (const [zdr, challenger] of [
  [true, false],
  [false, false],
  [true, true],
]) {
  test(`OpenAI maps requests and answers with zdr=${zdr}, challenger=${challenger}`, async () => {
    const keyEnv = "SMART_ROUTER_TEST_OPENAI_KEY";
    process.env[keyEnv] = "openai-test-key";
    try {
      const routeConfig: Config = {
        ...config,
        jev: {
          provider: "openai",
          model: "gpt-6-luna",
          apiKeyEnv: keyEnv,
          zdr,
        },
      };
      if (challenger) {
        routeConfig.challenger = { ...routeConfig.jev, share: 1 };
        routeConfig.jev = config.jev;
      }
      const state = await route("Fix a parser bug", { dryRun: true }, deps());
      if (!("preferences" in state)) throw new Error("missing state");
      const questions = routeQuestions(state.candidates);
      let calls = 0;
      const client = defaultRouteDeps(routeConfig, async (url, init) => {
        calls++;
        expect(url).toBe("https://api.openai.com/v1/decisions");
        expect(init?.method).toBe("POST");
        expect(init?.headers).toEqual({
          Authorization: "Bearer openai-test-key",
          "Content-Type": "application/json",
        });
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("gpt-6-luna");
        const {
          constraints,
          excluded,
          experiments,
          limitsRelaxed,
          ...expectedState
        } = state;
        expect(JSON.parse(body.input)).toEqual(expectedState);
        expect(body.prompt_cache_options).toEqual(
          zdr ? { mode: "explicit" } : undefined,
        );
        expect(body.questions[0]).toEqual({
          type: "choice",
          name: "model",
          instructions: questions.model.instructions,
          choices: Object.entries(questions.model.criteria).map(
            ([value, description]) => ({ value, description }),
          ),
        });
        expect(body.questions[2]).toEqual({
          type: "predicate",
          name: "needsBrowser",
          instructions: questions.needsBrowser.instructions,
        });
        const reply = openAIReply(questions);
        reply.answers.reverse();
        return Response.json({
          ...reply,
          answers: [...reply.answers, { name: "extra", type: "irrelevant" }],
        });
      }).client;
      const result = record(
        await route(
          "Fix a parser bug",
          {},
          deps({ config: routeConfig, client }),
        ),
      );
      expect(result.kind, result.reason).toBe("routed");
      expect(result.probabilities).toEqual({
        "claude:opus": 1,
        "codex:terra": 0,
        "pi:openrouter/model": 0,
      });
      expect(result.router?.arm).toBe(challenger ? "challenger" : "incumbent");
      expect(result.router?.challengerError).toBe(false);
      expect(result.inputs.jevProvider).toBe("openai");
      expect(result.inputs.jevServedModel).toBe("gpt-6-luna");
      expect(result.needsBrowser).toBe(0.8);
      expect(calls).toBe(1);
    } finally {
      delete process.env[keyEnv];
    }
  });
}

test("OpenAI malformed replies, HTTP errors and aborted requests fall back", async () => {
  const keyEnv = "SMART_ROUTER_TEST_OPENAI_KEY";
  process.env[keyEnv] = "openai-test-key";
  try {
    const routeConfig: Config = {
      ...config,
      jev: {
        provider: "openai",
        model: "gpt-6-luna",
        apiKeyEnv: keyEnv,
        zdr: true,
      },
    };
    const state = await route("task", { dryRun: true }, deps());
    if (!("preferences" in state)) throw new Error("missing state");
    const fixture = openAIReply(routeQuestions(state.candidates));
    const malformedOpenAIReplies: unknown[] = [null, {}, { answers: [] }];
    const mutations = [
      { name: "wrong" },
      { type: "score" },
      { probabilities: null },
      { probabilities: [{ value: null, probability: 1 }] },
      { probabilities: [{ value: "claude:opus", probability: 2 }] },
      { choice: "unknown" },
      { probabilities: [] },
      { confidence: null },
    ];
    for (const mutation of mutations) {
      const reply = structuredClone(fixture);
      Object.assign(reply.answers[0], mutation);
      malformedOpenAIReplies.push(reply);
    }
    const predicate = structuredClone(fixture);
    Object.assign(predicate.answers[2], { type: "choice" });
    const badProbability = structuredClone(fixture);
    Object.assign(badProbability.answers[2], { probability: null });
    const missing = structuredClone(fixture);
    missing.answers.pop();
    const cases = [
      ...malformedOpenAIReplies,
      predicate,
      badProbability,
      missing,
    ];
    for (const payload of cases) {
      const client = defaultRouteDeps(routeConfig, async () =>
        Response.json(payload),
      ).client;
      expect(
        record(await route("task", {}, deps({ config: routeConfig, client })))
          .kind,
      ).toBe("fallback");
    }
    for (const failure of ["http", "timeout", "abort", "json"]) {
      let calls = 0;
      const client = defaultRouteDeps(routeConfig, async () => {
        calls++;
        if (failure === "timeout")
          throw new DOMException("Timed out", "TimeoutError");
        if (failure === "abort")
          throw new DOMException("Aborted", "AbortError");
        if (failure === "json") return new Response("invalid JSON");
        return new Response("unavailable", { status: 503 });
      }).client;
      expect(
        record(await route("task", {}, deps({ config: routeConfig, client })))
          .kind,
      ).toBe("fallback");
      expect(calls).toBe(1);
    }
  } finally {
    delete process.env[keyEnv];
  }
});

test("OpenAI uses a ten-second deadline and falls back when its signal aborts", async () => {
  const keyEnv = "SMART_ROUTER_TEST_OPENAI_KEY";
  process.env[keyEnv] = "openai-test-key";
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(
    (milliseconds) => {
      expect(milliseconds).toBe(10_000);
      return AbortSignal.abort(new DOMException("Timed out", "TimeoutError"));
    },
  );
  try {
    const routeConfig: Config = {
      ...config,
      jev: {
        provider: "openai",
        model: "gpt-6-luna",
        apiKeyEnv: keyEnv,
        zdr: true,
      },
    };
    let calls = 0;
    const client = defaultRouteDeps(routeConfig, async (_url, init) => {
      calls++;
      init?.signal?.throwIfAborted();
      throw new Error("expected aborted signal");
    }).client;
    expect(
      record(await route("task", {}, deps({ config: routeConfig, client })))
        .kind,
    ).toBe("fallback");
    expect(calls).toBe(1);
    expect(timeout).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
    delete process.env[keyEnv];
  }
});
const challenger = {
  provider: "openrouter",
  model: "openai/luna",
  zdr: true,
  share: 0.5,
} satisfies NonNullable<Config["challenger"]>;

test.each([
  [0, 0, "incumbent"],
  [1, 0.99, "challenger"],
  [0.5, 0.49, "challenger"],
  [0.5, 0.5, "incumbent"],
] as const)(
  "router share %s with random %s assigns %s",
  async (share, random, arm) => {
    let usedRouter: Config["jev"] | undefined;
    const result = record(
      await route(
        "fix a parser",
        {},
        deps({
          config: { ...config, challenger: { ...challenger, share } },
          random: () => random,
          client: {
            systemOne: async (request, router) => {
              usedRouter = router;
              expect(router?.model).toBe(request.model);
              return {
                ...jevReply("codex:terra", undefined, 0.9, "low"),
                usage: { cost: 0.001 },
              };
            },
          },
        }),
      ),
    );
    expect(result.router?.arm).toBe(arm);
    expect(result.inputs).toMatchObject({
      jevProvider: usedRouter?.provider,
      jevModel: usedRouter?.model,
      routerCostUsd: 0.001,
      cheaperThanDefault: true,
    });
    expect(result.reason).toContain(
      `router ${arm}: ${usedRouter?.provider}/${usedRouter?.model}`,
    );
    const retried = record(
      await route(
        "retry",
        { router: result.router },
        deps({
          config: {
            ...config,
            challenger: { ...challenger, share: arm === "challenger" ? 0 : 1 },
          },
        }),
      ),
    );
    expect(retried.router).toEqual(result.router);
  },
);

test.each(["error", "malformed", "ineligible"])(
  "challenger %s falls back to incumbent and taints retries",
  async (failure) => {
    const calls: string[] = [];
    const result = record(
      await route(
        "task",
        {},
        deps({
          config: { ...config, challenger: { ...challenger, share: 1 } },
          client: {
            systemOne: async (request) => {
              calls.push(request.model);
              if (calls.length > 1) return jevReply("claude:opus");
              if (failure === "error") throw new Error("offline");
              if (failure === "ineligible") return jevReply("unavailable");
              return { answers: {}, usage: { cost: 0.002 } };
            },
          },
        }),
      ),
    );
    expect(calls).toEqual([challenger.model, config.jev.model]);
    expect(result).toMatchObject({
      kind: "routed",
      router: {
        arm: "challenger",
        config: { model: challenger.model },
        challengerError: true,
      },
      inputs: { challengerError: true, jevModel: config.jev.model },
    });
    expect(result.reason).toContain("challenger router failed; used incumbent");
    const retry = record(
      await route("retry", { router: result.router }, deps()),
    );
    expect(retry.router).toEqual(result.router);
    expect(retry.inputs.challengerError).toBe(false);
  },
);
test("reset-aware routes preserve inventory and adjusted gaps in routed, fallback and pinned records", async () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1_000;
  const codex: QuotaProvider = {
    ...pool(90, -60),
    weeklyWindowMinutes: 7 * 24 * 60,
    weeklyResetsAt: new Date(now + 4 * day).toISOString(),
    resets: {
      available: 2,
      credits: [
        { expiresAt: new Date(now + day).toISOString(), coverage: "weekly" },
      ],
      expiryText: null,
      observedAt: new Date(now).toISOString(),
    },
  };
  const quotaDeps = deps({
    getQuota: async () => ({
      quota: { codex, claude: pool(20, 30) },
      ageMs: 0,
    }),
  });
  const routed = record(await route("task", {}, quotaDeps));
  const fallback = record(
    await route(
      "task",
      {},
      {
        ...quotaDeps,
        client: {
          systemOne: async () => {
            throw new Error("unavailable");
          },
        },
      },
    ),
  );
  const pinned = await pinnedRoute(config.models[1], "high", {}, quotaDeps);
  for (const result of [routed, fallback, pinned]) {
    expect(result.warnings.join(" ")).toContain("2 resets left");
    expect(routeSummary(result)?.reason).toContain("next expires");
    expect(result.inputs.quota?.codex).toMatchObject({
      resets: { available: 2 },
      adjustedPaceGap: -37.5,
      resetAdjusted: true,
    });
    expect(isRouteRecord(JSON.parse(JSON.stringify(result)))).toBe(true);
  }
  expect(routed.reason).toContain(
    `router incumbent: ${config.jev.provider}/${config.jev.model}`,
  );
  expect(routed.weights["codex:terra"]).toBeCloseTo(Math.exp(-0.375));
  const legacy = {
    ...routed,
    inputs: { ...routed.inputs, quota: { codex: pool(90, -60) } },
  };
  expect(routeSummary(JSON.parse(JSON.stringify(legacy)))?.pick).toBe(
    routed.pick,
  );
});

const downshiftPricing = {
  anthropic: { models: { opus: { cost: { input: 1, output: 15 } } } },
  openai: { models: { terra: { cost: { input: 100, output: 5 } } } },
  openrouter: { models: { model: { cost: { input: 1, output: 1 } } } },
};
const downshiftProbabilities = {
  "claude:opus": 0.8,
  "codex:terra": 0.15,
  "pi:openrouter/model": 0.05,
};
function downshiftDeps(overrides: Partial<RouteDeps> = {}): RouteDeps {
  return deps({
    config: {
      ...config,
      rules: { ...config.rules, experiments: { downshift: 1 } },
    },
    getQuota: async () => ({
      quota: { claude: pool(50), codex: pool(50) },
      ageMs: 0,
    }),
    loadPricing: async () => downshiftPricing,
    client: {
      systemOne: async () =>
        judgedReply("claude:opus", downshiftProbabilities, "hard", 0.1),
    },
    ...overrides,
  });
}

test("downshift selects the highest Jev probability at a strictly lower output price and records the control", async () => {
  const result = record(await route("task", {}, downshiftDeps()));
  expect(result).toMatchObject({
    kind: "routed",
    pick: "codex:terra@high",
    rawPick: "claude:opus",
    experiments: { downshift: "on" },
    downshift: {
      eligible: true,
      from: "claude:opus@high",
      to: "codex:terra@high",
    },
    shadow: { rawJev: "claude:opus@high", weighted: "claude:opus@high" },
  });
  expect(result.reason).toContain(
    " · downshift experiment: codex:terra@high instead of claude:opus@high",
  );
  const off = record(
    await route(
      "task",
      {},
      downshiftDeps({
        config: {
          ...config,
          rules: { ...config.rules, experiments: { downshift: 0 } },
        },
      }),
    ),
  );
  expect(off.pick).toBe("claude:opus@high");
  expect(off.experiments.downshift).toBe("off");
  expect(off.downshift).toEqual(result.downshift);
  expect(off.reason).not.toContain("downshift experiment");
  const partial = downshiftDeps({
    config: {
      ...config,
      rules: { ...config.rules, experiments: { downshift: 0.1 } },
    },
    random: () => 0.09,
  });
  expect(record(await route("task", {}, partial)).experiments.downshift).toBe(
    "on",
  );
  expect(
    record(await route("task", {}, { ...partial, random: () => 0.1 }))
      .experiments.downshift,
  ).toBe("off");
});

test.each([
  [
    {
      previousAttempt: previousAttemptFrom({
        harness: "codex",
        model: "terra",
        effort: "high",
        status: "done",
      }),
    },
    "retry",
  ],
  [{ refusalFallback: true }, "refusal fallback"],
  [{ seats: 1 }, "panel"],
  [{ seatSelection: true }, "panel"],
  [{ minimumTier: 2 }, "role minimum tier"],
] as const)("downshift excludes %j", async (options, skippedReason) => {
  const result = record(await route("task", options, downshiftDeps()));
  expect(result.downshift).toMatchObject({ eligible: false, skippedReason });
  expect(result.experiments).not.toHaveProperty("downshift");
});

test.each([
  ["taste", 0.5, "needs taste"],
  ["taste", 1, "needs taste"],
  ["browser", 0.5, "needs browser"],
  ["browser", 1, "needs browser"],
  ["missing", 0, "missing judgments"],
] as const)(
  "downshift excludes %s at %s",
  async (kind, score, skippedReason) => {
    const result = record(
      await route(
        "task",
        {},
        downshiftDeps({
          client: {
            systemOne: async () => {
              const reply =
                kind === "missing"
                  ? jevReply("claude:opus", downshiftProbabilities)
                  : judgedReply(
                      "claude:opus",
                      downshiftProbabilities,
                      "hard",
                      kind === "taste" ? score : 0.1,
                    );
              if (kind === "browser") reply.answers.needsBrowser.noul = score;
              return reply;
            },
          },
        }),
      ),
    );
    expect(result.downshift).toMatchObject({ eligible: false, skippedReason });
    expect(result.experiments.downshift).toBeUndefined();
  },
);

test("downshift includes scores below the threshold and clamps the original effort on the cheaper target", async () => {
  const result = record(
    await route(
      "task",
      {},
      downshiftDeps({
        client: {
          systemOne: async () => {
            const reply = judgedReply(
              "claude:opus",
              {
                ...downshiftProbabilities,
                "pi:openrouter/model": 0.19,
                "codex:terra": 0.01,
              },
              "hard",
              0.49,
            );
            reply.answers.needsBrowser.noul = 0.49;
            return reply;
          },
        },
      }),
    ),
  );
  expect(result.downshift?.to).toBe("pi:openrouter/model@medium");
  expect(result.pick).toBe("pi:openrouter/model@medium");
  const explicitEffort = record(
    await route(
      "task",
      { effort: "high" },
      downshiftDeps({
        config: {
          ...config,
          models: config.models.map((model) =>
            model.id === "codex:terra" ? { ...model, efforts: ["low"] } : model,
          ),
          rules: { ...config.rules, experiments: { downshift: 1 } },
        },
        doctor: async () => ({
          ...detection,
          candidates: ["claude:opus@high", "codex:terra@low"],
        }),
      }),
    ),
  );
  expect(explicitEffort.pick).toBe("claude:opus@high");
  expect(explicitEffort.downshift?.skippedReason).toBe(
    "no cheaper candidate at the required effort",
  );
});

test("downshift honors the verification-worker floor and xhigh ceiling", async () => {
  for (const effort of ["xhigh", "max"]) {
    const dependencies = downshiftDeps();
    dependencies.config = {
      ...dependencies.config,
      models: config.models.map((model) =>
        model.id === "codex:terra"
          ? { ...model, efforts: ["medium", effort] }
          : model,
      ),
    };
    dependencies.doctor = async () => ({
      ...detection,
      candidates: ["claude:opus@high", "codex:terra@medium"],
    });
    const result = record(
      await route("task", { role: "verification-worker" }, dependencies),
    );
    if (effort === "xhigh") {
      expect(result.pick).toBe("codex:terra@xhigh");
    } else {
      expect(result.pick).toBe("claude:opus@high");
      expect(result.downshift).toMatchObject({
        eligible: false,
        skippedReason: "no cheaper candidate at the required effort",
      });
    }
  }
});

test.each([
  [
    "equal and higher prices",
    {
      ...downshiftPricing,
      openai: { models: { terra: { cost: { output: 15 } } } },
      openrouter: { models: { model: { cost: { output: 16 } } } },
    },
  ],
  ["missing prices", null],
  ["missing source price", { openai: downshiftPricing.openai }],
  ["missing target prices", { anthropic: downshiftPricing.anthropic }],
] as const)("downshift excludes routes with %s", async (_name, pricing) => {
  const result = record(
    await route(
      "task",
      {},
      downshiftDeps({ loadPricing: async () => pricing }),
    ),
  );
  expect(result.downshift).toMatchObject({
    eligible: false,
    skippedReason: "no cheaper candidate",
  });
});

const downshiftFilterCases: [string, RouteOptions, Partial<RouteDeps>][] = [
  [
    "availability",
    {},
    {
      doctor: async () => ({
        ...detection,
        candidates: ["claude:opus@high", "pi:openrouter/model@medium"],
      }),
    },
  ],
  ["vendor exclusion", { excludeVendor: ["openai"] }, {}],
  ["distinctness", { distinctFrom: ["codex:terra"] }, {}],
  [
    "confidentiality",
    { confidential: true },
    {
      config: {
        ...config,
        rules: {
          ...config.rules,
          experiments: { downshift: 1 },
          confidentialExcludedModels: ["codex:terra"],
        },
      },
    },
  ],
  [
    "ignored models",
    {},
    {
      config: {
        ...config,
        ignoredModels: ["codex:terra"],
        rules: { ...config.rules, experiments: { downshift: 1 } },
      },
    },
  ],
  [
    "pool hard limit",
    {},
    {
      getQuota: async () => ({
        quota: { claude: pool(50), codex: pool(95) },
        ageMs: 0,
      }),
    },
  ],
  [
    "model hard limit",
    {},
    {
      getQuota: async () => ({
        quota: {
          claude: pool(50),
          codex: pool(50, 0, [
            {
              label: "terra",
              usedPercent: 95,
              resetsAt: "",
              paceGap: 0,
              models: ["codex:terra"],
            },
          ]),
        },
        ageMs: 0,
      }),
    },
  ],
];
test.each(downshiftFilterCases)(
  "downshift respects %s",
  async (_name, options, overrides) => {
    const result = record(
      await route("task", options, downshiftDeps(overrides)),
    );
    expect(result.pick).toBe("pi:openrouter/model@medium");
  },
);

const downshiftHarnessCases: RouteOptions[] = [
  { claudeOnly: true },
  { harnessOnly: "claude" as const },
  { confined: true },
  { appendSystemPromptFile: "/repo/system.md", excludeVendor: ["openai"] },
];
test.each(downshiftHarnessCases)(
  "downshift respects harness requirements %j",
  async (options) => {
    const result = record(await route("task", options, downshiftDeps()));
    expect(result.downshift).toMatchObject({
      eligible: false,
      skippedReason: "no cheaper candidate",
    });
  },
);

test("pins and routing failures record why downshift did not apply", async () => {
  const pinned = await pinnedRoute(
    config.models[0],
    "high",
    {},
    downshiftDeps(),
  );
  expect(pinned.downshift).toMatchObject({
    eligible: false,
    skippedReason: "pinned by caller",
  });
  expect(pinned.experiments.downshift).toBeUndefined();
  const fallback = record(
    await route(
      "task",
      {},
      downshiftDeps({
        client: {
          systemOne: async () => {
            throw new Error("offline");
          },
        },
      }),
    ),
  );
  expect(fallback.downshift).toMatchObject({
    eligible: false,
    skippedReason: "fallback",
  });
  expect(fallback.experiments.downshift).toBeUndefined();
});

test("retries inherit the downshift assignment and --up restores the exact original model and effort", async () => {
  const first = record(await route("task", {}, downshiftDeps()));
  const retryOptions = {
    priorRoute: first,
    previousAttempt: previousAttemptFrom({
      harness: "codex",
      model: "terra",
      effort: "high",
      status: "done",
    }),
  };
  const retry = record(await route("task", retryOptions, downshiftDeps()));
  expect(retry.experiments.downshift).toBe("on");
  expect(retry.downshift).toMatchObject({
    ...first.downshift,
    eligible: false,
    skippedReason: "retry",
  });
  const recoveryOptions = {
    ...retryOptions,
    recoverDownshift: true,
    strongerThan: { modelId: "codex:terra", effort: "high" },
  };
  const recovery = record(
    await route(
      "task",
      recoveryOptions,
      downshiftDeps({
        client: {
          systemOne: async () => {
            throw new Error("must not call Jev");
          },
        },
      }),
    ),
  );
  expect(recovery.pick).toBe("claude:opus@high");
  expect(recovery.experiments.downshift).toBe("on");
  expect(recovery.downshift?.eligible).toBe(false);
  expect(recovery.reason).toContain("downshift recovery: claude:opus@high");
  await expect(
    route(
      "task",
      { ...recoveryOptions, excludeVendor: ["anthropic"] },
      downshiftDeps(),
    ),
  ).rejects.toThrow("Downshift control");
  await expect(
    route(
      "task",
      { ...recoveryOptions, effort: "low" },
      downshiftDeps({
        config: {
          ...config,
          models: config.models.map((model) =>
            model.id === "claude:opus"
              ? { ...model, efforts: ["low", "high"] }
              : model,
          ),
        },
      }),
    ),
  ).rejects.toThrow("original effort high");
  await expect(
    route(
      "task",
      recoveryOptions,
      downshiftDeps({
        getQuota: async () => ({
          quota: { claude: pool(95), codex: pool(50) },
          ageMs: 0,
        }),
      }),
    ),
  ).rejects.toThrow("Downshift control");
  const control = record(
    await route(
      "task",
      {},
      downshiftDeps({
        config: {
          ...config,
          rules: { ...config.rules, experiments: { downshift: 0 } },
        },
      }),
    ),
  );
  const controlRetry = record(
    await route("task", { priorRoute: control }, downshiftDeps()),
  );
  expect(controlRetry.experiments.downshift).toBe("off");
  expect(controlRetry.pick).toBe("claude:opus@high");
  const pinRetry = await pinnedRoute(
    config.models[0],
    "high",
    { priorRoute: first },
    downshiftDeps(),
  );
  expect(pinRetry.experiments.downshift).toBe("on");
  expect(pinRetry.downshift?.eligible).toBe(false);
});

test("downshift feedback is supplied to Jev only with outcomeFeedback on", async () => {
  const states: any[] = [];
  const dependencies = downshiftDeps({
    recentDownshifts: async () => [
      "claude:opus@high → codex:terra@high: 10 of 10 downshifted runs rated good",
    ],
    client: {
      systemOne: async ({ state }) => {
        states.push(state);
        return judgedReply("claude:opus", downshiftProbabilities, "hard", 0);
      },
    },
  });
  for (const outcomeFeedback of [1, 0])
    await route(
      "task",
      {},
      {
        ...dependencies,
        config: {
          ...dependencies.config,
          rules: {
            ...dependencies.config.rules,
            experiments: { outcomeFeedback },
          },
        },
      },
    );
  expect(states[0].recentDownshifts).toHaveLength(1);
  expect(states[1]).not.toHaveProperty("recentDownshifts");
});

test("downshift uses the policy pick as its control even when Jev picked another model", async () => {
  const dependencies = downshiftDeps();
  dependencies.config = {
    ...dependencies.config,
    rules: { ...dependencies.config.rules, policy: "judgments" },
  };
  dependencies.client = {
    systemOne: async () =>
      judgedReply("claude:opus", downshiftProbabilities, "bounded", 0.1),
  };
  const result = record(await route("task", {}, dependencies));
  expect(result).toMatchObject({
    policy: "judgments",
    rawPick: "claude:opus",
    pick: "pi:openrouter/model@medium",
    downshift: {
      from: "codex:terra@high",
      to: "pi:openrouter/model@medium",
      eligible: true,
    },
  });
});
