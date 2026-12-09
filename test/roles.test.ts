import { expect, test } from "bun:test";
import { DEFAULT_CONFIG, modelIdentity, type Config } from "../src/config.ts";
import { constrainCandidates, inheritConstraints } from "../src/constraints.ts";
import {
  callerVendor,
  resolveRole,
  ROLE_DEFAULTS,
  roleEffort,
  supportsRoleEffort,
  type Role,
} from "../src/roles.ts";

const config: Config = {
  ...DEFAULT_CONFIG,
  models: [
    {
      id: "claude:opus",
      harness: "claude",
      model: "opus",
      efforts: ["high", "xhigh"],
    },
    {
      id: "codex:sol",
      harness: "codex",
      model: "sol",
      efforts: ["high", "xhigh"],
    },
    { id: "codex:sol-2", harness: "codex", model: "sol-2", efforts: ["high"] },
  ],
};
const candidates = config.models.map((model) => ({
  ...model,
  ...modelIdentity(model),
}));

test("catalog identity comes from one boundary including pi provider paths", () => {
  expect(
    modelIdentity({
      id: "pi:openrouter/anthropic/claude-opus",
      harness: "pi",
      model: "openrouter/anthropic/claude-opus",
      efforts: [],
    }),
  ).toEqual({ vendor: "anthropic", family: "opus" });
  expect(() =>
    modelIdentity({ ...config.models[0], vendor: "Bad Vendor" }),
  ).toThrow("Invalid vendor");
  expect(() => modelIdentity({ ...config.models[0], family: "" })).toThrow(
    "missing family",
  );
});

test("hard filters exclude vendor, model, family and vendor identity", () => {
  expect(
    constrainCandidates(candidates, { excludeVendor: ["openai"] }, config).map(
      ({ id }) => id,
    ),
  ).toEqual(["claude:opus"]);
  expect(
    constrainCandidates(
      candidates,
      { distinctFrom: ["codex:sol"] },
      config,
    ).map(({ id }) => id),
  ).toEqual(["claude:opus"]);
  expect(
    constrainCandidates(
      candidates,
      { distinctFrom: ["codex:sol"], distinctBy: "model" },
      config,
    ),
  ).toHaveLength(2);
  expect(
    constrainCandidates(
      candidates,
      { distinctFrom: ["codex:sol"], distinctBy: "vendor" },
      config,
    ),
  ).toHaveLength(1);
  expect(() =>
    constrainCandidates(candidates, { excludeVendor: ["unknown"] }, config),
  ).toThrow("known vendors");
  expect(() =>
    constrainCandidates(
      candidates,
      { distinctFrom: ["codex:unknown"] },
      config,
    ),
  ).toThrow("Unknown --distinct-from");
  expect(() =>
    constrainCandidates(candidates, { distinctBy: "bad" as never }, config),
  ).toThrow("--distinct-by");
});

test("every typed role applies defaults and explicit flags replace defaults", async () => {
  for (const role of Object.keys(ROLE_DEFAULTS) as Role[]) {
    const resolved = await resolveRole(
      { role, excludeVendor: ["openai"] },
      config,
    );
    expect(resolved.hint).toBe(ROLE_DEFAULTS[role].hint);
    expect(roleEffort(resolved, ["low", "high", "xhigh"], "low")).toBe(
      ROLE_DEFAULTS[role].effort,
    );
    const overridden = await resolveRole(
      {
        role,
        excludeVendor: ["anthropic"],
        hint: "custom",
        effort: "low",
        seats: 2,
        readOnly: false,
      },
      config,
    );
    expect(overridden).toMatchObject({
      excludeVendor: ["anthropic"],
      hint: "custom",
      seats: 2,
      readOnly: false,
    });
    expect(roleEffort(overridden, ["low", "high"], "high")).toBe("low");
    expect(overridden.sources?.hint).toBe("flag");
  }
  expect(roleEffort({}, ["high"], "high")).toBe("high");
  expect(() => roleEffort({ role: "feature" }, ["high"], "high")).toThrow(
    "effort floor",
  );
  expect(roleEffort({ role: "feature" }, ["xhigh"], "xhigh")).toBe("xhigh");
  expect(() => roleEffort({ effort: "low" }, ["high"], "high")).toThrow(
    "Unsupported",
  );
  await expect(
    resolveRole({ role: "unknown" as Role }, config),
  ).rejects.toThrow("known roles");
  expect(await resolveRole({}, config)).toMatchObject({ sources: {} });
});

