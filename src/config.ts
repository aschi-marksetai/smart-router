import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir } from "./paths.ts";
import { record, isMissingFile } from "./files.ts";

export const CONFIG_VERSION = 1;
export const DEFAULT_EFFORT = "medium";
export const DEFAULT_CLAUDE_PERMISSION_MODE = "bypassPermissions";
export const DEFAULT_CODEX_SANDBOX = "workspace-write";
// Pinned so routing does not change when the jev-latest alias moves; bump deliberately.
// The two providers name the same release differently, and OpenRouter rejects TypeSafe's id.
export const DEFAULT_JEV_MODELS = {
  typesafe: "jev-1.14.0",
  openrouter: "typesafe/jev-1.14-20261014",
  openai: "gpt-6-luna",
} as const;
export const TYPESAFE_API_KEY_ENV = "TYPESAFE_API_KEY";
export const OPENAI_API_KEY_ENV = "OPENAI_API_KEY";
export const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";
export const DEFAULT_CONFIDENTIAL_EXCLUDED_MODELS: string[] = [];
export const DEFAULT_MAX_RUNNING = 6;
export const DEFAULT_MAX_PER_CALLER = 3;
export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_QUOTA_CUTOFF_PERCENT = 95;
export const DEFAULT_PACE_TILT = 1;
export const ROUTE_POLICY_JEV = "jev";
export const ROUTE_POLICY_JUDGMENTS = "judgments";
// Probability of each experiment's "on" arm; 0 or 1 pins it.
export const DEFAULT_EXPERIMENTS = {
  repoContext: 0.5,
  outcomeFeedback: 0.5,
  downshift: 0,
};
export const NATIVE_SUBAGENT_GUARD_BLOCK = "block";
export const DEFAULT_NATIVE_SUBAGENT_ALLOW_TYPES = [
  "claude-code-guide",
  "statusline-setup",
];
export const DIRECT_MODEL_ALLOW = "allow";
export const DIRECT_MODEL_DENY = "deny";
export const DEFAULT_HARNESS_CAPABILITIES: Record<HarnessName, string> = {
  claude: "",
  codex: "",
  pi: "",
};
const CONFIG_FILE_NAME = "config.json";
const ROUTER_PROVIDERS = Object.keys(DEFAULT_JEV_MODELS);
const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Tier 1 is cheapest, 4 strongest. Matched against the model name; the first match wins.
export const MODEL_TRAIT_DEFAULTS: {
  match: string;
  tier: number;
  taste?: boolean;
}[] = [
  { match: "luna", tier: 1 },
  { match: "haiku", tier: 1 },
  { match: "terra", tier: 2 },
  { match: "sonnet", tier: 2 },
  { match: "sol", tier: 3 },
  { match: "astra", tier: 4 },
  { match: "opus", tier: 4, taste: true },
  { match: "fable", tier: 4, taste: true },
];

export type HarnessName = "claude" | "codex" | "pi";
export const OPENROUTER_PROVIDER_PREFIX = "openrouter/";
export const HARNESS_VENDORS: Record<HarnessName, string | undefined> = {
  claude: "anthropic",
  codex: "openai",
  pi: undefined,
};
export type NormalizedModel = ModelConfig & { vendor: string; family: string };
export type NormalizedConfig = Omit<Config, "models"> & {
  models: NormalizedModel[];
};
const normalizedModels = new WeakMap<ModelConfig, NormalizedModel>();

export function normalizeModel(model: ModelConfig): NormalizedModel {
  const cached = normalizedModels.get(model);
  if (cached) return cached;
  const normalized = { ...model, ...modelIdentity(model) };
  normalizedModels.set(model, normalized);
  normalizedModels.set(normalized, normalized);
  return normalized;
}

export function normalizeConfig(config: Config): NormalizedConfig {
  return { ...config, models: config.models.map(normalizeModel) };
}

