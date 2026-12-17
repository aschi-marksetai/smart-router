import {
  constrainCandidates,
  constraintDescription,
  NoCandidatesError,
} from "./constraints.ts";
import {
  resolveRole,
  EFFORT_ORDER,
  DEFAULT_DISTINCT_BY,
  effortConstraintReason,
  roleEffort,
  supportsRoleEffort,
  ROLE_DEFAULTS,
  type RoutingConstraints,
} from "./roles.ts";
import { createHash, randomUUID } from "node:crypto";
import { resetAwareQuota, resetWarnings } from "./resets.ts";
import { readFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { choice, noul, TypeSafeClient } from "@typesafe-ai/sdk";
import {
  applyQuotaLimits,
  poolImbalance,
  quotaLimitReason,
  fallbackCandidate,
  paceSummary,
  pinWarnings,
  weightedPick,
  type Exclusion,
} from "./balance.ts";
import {
  normalizeConfig,
  normalizeModel,
  OPENROUTER_PROVIDER_PREFIX,
  DEFAULT_HARNESS_CAPABILITIES,
  jevApiKeyEnv,
  ROUTE_POLICY_JEV,
  ROUTE_POLICY_JUDGMENTS,
  type Config,
  type HarnessName,
  type ModelConfig,
  type RoutePolicy,
} from "./config.ts";
import {
  DOWNSHIFT_JUDGMENT_THRESHOLD,
  type Downshift,
  cryptoRandom,
  drawExperiments,
  repoContext,
  type ExperimentArms,
  type RepoContext,
} from "./experiments.ts";
import {
  DIFFICULTY_CRITERIA,
  isDifficulty,
  judgmentPick,
  type Judgments,
} from "./judgments.ts";
import {
  recentDownshiftOutcomes,
  recentModelOutcomes,
  type ModelOutcomes,
} from "./outcomes.ts";
import { loadPricing, outputTokenPrice } from "./pricing.ts";
import { listSessions } from "./sessions.ts";
import { doctor, type DoctorResult } from "./doctor.ts";
import { isMissingFile, record } from "./files.ts";
import { configDir, stateDir } from "./paths.ts";
import {
  readCachedQuota,
  ROUTE_QUOTA_MAX_AGE_MS,
  type QuotaReading,
  type QuotaSnapshot,
} from "./quota.ts";

const MAX_TASK_LENGTH = 8_000;
export const OPENROUTER_API_BASE_URL = "https://openrouter.ai/api";
export const OPENROUTER_ZDR_URL = `${OPENROUTER_API_BASE_URL}/v1/endpoints/zdr`;
export const OPENROUTER_SYSTEM_ONE_URL = `${OPENROUTER_API_BASE_URL}/v1/systemone`;
const OPENAI_DECISIONS_TIMEOUT_MS = 10_000;
const OPENAI_EXPLICIT_CACHE_MODE = "explicit";
const OPENAI_DECISIONS_URL = "https://api.openai.com/v1/decisions";
const OPENROUTER_ZDR_CACHE_FILE = "openrouter-zdr.json";
const OPENROUTER_ZDR_CACHE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const PREFERENCES_FILE_NAME = "preferences.md";
const PREFERENCES_SNAPSHOT_DIRECTORY = "preferences";
const PICK_INSTRUCTIONS =
  "Pick the model that should run this task according to the user's preferences";
const EFFORT_INSTRUCTIONS = "Pick the reasoning effort this task needs";
const DIFFICULTY_INSTRUCTIONS =
  "How hard is this task for a coding agent working unsupervised?";
const TASTE_INSTRUCTIONS =
  "Does the quality of this task depend on taste: UI or UX, copy, API design, or code-quality judgment?";
const BROWSER_INSTRUCTIONS = "Does this task need a browser or screenshots?";
const NETWORK_INSTRUCTIONS =
  "Does this task need network access, such as installing packages, calling APIs, fetching documentation, or pushing to a remote?";
const FULL_ACCESS_INSTRUCTIONS =
  "Does this task need to write outside the working directory or run privileged operations such as docker, system services, or global installs? Treat iOS Simulator, simctl, XCUITest, UI-test execution and WebKit/WKWebView tests as requiring full access: workspace-write blocks CoreSimulator service access even with extra writable roots, and WebKit content rule-list compilation even with SwiftPM --disable-sandbox.";
const STOPPING_POINT_INSTRUCTIONS =
  "Does this task state what finished looks like or where to stop?";
const STOPPING_POINT_THRESHOLD = 0.5;
export const SANDBOX_THRESHOLD = 0.5;
export const CODEX_WORKSPACE_WRITE_SANDBOX = "workspace-write";
export const CODEX_DANGER_FULL_ACCESS_SANDBOX = "danger-full-access";
export const CODEX_NETWORK_ACCESS_OVERRIDE =
  "sandbox_workspace_write.network_access=true";
const EFFORT_LEVELS = EFFORT_ORDER.filter((effort) => effort !== "ultra");

export function isStrongerEffort(effort: string, than: string): boolean {
  return EFFORT_ORDER.indexOf(effort) > EFFORT_ORDER.indexOf(than);
}
class EffortEscalationError extends Error {}

export const ROUTE_RECORD_VERSION = 2;
const REASON_SEPARATOR = " · ";
const REASON_TOP_PROBABILITIES = 2;
const PINNED_REASON = "pinned by caller";
const ZDR_UNAVAILABLE_REASON = "OpenRouter ZDR list unavailable";
const ZDR_UNAVAILABLE_NOTICE =
  "OpenRouter ZDR list unavailable; OpenRouter candidates dropped";
const PREVIOUS_RESULT_TAIL_LENGTH = 2_000;

export type RouteOptions = RoutingConstraints & {
  priorRoute?: RouteRecord;
  refusalFallback?: boolean;
  recoverDownshift?: boolean;
  seatSelection?: boolean;
  usedSeatVendors?: string[];
  cwd?: string;
  hint?: string;
  confidential?: boolean;
  dryRun?: boolean;
  confined?: boolean;
  claudeOnly?: boolean;
  harnessOnly?: HarnessName;
  confinedCodexAvailable?: boolean;
  confinedCodexFailure?: string;
  appendSystemPromptFile?: string;
  router?: RouterAssignment | null;
  previousAttempt?: PreviousAttempt;
  strongerThan?: { modelId: string; effort: string };
};
export type PreviousAttempt = {
  model: string;
  effort: string;
  status: string;
  error: string | null;
  resultTail: string;
  note: string | null;
};
export type RouteCandidate = {
  vendor: string;
  family: string;
  id: string;
  harness: HarnessName;
  model: string;
  efforts: string[];
  auth: "subscription" | "api-key" | null;
  capabilities: string;
};
export type RouteState = {
  preferences: string;
  task: string;
  hint: string | null;
  cwd: string;
  quota: QuotaSnapshot | null;
  candidates: RouteCandidate[];
  previousAttempt?: PreviousAttempt;
  // Present only when the matching experiment arm is on.
  repo?: RepoContext | null;
  recentOutcomes?: Record<string, ModelOutcomes>;
  recentDownshifts?: string[];
};
export type RouteDryRun = RouteState & {
  constraints: RoutingConstraints;
  excluded: Exclusion[];
  limitsRelaxed: boolean;
  experiments: ExperimentArms;
};
type JevAnswers = {
  model: {
    choice: string;
    confidence: number;
    probabilities: Record<string, number>;
  };
  effort: { choice: string; probabilities: Record<string, number> };
  needsBrowser: number;
  statesStoppingPoint: number;
  needsNetwork: number;
  needsFullAccess: number;
  servedModel: string | null;
  // null when the reply lacks usable judgment answers; the model pick does not depend on them.
  judgments: Judgments | null;
};
export type JevClient = {
  // The reply is validated by parseJevReply, so a client may return anything.
  systemOne(
    request: {
      state: RouteState;
      model: string;
      questions: ReturnType<typeof routeQuestions>;
    },
    router?: Config["jev"],
  ): Promise<unknown>;
};
export type RouteKind = "routed" | "pinned" | "fallback" | "refusal_fallback";
export type RouterAssignment = {
  arm: "incumbent" | "challenger";
  config: Config["jev"];
  incumbent: Config["jev"];
  challengerError: boolean;
};
export type RouteInputs = {
  challengerError?: boolean;
  jevProvider?: Config["jev"]["provider"];
  routerCostUsd?: number | null;
  defaultPick?: string | null;
  cheaperThanDefault?: boolean;
  hint: string | null;
  quota: QuotaSnapshot | null;
  preferencesSha256: string | null;
  jevModel: string | null;
  jevServedModel: string | null;
  routingLatencyMs: number | null;
  quotaLatencyMs: number | null;
  // How old the quota reading was; 0 when it was fetched for this decision.
  quotaAgeMs: number | null;
};
export type RouteRecord = {
  downshift?: Downshift;
  constraints?: RoutingConstraints;
  router?: RouterAssignment;
  version: typeof ROUTE_RECORD_VERSION;
  kind: RouteKind;
  pick: string;
  confidence: number | null;
  probabilities: Record<string, number>;
  effortProbabilities: Record<string, number>;
  reason: string;
  fellBack: boolean;
  candidates: string[];
  availableModels: string[];
  needsBrowser: number | null;
  statesStoppingPoint: number | null;
  needsNetwork: number | null;
  needsFullAccess: number | null;
  rawPick: string | null;
  weights: Record<string, number>;
  weightedScores: Record<string, number>;
  tiltChanged: boolean;
  lowConfidence: boolean;
  excluded: Exclusion[];
  limitsRelaxed: boolean;
  warnings: string[];
  inputs: RouteInputs;
  // Which policy made the pick, and what the others would have picked. Never run, only compared in stats.
  policy: RoutePolicy;
  // The judgment policy was configured but could not pick, so the weighted Jev pick ran instead.
  policyRelaxed: boolean;
  judgments: Judgments | null;
  shadow: RouteShadow | null;
  experiments: ExperimentArms;
};
export type RouteShadow = {
  rawJev: string | null;
  weighted: string | null;
  fixedDefault: string | null;
  judgments: string | null;
};
export type RouteDeps = {
  loadPricing?: typeof loadPricing;
  recentDownshifts?: () => Promise<string[]>;
  config: Config;
  client: JevClient;
  doctor: (config: Config) => Promise<DoctorResult>;
  getQuota: () => Promise<QuotaReading>;
  preferences: string | (() => Promise<string>);
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  random: () => number;
  repoContext: (cwd: string) => Promise<RepoContext | null>;
  savePreferences: (sha256: string, text: string) => Promise<void>;
  recentOutcomes: (
    modelIds: string[],
  ) => Promise<Record<string, ModelOutcomes>>;
};
export type CodexSandboxChoice = {
  sandbox: string;
  usesNetworkAccess: boolean;
};

export function shouldUseClaudeBrowser(
  harness: HarnessName,
  requested: boolean | undefined,
  needsBrowser: number | null,
): boolean {
  return (
    harness === "claude" &&
    (requested === true || (needsBrowser ?? 0) > SANDBOX_THRESHOLD)
  );
}

export function chooseCodexSandbox(options: {
  configuredSandbox: string;
  callerSandbox?: string;
  autoSandbox: boolean;
  allowFullAccess: boolean;
  codexLocalhostNeedsNetwork?: boolean;
  routingRan: boolean;
  needsNetwork: number | null;
  needsBrowser: number | null;
  needsFullAccess: number | null;
}): CodexSandboxChoice {
  if (options.callerSandbox)
    return {
      sandbox: options.callerSandbox,
      usesNetworkAccess:
        options.callerSandbox === CODEX_WORKSPACE_WRITE_SANDBOX &&
        options.codexLocalhostNeedsNetwork === true,
    };
  const canUseRouteScores = options.autoSandbox && options.routingRan;
  const needsFullAccess =
    canUseRouteScores &&
    options.allowFullAccess &&
    ((options.needsFullAccess ?? 0) > SANDBOX_THRESHOLD ||
      (options.needsBrowser ?? 0) > SANDBOX_THRESHOLD);
  if (needsFullAccess)
    return {
      sandbox: CODEX_DANGER_FULL_ACCESS_SANDBOX,
      usesNetworkAccess: false,
    };
  const needsNetwork =
    canUseRouteScores && (options.needsNetwork ?? 0) > SANDBOX_THRESHOLD;
  if (needsNetwork)
    return { sandbox: options.configuredSandbox, usesNetworkAccess: true };
  if (
    options.configuredSandbox === CODEX_WORKSPACE_WRITE_SANDBOX &&
    options.codexLocalhostNeedsNetwork
  )
    return { sandbox: options.configuredSandbox, usesNetworkAccess: true };
  return { sandbox: options.configuredSandbox, usesNetworkAccess: false };
}

function toRouteCandidate(config: Config, entry: ModelConfig): RouteCandidate {
  const { id, harness, model, efforts } = entry;
  return {
    vendor: normalizeModel(entry).vendor,
    family: normalizeModel(entry).family,
    id,
    harness,
    model,
    efforts,
    auth: config.harnesses[harness]?.auth ?? null,
    capabilities:
      config.harnesses[harness]?.capabilities ??
      DEFAULT_HARNESS_CAPABILITIES[harness],
  };
}

function expandCandidates(
  config: Config,
  candidateIds: Set<string>,
): RouteCandidate[] {
  return config.models
    .filter(({ id, efforts }) =>
      efforts.some((effort) => candidateIds.has(`${id}@${effort}`)),
    )
    .map((model) => toRouteCandidate(config, model));
}

function capabilitiesNote(capabilities: string): string {
  return capabilities ? `; capabilities: ${capabilities}` : "";
}

export function routeQuestions(candidates: RouteCandidate[]) {
  const modelCriteria = Object.fromEntries(
    candidates.map((candidate) => [
      candidate.id,
      `${candidate.harness} ${candidate.model}, ${candidate.auth ?? "default auth"}, supports ${candidate.efforts.join(", ")}${capabilitiesNote(candidate.capabilities)}`,
    ]),
  );
  const efforts = [
    ...new Set(candidates.flatMap((candidate) => candidate.efforts)),
  ];
  const effortCriteria = Object.fromEntries(
    efforts.map((effort) => [effort, `Reasoning effort: ${effort}`]),
  );
  return {
    model: choice(PICK_INSTRUCTIONS, modelCriteria),
    effort: choice(EFFORT_INSTRUCTIONS, effortCriteria),
    needsBrowser: noul(BROWSER_INSTRUCTIONS),
    statesStoppingPoint: noul(STOPPING_POINT_INSTRUCTIONS),
    needsNetwork: noul(NETWORK_INSTRUCTIONS),
    needsFullAccess: noul(FULL_ACCESS_INSTRUCTIONS),
    difficulty: choice(DIFFICULTY_INSTRUCTIONS, DIFFICULTY_CRITERIA),
    needsTaste: noul(TASTE_INSTRUCTIONS),
  };
}

function clampEffort(efforts: string[], selectedEffort: string): string {
  if (efforts.includes(selectedEffort)) return selectedEffort;
  const selectedIndex = EFFORT_LEVELS.indexOf(selectedEffort);
  if (selectedIndex >= 0) {
    const supported = efforts.filter((effort) => {
      const index = EFFORT_LEVELS.indexOf(effort);
      return index >= 0 && index <= selectedIndex;
    });
    if (supported.length)
      return supported.reduce((best, effort) =>
        EFFORT_LEVELS.indexOf(effort) > EFFORT_LEVELS.indexOf(best)
          ? effort
          : best,
      );
  }
  return efforts[Math.floor(efforts.length / 2)] ?? efforts[0];
}

type JevRequest = Parameters<JevClient["systemOne"]>[0];
type JevQuestion = JevRequest["questions"][keyof JevRequest["questions"]];

function openAIQuestion(name: string, question: JevQuestion) {
  if (question.type !== "choice")
    return { type: "predicate", name, instructions: question.instructions };
  return {
    type: "choice",
    name,
    instructions: question.instructions,
    choices: Object.entries(question.criteria).map(([value, description]) => ({
      value,
      description,
    })),
  };
}

function openAIRequestBody(request: JevRequest, zdr: boolean) {
  const body = {
    model: request.model,
    input: JSON.stringify(request.state),
    questions: Object.entries(request.questions).map(([name, question]) =>
      openAIQuestion(name, question),
    ),
  };
  if (!zdr) return body;
  return {
    ...body,
    prompt_cache_options: { mode: OPENAI_EXPLICIT_CACHE_MODE },
  };
}

function openAIChoice(
  value: unknown,
  name: string,
  question: JevRequest["questions"]["model"],
) {
  const answer = record(value);
  if (answer?.type !== "choice") throw invalidJevReply(name);
  if (!Array.isArray(answer.probabilities)) throw invalidJevReply(name);
  const probabilities = Object.fromEntries(
    answer.probabilities.map((entry: unknown) => {
      const probability = record(entry);
      if (typeof probability?.value !== "string") throw invalidJevReply(name);
      return [probability.value, jevProbability(probability.probability, name)];
    }),
  );
  if (typeof answer.choice !== "string") throw invalidJevReply(name);
  if (!(answer.choice in question.criteria)) throw invalidJevReply(name);
  const hasExpectedCount =
    answer.probabilities.length === Object.keys(question.criteria).length;
  const hasEveryChoice = Object.keys(question.criteria).every(
    (value) => probabilities[value] !== undefined,
  );
  if (!hasExpectedCount || !hasEveryChoice) throw invalidJevReply(name);
  return {
    choice: answer.choice,
    confidence: jevProbability(answer.confidence, name),
    probabilities,
  };
}

function openAIPredicate(value: unknown, name: string) {
  const answer = record(value);
  if (answer?.type !== "predicate") throw invalidJevReply(name);
  return { noul: jevProbability(answer.probability, name) };
}

function openAIJevReply(payload: unknown, questions: JevRequest["questions"]) {
  const reply = record(payload);
  if (!Array.isArray(reply?.answers)) throw invalidJevReply("answers");
  const reportedAnswers = reply.answers;
  const answers = Object.fromEntries(
    Object.entries(questions).map(([name, question]) => {
      const answer = reportedAnswers.find(
        (value: unknown) => record(value)?.name === name,
      );
      if (answer === undefined) throw invalidJevReply(name);
      if (question.type === "choice")
        return [name, openAIChoice(answer, name, question)];
      return [name, openAIPredicate(answer, name)];
    }),
  );
  return { model: reply.model, answers };
}

async function requestOpenAI({
  request,
  apiKey,
  zdr,
  fetch,
}: {
  request: JevRequest;
  apiKey: string;
  zdr: boolean;
  fetch: NonNullable<RouteDeps["fetch"]>;
}) {
  const response = await fetch(OPENAI_DECISIONS_URL, {
    method: "POST",
    signal: AbortSignal.timeout(OPENAI_DECISIONS_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(openAIRequestBody(request, zdr)),
  });
  if (!response.ok) throw new Error(`Jev request failed: ${response.status}`);
  return openAIJevReply(await response.json(), request.questions);
}

export function defaultRouteDeps(
  config: Config,
  fetch: (
    input: string,
    init?: RequestInit,
  ) => Promise<Response> = globalThis.fetch,
): RouteDeps {
  const lazyClient: JevClient = {
    systemOne: async (request, router = config.jev) => {
      const keyEnv = jevApiKeyEnv({ ...config, jev: router });
      const apiKey = process.env[keyEnv];
      if (!apiKey)
        throw new Error(
          `${keyEnv} is not set (needed by jev.provider=${router.provider}; checked the environment and the smart-router .env files)`,
        );
      if (router.provider === "openrouter" && router.zdr) {
        const response = await fetch(OPENROUTER_SYSTEM_ONE_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: request.model,
            state: request.state,
            questions: request.questions,
            provider: { zdr: true },
          }),
        });
        if (!response.ok)
          throw new Error(`Jev request failed: ${response.status}`);
        const payload = await response.json();
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("answers" in payload)
        )
          throw new Error("Invalid Jev response");
        return payload;
      }
      if (router.provider === "openai")
        return requestOpenAI({ request, apiKey, zdr: router.zdr, fetch });
      const client = new TypeSafeClient({
        apiKey,
        ...(router.provider === "openrouter"
          ? { baseURL: OPENROUTER_API_BASE_URL }
          : {}),
      });
      return client.systemOne(request);
    },
  };
  return {
    config,
    client: lazyClient,
    fetch,
    doctor,
    getQuota: () => readCachedQuota(config, ROUTE_QUOTA_MAX_AGE_MS),
    random: cryptoRandom,
    repoContext,
    savePreferences: savePreferencesSnapshot,
    loadPricing,
    recentDownshifts: async () =>
      recentDownshiftOutcomes(await listSessions(), Date.now()),
    recentOutcomes: async (modelIds) =>
      recentModelOutcomes(await listSessions(), modelIds, Date.now()),
    preferences: async () => {
      try {
        return await readFile(join(configDir(), PREFERENCES_FILE_NAME), "utf8");
      } catch (error) {
        if (isMissingFile(error)) return "";
        throw error;
      }
    },
  };
}