test("caller detection rejects unknown and ambiguous markers and resolves vendor through catalog", async () => {
  expect(await callerVendor(config, {})).toBeUndefined();
  expect(
    await callerVendor(config, { CLAUDECODE: "1", CODEX_THREAD_ID: "x" }),
  ).toBeUndefined();
  expect(await callerVendor(config, { CLAUDECODE: "1" })).toBe("anthropic");
  expect(await callerVendor(config, { CODEX_THREAD_ID: "x" })).toBe("openai");
  expect(await callerVendor(DEFAULT_CONFIG, { CODEX_CI: "1" })).toBeUndefined();
  const environment = { ...process.env };
  try {
    delete process.env.CLAUDECODE;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CODEX_CI;
    await expect(resolveRole({ role: "cross-judge" }, config)).rejects.toThrow(
      "pass --exclude-vendor",
    );
    process.env.CLAUDECODE = "1";
    expect(await resolveRole({ role: "second-opinion" }, config)).toMatchObject(
      {
        excludeVendor: ["anthropic"],
        sources: { excludeVendor: "role" },
      },
    );
  } finally {
    for (const name of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI"]) {
      if (environment[name] === undefined) delete process.env[name];
      else process.env[name] = environment[name];
    }
  }
});

test("retry constraints union exclusions and preserve role and confinement", () => {
  const saved = {
    role: "explorer",
    excludeVendor: ["openai"],
    distinctFrom: ["claude:opus"],
    distinctBy: "family",
    readOnly: true,
    isolation: "worktree",
    base: "main",
  } as const;
  const mutable = {
    ...saved,
    excludeVendor: [...saved.excludeVendor],
    distinctFrom: [...saved.distinctFrom],
  };
  expect(inheritConstraints(undefined, {})).toEqual({});
  expect(
    inheritConstraints(mutable, {
      excludeVendor: ["anthropic"],
      readOnly: false,
    }),
  ).toMatchObject({
    excludeVendor: ["openai", "anthropic"],
    role: "explorer",
    readOnly: true,
    isolation: "worktree",
    base: "main",
  });
  expect(() => inheritConstraints(mutable, { distinctBy: "model" })).toThrow(
    "Retry cannot change",
  );
});

test("role effort eligibility honors the floor and explicit overrides", () => {
  expect(supportsRoleEffort({}, ["low"])).toBe(true);
  expect(supportsRoleEffort({ role: "feature" }, ["high"])).toBe(false);
  expect(supportsRoleEffort({ role: "feature" }, ["xhigh"])).toBe(true);
  expect(supportsRoleEffort({ role: "feature", effort: "low" }, ["low"])).toBe(
    true,
  );
});

test("retry drops saved effort and seats and labels inherited sources", () => {
  const inherited = inheritConstraints(
    {
      effort: "high",
      seats: 3,
      excludeVendor: ["anthropic"],
      sources: { excludeVendor: "flag" },
    },
    {},
  );
  expect(inherited.effort).toBeUndefined();
  expect(inherited.seats).toBeUndefined();
  expect(inherited.sources?.excludeVendor).toBe("inherited");
});

test("all role efforts respect a single ceiling unless explicitly overridden", () => {
  for (const role of Object.keys(ROLE_DEFAULTS) as Role[]) {
    expect(
      roleEffort({ role }, ["low", "high", "xhigh", "ultra"], "ultra"),
    ).toBe("xhigh");
    expect(roleEffort({ role, effort: "ultra" }, ["ultra"], "low")).toBe(
      "ultra",
    );
  }
  expect(ROLE_DEFAULTS.explorer.effort).toBe("low");
  expect(supportsRoleEffort({ role: "feature" }, ["ultra"])).toBe(false);
  expect(supportsRoleEffort({ effort: "low" }, ["high"])).toBe(false);
});