export type HarnessConfig = {
  enabled: boolean;
  auth?: "subscription" | "api-key";
  binary?: string;
  capabilities?: string;
};
export type PiHarnessConfig = Omit<HarnessConfig, "auth"> & {
  auth?: "api-key";
};
export type ProviderConfig = { apiKeyEnv: string };
export type ModelConfig = {
  id: string;
  harness: HarnessName;
  model: string;
  efforts: string[];
  vendor?: string;
  family?: string;
  tier?: number;
  taste?: boolean;
};
export type DirectModelRule =
  typeof DIRECT_MODEL_ALLOW | typeof DIRECT_MODEL_DENY;
export type RoutePolicy =
  typeof ROUTE_POLICY_JEV | typeof ROUTE_POLICY_JUDGMENTS;
export type ExperimentName = keyof typeof DEFAULT_EXPERIMENTS;
export type ConcurrencyRules = {
  maxRunning: number;
  maxPerCaller: number;
  maxDepth: number;
};
export type RouterConfig = {
  model: string;
  apiKeyEnv?: string;
  provider: keyof typeof DEFAULT_JEV_MODELS;
  zdr: boolean;
};
export type Config = {
  version: number;
  harnesses: {
    claude?: HarnessConfig;
    codex?: HarnessConfig;
    pi?: PiHarnessConfig;
  };
  providers: Record<string, ProviderConfig>;
  models: ModelConfig[];
  ignoredModels: string[];
  rules: {
    directModel?: DirectModelRule;
    // A pool left out keeps its default; null turns that pool's cutoff off.
    quotaCutoffPercent?: Partial<Record<HarnessName, number | null>>;
    modelWindowCutoffPercent?: number;
    paceTilt?: number;
    policy?: RoutePolicy;
    experiments?: Partial<Record<ExperimentName, number>>;
    nativeSubagentGuard?: typeof NATIVE_SUBAGENT_GUARD_BLOCK | "warn" | "off";
    nativeSubagentAllowTypes?: string[];
    confidentialExcludedModels?: string[];
    confidentialPathGlobs?: string[];
    confidentialRequireZdr?: boolean;
    stoppingPointRequiredFor?: string[];
    confidenceFloor?: number;
    concurrency?: ConcurrencyRules;
  };
  defaultModelId: string;
  defaultEffort: string;
  spawn: {
    claudePermissionMode: string;
    codexSandbox: string;
    codexExtraWritableRoots?: string[];
    codexLocalhostNeedsNetwork?: boolean;
    autoSandbox: boolean;
    allowFullAccess: boolean;
  };
  jev: RouterConfig;
  challenger?: RouterConfig & { share: number };
  quota: { enabled: boolean; providers: Partial<Record<HarnessName, string>> };
  updates?: { check: boolean };
};

export const DEFAULT_CONFIG: Config = {
  version: CONFIG_VERSION,
  harnesses: {},
  providers: {},
  models: [],
  ignoredModels: [],
  rules: {
    confidentialExcludedModels: DEFAULT_CONFIDENTIAL_EXCLUDED_MODELS,
    confidentialRequireZdr: false,
    directModel: DIRECT_MODEL_ALLOW,
    quotaCutoffPercent: {
      claude: DEFAULT_QUOTA_CUTOFF_PERCENT,
      codex: DEFAULT_QUOTA_CUTOFF_PERCENT,
    },
    modelWindowCutoffPercent: DEFAULT_QUOTA_CUTOFF_PERCENT,
    paceTilt: DEFAULT_PACE_TILT,
    policy: ROUTE_POLICY_JEV,
    experiments: DEFAULT_EXPERIMENTS,
    nativeSubagentGuard: NATIVE_SUBAGENT_GUARD_BLOCK,
    nativeSubagentAllowTypes: DEFAULT_NATIVE_SUBAGENT_ALLOW_TYPES,
    concurrency: {
      maxRunning: DEFAULT_MAX_RUNNING,
      maxPerCaller: DEFAULT_MAX_PER_CALLER,
      maxDepth: DEFAULT_MAX_DEPTH,
    },
  },
  defaultModelId: "",
  defaultEffort: DEFAULT_EFFORT,
  spawn: {
    claudePermissionMode: DEFAULT_CLAUDE_PERMISSION_MODE,
    codexSandbox: DEFAULT_CODEX_SANDBOX,
    codexExtraWritableRoots: [],
    codexLocalhostNeedsNetwork: false,
    autoSandbox: true,
    allowFullAccess: true,
  },
  jev: {
    model: DEFAULT_JEV_MODELS.typesafe,
    provider: "typesafe",
    zdr: false,
  },
  quota: { enabled: true, providers: { claude: "claude", codex: "codex" } },
  updates: { check: true },
};