async function openRouterZdrModels(
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<Set<string> | null> {
  const cachePath = join(stateDir(), OPENROUTER_ZDR_CACHE_FILE);
  try {
    const cached = JSON.parse(await readFile(cachePath, "utf8")) as string[];
    if (
      Date.now() - (await stat(cachePath)).mtimeMs <
      OPENROUTER_ZDR_CACHE_INTERVAL_MS
    )
      return new Set(cached);
  } catch {}
  try {
    const response = await fetch(OPENROUTER_ZDR_URL);
    if (!response.ok)
      throw new Error(`OpenRouter ZDR check failed: ${response.status}`);
    const payload = (await response.json()) as {
      data?: { model_id?: string }[];
    };
    const models = (payload.data ?? []).flatMap(({ model_id }) =>
      model_id ? [model_id] : [],
    );
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(models));
    return new Set(models);
  } catch {
    return null;
  }
}

function preferencesSnapshotPath(sha256: string): string {
  return join(stateDir(), PREFERENCES_SNAPSHOT_DIRECTORY, `${sha256}.md`);
}

// Keeps the preferences text a route was decided with, once per distinct text, so a
// recorded decision can be replayed against the rules that were in force.
export async function savePreferencesSnapshot(
  sha256: string,
  text: string,
): Promise<void> {
  const path = preferencesSnapshotPath(sha256);
  const existing = await readPreferencesSnapshot(sha256);
  // A snapshot that does not hash to its name is damaged and is written again.
  if (existing !== null && sha256Of(existing) === sha256) return;
  await mkdir(dirname(path), { recursive: true });
  // Written under a temporary name and renamed, so a crash never leaves a truncated snapshot behind.
  const temporaryPath = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporaryPath, text);
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function readPreferencesSnapshot(
  sha256: string,
): Promise<string | null> {
  try {
    return await readFile(preferencesSnapshotPath(sha256), "utf8");
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

export function needsStoppingPoint(
  config: Config,
  result: {
    pick: string;
    fellBack: boolean;
    statesStoppingPoint: number | null;
  },
): boolean {
  const modelId = result.pick.split("@", 1)[0];
  return (
    !result.fellBack &&
    result.statesStoppingPoint !== null &&
    result.statesStoppingPoint < STOPPING_POINT_THRESHOLD &&
    (config.rules.stoppingPointRequiredFor?.includes(modelId) ?? false)
  );
}

function invalidJevReply(field: string): Error {
  return new Error(`Invalid Jev reply: ${field}`);
}

function jevProbability(value: unknown, field: string): number {
  // The comparison form also rejects NaN.
  if (typeof value !== "number" || !(value >= 0 && value <= 1))
    throw invalidJevReply(field);
  return value;
}

function jevChoice(
  value: unknown,
  field: string,
): { choice: string; probabilities: Record<string, number> } {
  const answer = record(value);
  if (typeof answer?.choice !== "string") throw invalidJevReply(field);
  const reported = record(answer.probabilities);
  if (!reported) throw invalidJevReply(`${field}.probabilities`);
  const probabilities: Record<string, number> = {};
  for (const [label, probability] of Object.entries(reported))
    probabilities[label] = jevProbability(
      probability,
      `${field}.probabilities.${label}`,
    );
  return { choice: answer.choice, probabilities };
}

export function parseJevReply(payload: unknown): JevAnswers {
  const reply = record(payload);
  const answers = record(reply?.answers);
  if (!answers) throw invalidJevReply("answers");
  const noul = (field: string) =>
    jevProbability(record(answers[field])?.noul, field);
  return {
    model: {
      ...jevChoice(answers.model, "model"),
      confidence: jevProbability(
        record(answers.model)?.confidence,
        "model.confidence",
      ),
    },
    effort: jevChoice(answers.effort, "effort"),
    needsBrowser: noul("needsBrowser"),
    statesStoppingPoint: noul("statesStoppingPoint"),
    needsNetwork: noul("needsNetwork"),
    needsFullAccess: noul("needsFullAccess"),
    servedModel: typeof reply?.model === "string" ? reply.model : null,
    judgments: jevJudgments(answers),
  };
}

function reportedRouterCost(
  reply: Record<string, unknown> | undefined,
): number | null {
  const cost = record(reply?.usage)?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : null;
}

function pickMixInputs(config: Config, pick: string) {
  const [modelId, effort] = pick.split("@");
  const defaultTier = config.models.find(
    ({ id }) => id === config.defaultModelId,
  )?.tier;
  const pickedTier = config.models.find(({ id }) => id === modelId)?.tier;
  return {
    defaultPick: config.defaultModelId
      ? `${config.defaultModelId}@${config.defaultEffort}`
      : null,
    cheaperThanDefault:
      (EFFORT_ORDER.includes(effort) &&
        isStrongerEffort(config.defaultEffort, effort)) ||
      (pickedTier !== undefined &&
        defaultTier !== undefined &&
        pickedTier < defaultTier),
  };
}

function jevJudgments(answers: Record<string, unknown>): Judgments | null {
  try {
    const difficulty = jevChoice(answers.difficulty, "difficulty");
    if (!isDifficulty(difficulty.choice)) return null;
    return {
      difficulty: difficulty.choice,
      difficultyProbabilities: difficulty.probabilities,
      needsTaste: jevProbability(
        record(answers.needsTaste)?.noul,
        "needsTaste",
      ),
    };
  } catch {
    return null;
  }
}

type QuotaRead = {
  quota: QuotaSnapshot | null;
  quotaError: string | null;
  quotaLatencyMs: number | null;
  quotaAgeMs: number | null;
};

async function readQuota(config: Config, deps: RouteDeps): Promise<QuotaRead> {
  if (!config.quota.enabled)
    return {
      quota: null,
      quotaError: "quota disabled",
      quotaLatencyMs: null,
      quotaAgeMs: null,
    };
  const startedAt = performance.now();
  const { quota, ageMs } = await deps.getQuota();
  const quotaLatencyMs = Math.round(performance.now() - startedAt);
  if ("error" in quota)
    return {
      quota: null,
      quotaError: String(quota.error),
      quotaLatencyMs,
      quotaAgeMs: null,
    };
  return {
    quota: resetAwareQuota(quota),
    quotaError: null,
    quotaLatencyMs,
    quotaAgeMs: ageMs,
  };
}

function isOpenRouterCandidate({ harness, model }: RouteCandidate): boolean {
  return harness === "pi" && model.startsWith(OPENROUTER_PROVIDER_PREFIX);
}

type ConfidentialContext = {
  confidential: boolean;
  zdrModels: Set<string> | null;
};

async function confidentialContext(
  config: Config,
  cwd: string,
  options: RouteOptions,
  candidates: RouteCandidate[],
  fetch: RouteDeps["fetch"],
): Promise<ConfidentialContext> {
  const confidential =
    Boolean(options.confidential) ||
    (config.rules.confidentialPathGlobs?.some((glob) =>
      new Bun.Glob(glob).match(cwd),
    ) ??
      false);
  const needsZdrList =
    confidential &&
    config.rules.confidentialRequireZdr &&
    candidates.some(isOpenRouterCandidate);
  return {
    confidential,
    zdrModels: needsZdrList
      ? await openRouterZdrModels(fetch ?? ((input) => globalThis.fetch(input)))
      : new Set<string>(),
  };
}

// Never relaxed, and applied to pins as well as routed picks.
function confidentialExclusionReason(
  candidate: RouteCandidate,
  context: ConfidentialContext,
  config: Config,
): string | null {
  if (!context.confidential) return null;
  const excludedByPattern = (
    config.rules.confidentialExcludedModels ?? []
  ).some((pattern) => new Bun.Glob(pattern).match(candidate.id));
  if (excludedByPattern) return "excluded for confidential work";
  if (!config.rules.confidentialRequireZdr || !isOpenRouterCandidate(candidate))
    return null;
  if (!context.zdrModels) return ZDR_UNAVAILABLE_REASON;
  const hasZdrEndpoint = context.zdrModels.has(
    candidate.model.slice(OPENROUTER_PROVIDER_PREFIX.length),
  );
  return hasZdrEndpoint ? null : "no zero-data-retention endpoint";
}

function scopeExclusionReason(
  candidate: RouteCandidate,
  options: RouteOptions,
): string | null {
  if (options.readOnly && candidate.harness === "pi")
    return "read-only roles require Claude or Codex";
  if (options.claudeOnly && candidate.harness !== "claude")
    return "the tool flags need a Claude model";
  if (options.harnessOnly && candidate.harness !== options.harnessOnly)
    return `outside harness scope ${options.harnessOnly}`;
  const confinedCapable =
    candidate.harness === "claude" ||
    (candidate.harness === "codex" && options.confinedCodexAvailable);
  if (options.confined && !confinedCapable)
    return "not available in confined mode";
  if (options.appendSystemPromptFile && candidate.harness === "pi")
    return "pi does not take an appended system prompt";
  return null;
}

// retry --up: a higher tier, or the same model limited to its higher efforts.
function strongerCandidates(
  candidates: RouteCandidate[],
  previous: NonNullable<RouteOptions["strongerThan"]>,
  config: Config,
): RouteCandidate[] {
  const tierOf = (modelId: string) =>
    config.models.find(({ id }) => id === modelId)?.tier;
  const previousTier = tierOf(previous.modelId);
  return candidates.flatMap((candidate) => {
    if (candidate.id === previous.modelId) {
      const effortRank = (effort: string) => EFFORT_ORDER.indexOf(effort);
      // Lowest first, so the smallest step up is the default when Jev asks for less.
      const higherEfforts = candidate.efforts
        .filter((effort) => isStrongerEffort(effort, previous.effort))
        .sort((left, right) => effortRank(left) - effortRank(right));
      return higherEfforts.length
        ? [{ ...candidate, efforts: higherEfforts }]
        : [];
    }
    const tier = tierOf(candidate.id);
    const isHigherTier =
      tier !== undefined && previousTier !== undefined && tier > previousTier;
    return isHigherTier ? [candidate] : [];
  });
}

export function previousAttemptFrom(
  attempt: {
    harness: HarnessName;
    model: string;
    effort: string;
    status: string;
    error?: string;
    lastResult?: string;
    result?: string;
  },
  note?: string,
): PreviousAttempt {
  return {
    model: `${attempt.harness}:${attempt.model}`,
    effort: attempt.effort,
    status: attempt.status,
    error: attempt.error ?? null,
    resultTail: (attempt.lastResult ?? attempt.result ?? "").slice(
      -PREVIOUS_RESULT_TAIL_LENGTH,
    ),
    note: note ?? null,
  };
}

function topProbabilities(probabilities: Record<string, number>): string {
  return Object.entries(probabilities)
    .sort(([, left], [, right]) => right - left)
    .slice(0, REASON_TOP_PROBABILITIES)
    .map(([id, probability]) => `${id} ${probability.toFixed(2)}`)
    .join(", ");
}

function joinReason(parts: (string | null | undefined | false)[]): string {
  return parts.filter(Boolean).join(REASON_SEPARATOR);
}

export type RouteSummary = Pick<
  RouteRecord,
  "kind" | "pick" | "reason" | "warnings" | "tiltChanged" | "lowConfidence"
>;

// The part of a route record that events and session lists carry; undefined for older records.
export function routeSummary(value: unknown): RouteSummary | undefined {
  if (!isRouteRecord(value)) return undefined;
  const { kind, pick, reason, warnings, tiltChanged, lowConfidence } = value;
  return { kind, pick, reason, warnings, tiltChanged, lowConfidence };
}

export function isRouteRecord(value: unknown): value is RouteRecord {
  return record(value)?.version === ROUTE_RECORD_VERSION;
}

function assignRouter(
  config: Config,
  options: RouteOptions,
  random: () => number,
): RouterAssignment {
  if (options.router) return structuredClone(options.router);
  const incumbent: RouterAssignment = {
    arm: "incumbent",
    config: config.jev,
    incumbent: config.jev,
    challengerError: false,
  };
  if (options.router === null) return structuredClone(incumbent);
  const challenger = config.challenger;
  if (!challenger || challenger.share === 0) return structuredClone(incumbent);
  const { share, ...routerConfig } = challenger;
  if (random() >= share) return structuredClone(incumbent);
  return structuredClone({
    ...incumbent,
    arm: "challenger",
    config: routerConfig,
  });
}

export async function route(
  prompt: string,
  options: RouteOptions,
  deps: RouteDeps,
): Promise<RouteDryRun | RouteRecord> {
  const config = normalizeConfig(deps.config);
  options = await resolveRole(options, config);
  const constraints = routingConstraints(options);
  const cwd = options.cwd ?? process.cwd();
  const [detection, quotaRead, preferenceSource] = await Promise.all([
    deps.doctor(config),
    readQuota(config, deps),
    Promise.resolve(deps.preferences),
  ]);
  const preferences =
    typeof preferenceSource === "function"
      ? await preferenceSource()
      : preferenceSource;
  const { quota } = quotaRead;
  const configuredCandidates = expandCandidates(
    config,
    new Set(detection.candidates),
  ).filter(
    ({ harness, id }) =>
      config.harnesses[harness]?.enabled && !config.ignoredModels.includes(id),
  );
  const confidentiality = await confidentialContext(
    config,
    cwd,
    options,
    configuredCandidates,
    deps.fetch,
  );
  const excluded: Exclusion[] = [];
  const constrained = constrainCandidates(
    configuredCandidates,
    options,
    config,
  );
  if (
    !constrained.length &&
    (options.excludeVendor?.length || options.distinctFrom?.length)
  )
    throw new NoCandidatesError(
      `No candidates survive constraints: ${constraintDescription(options)}`,
    );
  const effortExcluded: RouteCandidate[] = [];
  const scoped = constrained.filter((candidate) => {
    const tier = config.models.find(({ id }) => id === candidate.id)?.tier;
    if (
      options.minimumTier !== undefined &&
      (tier === undefined || tier < options.minimumTier)
    ) {
      excluded.push({
        id: candidate.id,
        reason: `minimum tier ${options.minimumTier}; model tier ${tier ?? "missing"}`,
        kind: "scope",
      });
      return false;
    }
    const scopeReason = scopeExclusionReason(candidate, options);
    const confidentialReason = confidentialExclusionReason(
      candidate,
      confidentiality,
      config,
    );
    if (!supportsRoleEffort(options, candidate.efforts)) {
      if (!scopeReason && !confidentialReason) effortExcluded.push(candidate);
      excluded.push({
        id: candidate.id,
        reason: effortConstraintReason(options),
        kind: "scope",
      });
      return false;
    }
    if (scopeReason)
      excluded.push({ id: candidate.id, reason: scopeReason, kind: "scope" });
    else if (confidentialReason)
      excluded.push({
        id: candidate.id,
        reason: confidentialReason,
        kind: "confidential",
      });
    return !scopeReason && !confidentialReason;
  });
  const previous = options.recoverDownshift ? undefined : options.strongerThan;
  const escalated = previous
    ? strongerCandidates(scoped, previous, config)
    : scoped;
  if (previous && escalated.length === 0)
    throw new Error(
      `no available candidate is stronger than ${previous.modelId}@${previous.effort}; give models a higher tier in config or drop --up`,
    );
  if (previous)
    excluded.push(
      ...scoped
        .filter(({ id }) => !escalated.some((kept) => kept.id === id))
        .map(({ id }) => ({
          id,
          reason: `not stronger than ${previous.modelId}@${previous.effort}`,
          kind: "escalation" as const,
        })),
    );
  const paceOverrideCandidates = new Set<string>();
  const quotaEligible =
    options.seatSelection && options.vendorSpread
      ? escalated.filter((candidate) => {
          const reason = quotaLimitReason(candidate, quota, config.rules);
          if (reason)
            excluded.push({ id: candidate.id, reason, kind: "quota" });
          return !reason;
        })
      : escalated;
  const unusedVendors = options.usedSeatVendors?.length
    ? quotaEligible.filter(
        ({ vendor }) => !options.usedSeatVendors?.includes(vendor),
      )
    : [];
  const spreading = Boolean(
    options.seatSelection && options.vendorSpread && unusedVendors.length,
  );
  const spreadEligible = spreading ? unusedVendors : quotaEligible;
  const seatEligible = options.seatSelection
    ? spreadEligible.filter((candidate) => {
        const imbalance = poolImbalance(candidate.harness, quota, [
          ...new Set(quotaEligible.map(({ harness }) => harness)),
        ]);
        if (!imbalance) return true;
        if (spreading) {
          paceOverrideCandidates.add(candidate.id);
          return true;
        }
        excluded.push({
          id: candidate.id,
          reason: `seat balance: ${candidate.harness} is over pace while ${imbalance.otherHarness} has reserve`,
          kind: "quota",
        });
        return false;
      })
    : spreadEligible;
  const spreadWarningsFor = (candidate: RouteCandidate) =>
    paceOverrideCandidates.has(candidate.id)
      ? [
          `Vendor spread selected unused vendor ${candidate.vendor} over pace balance`,
        ]
      : [];
  const limits = applyQuotaLimits(seatEligible, quota, config.rules);
  excluded.push(...limits.excluded);
  const candidates = limits.eligible;
  const { downshift: _downshift, ...requestExperiments } =
    config.rules.experiments ?? {};
  const experiments = drawExperiments(requestExperiments, deps.random);
  if (options.priorRoute?.experiments?.downshift)
    experiments.downshift = options.priorRoute.experiments.downshift;
  const state: RouteState = {
    preferences,
    task: prompt.slice(0, MAX_TASK_LENGTH),
    hint: options.hint ?? null,
    cwd,
    quota,
    candidates,
    ...(options.previousAttempt
      ? { previousAttempt: options.previousAttempt }
      : {}),
    ...(experiments.repoContext === "on"
      ? { repo: await deps.repoContext(cwd) }
      : {}),
    ...(experiments.outcomeFeedback === "on"
      ? {
          ...(deps.recentDownshifts
            ? { recentDownshifts: await deps.recentDownshifts() }
            : {}),
          recentOutcomes: await deps.recentOutcomes(
            candidates.map(({ id }) => id),
          ),
        }
      : {}),
  };
  if (candidates.length === 0 && options.harnessOnly)
    throw new NoCandidatesError(
      `No route candidates available for harness ${options.harnessOnly}${options.role || options.effort ? `; ${effortConstraintReason(options)}; minimum tier ${options.minimumTier ?? "none"}` : ""}`,
    );
  if (options.dryRun)
    return {
      ...state,
      constraints,
      excluded,
      limitsRelaxed: limits.limitsRelaxed,
      experiments,
    };
  if (candidates.length === 0 && options.minimumTier !== undefined)
    throw new NoCandidatesError(
      `No route candidates available; minimum tier ${options.minimumTier}; ${constraintDescription(options)}`,
    );
  if (candidates.length === 0)
    throw new NoCandidatesError(
      options.confined
        ? "confined mode needs Claude or verified Codex; none is available"
        : `No route candidates available; ${constraintDescription(options)}; ${effortConstraintReason(options)}`,
    );
  const providersWithoutQuota = quota
    ? Object.keys(quota).filter(
        (harness) => quota[harness as HarnessName] === null,
      )
    : [];
  const notices = [
    limits.excluded.length > 0 &&
      `quota limits excluded ${limits.excluded.length} of ${escalated.length} candidates: ${[...new Set(limits.excluded.map(({ reason }) => reason))].join("; ")}`,
    limits.limitsRelaxed &&
      `every candidate was over a quota cutoff; limits relaxed to the least-used pool (${candidates[0].harness})`,
    excluded.some(({ reason }) => reason === ZDR_UNAVAILABLE_REASON) &&
      ZDR_UNAVAILABLE_NOTICE,
    quotaRead.quotaError &&
      `${quotaRead.quotaError}; quota limits and pace tilt skipped`,
    providersWithoutQuota.length > 0 &&
      `no quota reading for ${providersWithoutQuota.join(", ")}; its limits and pace tilt skipped`,
    options.confinedCodexFailure,
  ];
  const router = assignRouter(config, options, deps.random);
  const base = {
    router,
    version: ROUTE_RECORD_VERSION,
    constraints,
    candidates: candidates.map(({ id }) => id),
    availableModels: detection.availableModels,
    excluded,
    limitsRelaxed: limits.limitsRelaxed,
    experiments,
  } as const;
  const policy = config.rules.policy ?? ROUTE_POLICY_JEV;
  const preferencesSha256 = sha256Of(preferences);
  await deps.savePreferences(preferencesSha256, preferences);
  let routingConfig = router.challengerError ? router.incumbent : router.config;
  const inputs: Omit<RouteInputs, "jevServedModel" | "routingLatencyMs"> = {
    hint: state.hint,
    quota,
    preferencesSha256,
    jevModel: routingConfig.model,
    jevProvider: routingConfig.provider,
    routerCostUsd: null,
    challengerError: false,
    quotaLatencyMs: quotaRead.quotaLatencyMs,
    quotaAgeMs: quotaRead.quotaAgeMs,
  };
  const recoveryPick = options.recoverDownshift
    ? options.priorRoute?.downshift?.from
    : null;
  const [recoveryId, recoveryEffort] = recoveryPick?.split("@") ?? [];
  const recoveryCandidate = candidates.find(({ id }) => id === recoveryId);
  if (
    recoveryPick &&
    (!recoveryCandidate ||
      !recoveryCandidate.efforts.includes(recoveryEffort) ||
      quotaLimitReason(recoveryCandidate, quota, config.rules))
  )
    throw new NoCandidatesError(
      `Downshift control ${recoveryPick} is unavailable under the current constraints and quota limits`,
    );
  if (recoveryPick && options.effort && options.effort !== recoveryEffort)
    throw new Error(
      `Downshift recovery requires the original effort ${recoveryEffort}`,
    );
  if (recoveryPick && options.priorRoute)
    return {
      ...options.priorRoute,
      ...base,
      pick: recoveryPick,
      downshift: skippedDownshift(options, recoveryPick, "retry"),
      reason: joinReason([
        `downshift recovery: ${recoveryPick}`,
        paceSummary(quota),
        ...resetWarnings(quota),
        ...notices,
      ]),
      inputs: {
        ...inputs,
        ...pickMixInputs(config, recoveryPick),
        jevModel: null,
        jevServedModel: null,
        routingLatencyMs: null,
      },
    };
  const jevStartedAt = performance.now();
  const routingLatency = () => Math.round(performance.now() - jevStartedAt);
  try {
    const askRouter = async () => {
      const payload = await deps.client.systemOne(
        {
          state,
          model: routingConfig.model,
          questions: routeQuestions(candidates),
        },
        routingConfig,
      );
      const cost = reportedRouterCost(record(payload));
      if (cost !== null)
        inputs.routerCostUsd = (inputs.routerCostUsd ?? 0) + cost;
      const answers = parseJevReply(payload);
      if (
        !candidates.some(({ id }) => (answers.model.probabilities[id] ?? 0) > 0)
      )
        throw new Error(
          `Jev picked ${answers.model.choice} and gave no probability to an eligible candidate`,
        );
      return answers;
    };
    let answers: JevAnswers;
    try {
      answers = await askRouter();
    } catch (error) {
      if (router.arm !== "challenger" || router.challengerError) throw error;
      router.challengerError = true;
      routingConfig = router.incumbent;
      inputs.jevModel = routingConfig.model;
      inputs.jevProvider = routingConfig.provider;
      inputs.challengerError = true;
      notices.push("challenger router failed; used incumbent");
      answers = await askRouter();
    }
    const routingLatencyMs = routingLatency();
    const weighted = weightedPick(
      candidates,
      answers.model.probabilities,
      quota,
      config.rules.paceTilt,
    );
    const weightedCandidate = candidates.find(({ id }) => id === weighted.pick);
    if (!weightedCandidate)
      throw new Error(
        `Jev picked ${answers.model.choice} and gave no probability to an eligible candidate`,
      );
    // Judged over the candidates before quota limits, so a full pool cannot erase the tier or taste requirement.
    const judgment = answers.judgments
      ? judgmentPick(seatEligible, answers.judgments, config, quota)
      : { pick: null, limitsRelaxed: false };
    const judgmentsCandidate = seatEligible.find(
      ({ id }) => id === judgment.pick,
    );
    const usesJudgments =
      policy === ROUTE_POLICY_JUDGMENTS && judgmentsCandidate !== undefined;
    const policyRelaxed = policy === ROUTE_POLICY_JUDGMENTS && !usesJudgments;
    const judgmentLimitsRelaxed = usesJudgments && judgment.limitsRelaxed;
    const picked =
      usesJudgments && judgmentsCandidate
        ? judgmentsCandidate
        : weightedCandidate;
    if (
      options.effort &&
      previous &&
      picked.id === previous.modelId &&
      !isStrongerEffort(options.effort, previous.effort)
    )
      throw new EffortEscalationError(
        `--effort ${options.effort} is not stronger than the previous attempt (${previous.modelId}@${previous.effort}); pass a higher effort or drop --effort`,
      );
    const pickWithEffort = (candidate: RouteCandidate) => {
      const escalatingSameModel =
        candidate.id === previous?.modelId &&
        !candidate.efforts.includes(answers.effort.choice);
      const effort = escalatingSameModel
        ? candidate.efforts[0]
        : clampEffort(candidate.efforts, answers.effort.choice);
      return `${candidate.id}@${roleEffort(options, candidate.efforts, effort)}`;
    };
    const shadowPick = (candidate: RouteCandidate | undefined) =>
      candidate ? pickWithEffort(candidate) : null;
    const tiltChanged = weightedCandidate.id !== weighted.untiltedPick;
    const policyWarnings = policyRelaxed
      ? [
          answers.judgments
            ? `no candidate meets the judgment policy's requirement (${answers.judgments.difficulty}, taste ${answers.judgments.needsTaste.toFixed(2)}) even without quota limits; used the weighted Jev pick`
            : "Jev gave no usable difficulty or taste judgment; used the weighted Jev pick",
        ]
      : [];
    const confidenceFloor = config.rules.confidenceFloor;
    const lowConfidence =
      confidenceFloor !== undefined &&
      answers.model.confidence < confidenceFloor;
    const result: RouteRecord = {
      ...base,
      kind: "routed",
      pick: pickWithEffort(picked),
      confidence: answers.model.confidence,
      probabilities: answers.model.probabilities,
      effortProbabilities: answers.effort.probabilities,
      reason: joinReason([
        usesJudgments &&
          `Judgments: ${answers.judgments?.difficulty}, taste ${answers.judgments?.needsTaste.toFixed(2)} picked ${picked.id}`,
        `Jev: ${topProbabilities(answers.model.probabilities)}`,
        paceSummary(quota),
        ...resetWarnings(quota),
        tiltChanged && `tilt changed pick from ${weighted.untiltedPick}`,
        lowConfidence &&
          `low confidence ${answers.model.confidence.toFixed(2)} (floor ${confidenceFloor.toFixed(2)})`,
        judgmentLimitsRelaxed &&
          "every model meeting the judgment requirement was over a quota cutoff; limits relaxed within those models",
        ...notices,
        `router ${router.arm}: ${routingConfig.provider}/${routingConfig.model}`,
      ]),
      fellBack: false,
      needsBrowser: answers.needsBrowser,
      statesStoppingPoint: answers.statesStoppingPoint,
      needsNetwork: answers.needsNetwork,
      needsFullAccess: answers.needsFullAccess,
      rawPick: answers.model.choice,
      weights: weighted.weights,
      weightedScores: weighted.weightedScores,
      tiltChanged,
      lowConfidence,
      limitsRelaxed: limits.limitsRelaxed || judgmentLimitsRelaxed,
      policyRelaxed,
      warnings: [
        ...policyWarnings,
        ...resetWarnings(quota),
        ...spreadWarningsFor(picked),
      ],
      inputs: {
        ...inputs,
        ...pickMixInputs(config, pickWithEffort(picked)),
        jevServedModel: answers.servedModel,
        routingLatencyMs,
      },
      policy: usesJudgments ? ROUTE_POLICY_JUDGMENTS : ROUTE_POLICY_JEV,
      judgments: answers.judgments,
      shadow: {
        rawJev: shadowPick(
          candidates.find(({ id }) => id === answers.model.choice),
        ),
        weighted: pickWithEffort(weightedCandidate),
        fixedDefault: candidates.some(({ id }) => id === config.defaultModelId)
          ? `${config.defaultModelId}@${config.defaultEffort}`
          : null,
        judgments: shadowPick(judgmentsCandidate),
      },
    };
    return await applyDownshift(
      result,
      options,
      candidates,
      effortExcluded,
      quota,
      deps,
    );
  } catch (error) {
    if (error instanceof EffortEscalationError) throw error;
    const fallback = fallbackCandidate(
      candidates,
      config.defaultModelId,
      quota,
    );
    const fallbackEffort = fallback.efforts.includes(config.defaultEffort)
      ? config.defaultEffort
      : fallback.efforts[0];
    const fallbackPick = `${fallback.id}@${roleEffort(options, fallback.efforts, fallbackEffort)}`;
    return {
      ...base,
      kind: "fallback",
      downshift: skippedDownshift(options, fallbackPick, "fallback"),
      pick: fallbackPick,
      confidence: null,
      probabilities: {},
      effortProbabilities: {},
      reason: joinReason([
        `fallback to ${fallback.id}: ${error instanceof Error ? error.message : String(error)}`,
        paceSummary(quota),
        ...resetWarnings(quota),
        ...notices,
      ]),
      fellBack: true,
      needsBrowser: null,
      statesStoppingPoint: null,
      needsNetwork: null,
      needsFullAccess: null,
      rawPick: null,
      weights: {},
      weightedScores: {},
      tiltChanged: false,
      lowConfidence: false,
      warnings: [...resetWarnings(quota), ...spreadWarningsFor(fallback)],
      inputs: {
        ...inputs,
        ...pickMixInputs(config, fallbackPick),
        jevServedModel: null,
        routingLatencyMs: routingLatency(),
      },
      policy: ROUTE_POLICY_JEV,
      policyRelaxed: false,
      judgments: null,
      shadow: null,
    };
  }
}

function skippedDownshift(
  options: RouteOptions,
  pick: string,
  reason: string,
): Downshift {
  return {
    from: options.priorRoute?.downshift?.from ?? pick,
    to: options.priorRoute?.downshift?.to ?? null,
    eligible: false,
    skippedReason: reason,
  };
}

async function applyDownshift(
  result: RouteRecord,
  options: RouteOptions,
  candidates: RouteCandidate[],
  effortExcluded: RouteCandidate[],
  quota: QuotaSnapshot | null,
  deps: RouteDeps,
): Promise<RouteRecord> {
  const config = deps.config;
  let skippedReason: string | undefined;
  if (options.refusalFallback) skippedReason = "refusal fallback";
  else if (options.previousAttempt || options.priorRoute)
    skippedReason = "retry";
  else if (options.seatSelection || options.seats !== undefined)
    skippedReason = "panel";
  else if (options.minimumTier !== undefined)
    skippedReason = "role minimum tier";
  else if (!result.judgments) skippedReason = "missing judgments";
  else if (result.judgments.needsTaste >= DOWNSHIFT_JUDGMENT_THRESHOLD)
    skippedReason = "needs taste";
  else if (
    result.needsBrowser === null ||
    result.needsBrowser >= DOWNSHIFT_JUDGMENT_THRESHOLD
  )
    skippedReason = "needs browser";
  if (skippedReason)
    return {
      ...result,
      downshift: skippedDownshift(options, result.pick, skippedReason),
    };
  const pricing = await (deps.loadPricing ?? loadPricing)();
  const [pickedId, effort] = result.pick.split("@");
  const picked =
    candidates.find(({ id }) => id === pickedId) ??
    config.models.find(({ id }) => id === pickedId);
  const price = picked ? outputTokenPrice(picked, pricing) : null;
  const isCheaper = (candidate: RouteCandidate) => {
    const targetPrice = outputTokenPrice(candidate, pricing);
    return (
      price !== null &&
      targetPrice !== null &&
      targetPrice < price &&
      !quotaLimitReason(candidate, quota, config.rules)
    );
  };
  const target = candidates
    .filter(isCheaper)
    .reduce<RouteCandidate | undefined>(
      (best, candidate) =>
        !best ||
        (result.probabilities[candidate.id] ?? 0) >
          (result.probabilities[best.id] ?? 0)
          ? candidate
          : best,
      undefined,
    );
  if (!target)
    return {
      ...result,
      downshift: skippedDownshift(
        options,
        result.pick,
        effortExcluded.some(isCheaper)
          ? "no cheaper candidate at the required effort"
          : "no cheaper candidate",
      ),
    };
  const allowedEfforts = target.efforts.filter((supported) =>
    supportsRoleEffort(options, [supported]),
  );
  const to = `${target.id}@${clampEffort(allowedEfforts, effort)}`;
  const arm =
    deps.random() < (config.rules.experiments?.downshift ?? 0) ? "on" : "off";
  return {
    ...result,
    pick: arm === "on" ? to : result.pick,
    inputs: {
      ...result.inputs,
      ...pickMixInputs(config, arm === "on" ? to : result.pick),
    },
    experiments: { ...result.experiments, downshift: arm },
    downshift: { eligible: true, from: result.pick, to },
    reason:
      arm === "on"
        ? joinReason([
            result.reason,
            `downshift experiment: ${to} instead of ${result.pick}`,
          ])
        : result.reason,
  };
}

// A concrete --model pin skips Jev, but still has to pass the confidential filters,
// and reads quota so the caller is told when the pin works against the balance.
export async function pinnedRoute(
  model: ModelConfig,
  effort: string,
  options: RouteOptions,
  deps: RouteDeps,
): Promise<RouteRecord> {
  const config = normalizeConfig(deps.config);
  options = await resolveRole(options, config);
  options = {
    ...options,
    minimumTier: undefined,
    sources: { ...options.sources, minimumTier: "flag" },
  };
  const candidate = toRouteCandidate(config, model);
  if (!constrainCandidates([candidate], options, config).length)
    throw new Error(
      `${model.id} pin violates constraints: ${constraintDescription(options)}`,
    );
  effort = roleEffort(options, candidate.efforts, effort);
  const confidentiality = await confidentialContext(
    config,
    options.cwd ?? process.cwd(),
    options,
    [candidate],
    deps.fetch,
  );
  const exclusion = confidentialExclusionReason(
    candidate,
    confidentiality,
    config,
  );
  if (exclusion)
    throw new Error(
      `${model.id} cannot be pinned for confidential work: ${exclusion}`,
    );
  const { quota, quotaLatencyMs, quotaAgeMs } = await readQuota(config, deps);
  const warnings = pinWarnings(candidate, quota, config);
  return {
    ...(options.router ? { router: options.router } : {}),
    version: ROUTE_RECORD_VERSION,
    constraints: routingConstraints(options),
    kind: "pinned",
    downshift: skippedDownshift(
      options,
      `${model.id}@${effort}`,
      "pinned by caller",
    ),
    pick: `${model.id}@${effort}`,
    confidence: null,
    probabilities: {},
    effortProbabilities: {},
    reason: joinReason([PINNED_REASON, ...warnings]),
    fellBack: false,
    candidates: [model.id],
    availableModels: [],
    needsBrowser: null,
    statesStoppingPoint: null,
    needsNetwork: null,
    needsFullAccess: null,
    rawPick: null,
    weights: {},
    weightedScores: {},
    tiltChanged: false,
    lowConfidence: false,
    excluded: [],
    limitsRelaxed: false,
    warnings,
    policy: ROUTE_POLICY_JEV,
    policyRelaxed: false,
    judgments: null,
    shadow: null,
    experiments: options.priorRoute?.experiments?.downshift
      ? { downshift: options.priorRoute.experiments.downshift }
      : {},
    inputs: {
      hint: options.hint ?? null,
      quota,
      preferencesSha256: null,
      jevModel: null,
      jevServedModel: null,
      routingLatencyMs: null,
      quotaLatencyMs,
      quotaAgeMs,
    },
  };
}

export function routingConstraints(options: RouteOptions): RoutingConstraints {
  const {
    role,
    excludeVendor,
    distinctFrom,
    distinctBy,
    effort,
    hint,
    seats,
    isolation,
    base,
    readOnly,
    vendorSpread,
    minimumTier,
    sources,
  } = options;
  const effectiveSources = { ...sources };
  const values = {
    role,
    excludeVendor: excludeVendor ? [...excludeVendor] : undefined,
    distinctFrom: distinctFrom ? [...distinctFrom] : undefined,
    distinctBy: distinctBy ?? DEFAULT_DISTINCT_BY,
    effort,
    hint,
    seats,
    isolation,
    base,
    readOnly,
    vendorSpread,
    minimumTier,
  };
  for (const key of Object.keys(values) as (keyof typeof values)[]) {
    if (values[key] !== undefined)
      effectiveSources[key] ??=
        key === "distinctBy" && distinctBy === undefined ? "default" : "flag";
  }
  if (role && effort === undefined) effectiveSources.effortFloor = "role";
  return {
    ...values,
    ...(role && effort === undefined
      ? { effortFloor: ROLE_DEFAULTS[role].effort }
      : {}),
    sources: effectiveSources,
  };
}

export async function routeSeats(
  prompt: string,
  options: RouteOptions,
  deps: RouteDeps,
): Promise<{
  picks: (RouteRecord | RouteDryRun)[];
  warnings: string[];
  requested: number;
  returned: number;
}> {
  options = await resolveRole(options, deps.config);
  const requested = options.seats ?? 1;
  if (!Number.isSafeInteger(requested) || requested < 1)
    throw new Error("--seats must be a positive integer");
  if (options.dryRun)
    throw new Error("--seats cannot be combined with --dry-run");
  const detection = await deps.doctor(deps.config);
  const quota: QuotaReading = deps.config.quota.enabled
    ? await deps.getQuota()
    : { quota: { error: "quota disabled" }, ageMs: 0 };
  const jointDeps = {
    ...deps,
    doctor: async () => detection,
    getQuota: async () => quota,
  };
  const picks: RouteRecord[] = [];
  const usedSeatVendors: string[] = [];
  const distinctFrom = [...(options.distinctFrom ?? [])];
  for (let seat = 0; seat < requested; seat++) {
    let result: RouteRecord | RouteDryRun;
    try {
      result = await route(
        prompt,
        {
          ...options,
          distinctFrom: [...distinctFrom],
          seatSelection: true,
          usedSeatVendors,
        },
        jointDeps,
      );
    } catch (error) {
      if (!(error instanceof NoCandidatesError) || !picks.length) throw error;
      break;
    }
    if (!("pick" in result))
      throw new Error("Cannot select seats from dry run");
    picks.push(result);
    const selectedModel = normalizeConfig(deps.config).models.find(
      ({ id }) => id === result.pick.split("@")[0],
    );
    if (selectedModel) usedSeatVendors.push(selectedModel.vendor);
    distinctFrom.push(result.pick.split("@")[0]);
  }
  const selectedIds = picks.map(({ pick }) => pick.split("@")[0]);
  for (const [index, pick] of picks.entries()) {
    pick.constraints = routingConstraints({
      ...options,
      distinctFrom: [
        ...(options.distinctFrom ?? []),
        ...selectedIds.filter((_, otherIndex) => otherIndex !== index),
      ],
    });
  }
  const vendorWarnings =
    options.vendorSpread && requested > 1 && new Set(usedSeatVendors).size < 2
      ? [
          "Vendor spread could not cover more than one vendor under the routing constraints and quota limits",
        ]
      : [];
  for (const pick of picks) pick.warnings.push(...vendorWarnings);
  return {
    picks,
    requested,
    returned: picks.length,
    warnings: [
      ...vendorWarnings,
      ...(picks.length < requested
        ? [
            `Seat shortfall: requested ${requested}, returned ${picks.length}; distinct-by=${options.distinctBy ?? DEFAULT_DISTINCT_BY} exhausted under ${constraintDescription(options)}`,
          ]
        : []),
    ],
  };
}