test("environment fallback requires one vendor shared by every harness model", async () => {
  const mixed = {
    ...config,
    models: [
      ...config.models,
      {
        id: "codex:other",
        harness: "codex" as const,
        model: "other",
        vendor: "example",
        family: "other",
        efforts: ["high"],
      },
    ],
  };
  expect(await callerVendor(mixed, { CODEX_THREAD_ID: "x" })).toBeUndefined();
  expect(
    await callerVendor(config, {
      SMART_ROUTER_HANDLE: "missing",
      CLAUDECODE: "1",
    }),
  ).toBeUndefined();
});

test("T3 thread identity resolves attached children ahead of inherited harness markers", async () => {
  const { createSession, SESSION_STATUS } = await import("../src/sessions.ts");
  const codex = await createSession({
    harness: "codex",
    model: "sol",
    effort: "high",
    cwd: process.cwd(),
    prompt: "caller",
    status: SESSION_STATUS.done,
    runner: "t3",
    t3ThreadId: "thread:codex-child",
  });
  const markers = { CLAUDECODE: "1", CODEX_THREAD_ID: "parent" };
  expect(
    await callerVendor(config, {
      ...markers,
      T3CODE_THREAD_ID: "thread:codex-child",
    }),
  ).toBe("openai");
  const pi = {
    id: "pi:example/opus",
    harness: "pi" as const,
    model: "example/opus",
    vendor: "example",
    family: "opus",
    efforts: ["high"],
  };
  const piConfig = { ...config, models: [...config.models, pi] };
  await createSession({
    harness: "pi",
    model: pi.model,
    effort: "high",
    cwd: process.cwd(),
    prompt: "caller",
    status: SESSION_STATUS.done,
    runner: "t3",
    t3ThreadId: "thread:pi-child",
  });
  expect(
    await callerVendor(piConfig, {
      ...markers,
      T3CODE_THREAD_ID: "thread:pi-child",
    }),
  ).toBe("example");
  expect(
    await callerVendor(piConfig, {
      ...markers,
      T3CODE_THREAD_ID: "thread:pi-child",
      SMART_ROUTER_HANDLE: codex.handle,
    }),
  ).toBe("openai");
  expect(
    await callerVendor(config, {
      CODEX_THREAD_ID: "native",
      T3CODE_THREAD_ID: "thread:unattached",
    }),
  ).toBe("openai");
  await createSession({
    harness: "claude",
    model: "opus",
    effort: "high",
    cwd: process.cwd(),
    prompt: "duplicate",
    status: SESSION_STATUS.done,
    runner: "t3",
    t3ThreadId: "thread:codex-child",
  });
  expect(
    await callerVendor(config, {
      ...markers,
      T3CODE_THREAD_ID: "thread:codex-child",
    }),
  ).toBeUndefined();
});

test("panel spread and tier defaults are generated and explicit distinctness replaces spread", async () => {
  const { roleSkillSection } = await import("../src/roles.ts");
  for (const role of ["arena-runner", "interrogate-reviewer"] as const) {
    const resolved = await resolveRole({ role }, config);
    expect(resolved).toMatchObject({
      minimumTier: 2,
      vendorSpread: true,
      sources: { minimumTier: "role", vendorSpread: "role" },
    });
    const explicit = await resolveRole({ role, distinctBy: "model" }, config);
    expect(explicit).toMatchObject({
      minimumTier: 2,
      vendorSpread: false,
      sources: { vendorSpread: "flag" },
    });
  }
  expect(roleSkillSection()).toContain("| Minimum tier | Vendor spread |");
  expect(roleSkillSection()).toContain("| 3 | 2 | unused vendors first |");
  expect(roleSkillSection()).toContain("\n\nAll roles have an effort ceiling");
});