export function configPath(): string {
  return join(configDir(), CONFIG_FILE_NAME);
}

export function jevApiKeyEnv(config: Config): string {
  if (config.jev.apiKeyEnv) return config.jev.apiKeyEnv;
  if (config.jev.provider === "openrouter") return OPENROUTER_API_KEY_ENV;
  if (config.jev.provider === "openai") return OPENAI_API_KEY_ENV;
  return TYPESAFE_API_KEY_ENV;
}

export function modelIdentity(model: ModelConfig): {
  vendor: string;
  family: string;
} {
  const isOpenRouter = model.model.startsWith(OPENROUTER_PROVIDER_PREFIX);
  const providerPath = model.model
    .slice(OPENROUTER_PROVIDER_PREFIX.length)
    .split("/");
  const derivedVendor =
    isOpenRouter && providerPath.length >= 2 && providerPath[1]
      ? providerPath[0]
      : undefined;
  const vendor =
    model.vendor ?? HARNESS_VENDORS[model.harness] ?? derivedVendor;
  const tokens = model.model.split(/[^a-z0-9]+/);
  const family =
    model.family ??
    MODEL_TRAIT_DEFAULTS.find(({ match }) => tokens.includes(match))?.match ??
    (HARNESS_VENDORS[model.harness] ? model.model : undefined);
  if (!vendor)
    throw new Error(
      `${model.id}: missing vendor; declare vendor or use openrouter/<vendor>/<model>`,
    );
  if (!family)
    throw new Error(
      `${model.id}: missing family; declare family for an unknown model line`,
    );
  if (
    typeof vendor !== "string" ||
    !/^[a-z][a-z0-9-]*$/.test(vendor) ||
    typeof family !== "string" ||
    !family.length
  )
    throw new Error(`Invalid vendor or family for ${model.id}`);
  return { vendor, family };
}

function withModelTraitDefaults(model: ModelConfig): NormalizedModel {
  const normalized = normalizeModel(model);
  model = normalized;
  const defaults = MODEL_TRAIT_DEFAULTS.find(({ match }) =>
    model.model.split(/[^a-z0-9]+/).includes(match),
  );
  if (!defaults) return normalized;
  const configured = {
    ...normalized,
    tier: model.tier ?? defaults.tier,
    ...(model.taste === undefined && defaults.taste ? { taste: true } : {}),
  };
  normalizedModels.set(configured, configured);
  return configured;
}

export async function loadConfig(): Promise<NormalizedConfig> {
  try {
    const saved = JSON.parse(await readFile(configPath(), "utf8"));
    const confidentialExcludedModels =
      saved.rules?.confidentialExcludedModels ??
      saved.rules?.confidentialExcludedProviders?.map(
        (provider: string) => `pi:${provider}/*`,
      ) ??
      DEFAULT_CONFIDENTIAL_EXCLUDED_MODELS;
    const rules = {
      ...DEFAULT_CONFIG.rules,
      ...saved.rules,
      confidentialExcludedModels,
    };
    delete rules.confidentialExcludedProviders;
    const jev: Config["jev"] = { ...DEFAULT_CONFIG.jev, ...saved.jev };
    if (saved.jev?.model === undefined)
      jev.model = DEFAULT_JEV_MODELS[jev.provider];
    if (
      jev.apiKeyEnv === TYPESAFE_API_KEY_ENV ||
      jev.apiKeyEnv === OPENROUTER_API_KEY_ENV
    )
      delete jev.apiKeyEnv;
    validateChallenger(saved.challenger, jev);
    const downshift = saved.rules?.experiments?.downshift;
    if (
      downshift !== undefined &&
      (typeof downshift !== "number" || !(downshift >= 0 && downshift <= 1))
    )
      throw new Error(
        "Invalid rules.experiments.downshift: require a number in [0, 1]",
      );
    return {
      ...DEFAULT_CONFIG,
      ...saved,
      models: (saved.models ?? DEFAULT_CONFIG.models).map(
        withModelTraitDefaults,
      ),
      rules: {
        ...DEFAULT_CONFIG.rules,
        ...rules,
        quotaCutoffPercent: {
          ...DEFAULT_CONFIG.rules.quotaCutoffPercent,
          ...saved.rules?.quotaCutoffPercent,
        },
        experiments: {
          ...DEFAULT_CONFIG.rules.experiments,
          ...saved.rules?.experiments,
        },
        concurrency: {
          ...DEFAULT_CONFIG.rules.concurrency,
          ...saved.rules?.concurrency,
        },
      },
      updates: { ...DEFAULT_CONFIG.updates, ...saved.updates },
      jev,
      spawn: { ...DEFAULT_CONFIG.spawn, ...saved.spawn },
      quota: {
        ...DEFAULT_CONFIG.quota,
        ...saved.quota,
        ...(saved.quota && "providers" in saved.quota
          ? { providers: saved.quota.providers }
          : {}),
      },
    };
  } catch (error) {
    if (isMissingFile(error))
      return normalizeConfig(structuredClone(DEFAULT_CONFIG));
    throw error;
  }
}

export function harnessBinary(config: Config, harness: HarnessName): string {
  return config.harnesses[harness]?.binary ?? harness;
}

export async function saveConfig(config: Config): Promise<void> {
  await mkdir(configDir(), { recursive: true });
  const destination = await realpath(configPath()).catch((error: unknown) => {
    if (isMissingFile(error)) return configPath();
    throw error;
  });
  await writeFile(destination, `${JSON.stringify(config, null, 2)}\n`);
}

function validateChallenger(value: unknown, incumbent: RouterConfig): void {
  if (value === undefined) return;
  const challenger = record(value);
  if (!challenger) throw new Error("Invalid challenger: require an object");
  if (
    typeof challenger.provider !== "string" ||
    !ROUTER_PROVIDERS.includes(challenger.provider)
  )
    throw new Error(
      `Invalid challenger.provider: expected ${ROUTER_PROVIDERS.join(", ")}`,
    );
  if (typeof challenger.model !== "string" || !challenger.model.trim())
    throw new Error("Invalid challenger.model: require a nonempty string");
  if (typeof challenger.zdr !== "boolean")
    throw new Error("Invalid challenger.zdr: require a boolean");
  if (
    typeof challenger.share !== "number" ||
    !(challenger.share >= 0 && challenger.share <= 1)
  )
    throw new Error("Invalid challenger.share: require a number in [0, 1]");
  if (incumbent.zdr && !challenger.zdr)
    throw new Error("challenger.zdr must be true when jev.zdr is true");
  if (challenger.apiKeyEnv === undefined) return;
  if (
    typeof challenger.apiKeyEnv !== "string" ||
    !API_KEY_ENV_PATTERN.test(challenger.apiKeyEnv)
  )
    throw new Error(
      "Invalid challenger.apiKeyEnv: require an environment variable name",
    );
}
