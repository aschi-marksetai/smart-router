import { normalizeConfig, type Config, type HarnessName } from "./config.ts";

export const ROLE_DEFAULTS = {
  feature: {
    hint: "implement a feature",
    effort: "xhigh",
    isolation: "worktree",
  },
  refactoring: {
    hint: "refactor code clearly",
    effort: "xhigh",
    isolation: "worktree",
  },
  "bug-fix": {
    hint: "debug and fix the root cause",
    effort: "xhigh",
    isolation: "worktree",
  },
  "perf-issue": {
    hint: "investigate and fix performance",
    effort: "xhigh",
    isolation: "worktree",
  },
  hillclimb: {
    hint: "measure and improve iteratively",
    effort: "xhigh",
    isolation: "worktree",
  },
  "judgment-prose": { hint: "taste, judgment and prose", effort: "xhigh" },
  explorer: {
    hint: "read-only code exploration",
    effort: "low",
    readOnly: true,
  },
  "mcp-investigator": {
    hint: "investigate connected sources with MCP",
    effort: "high",
  },
  "verification-worker": {
    hint: "verify behavior with real runs",
    effort: "high",
    isolation: "worktree",
  },
  "swarm-worker": {
    hint: "bounded independent worker",
    effort: "high",
    isolation: "worktree",
  },
  "arena-runner": {
    hint: "produce an independent candidate",
    effort: "high",
    seats: 3,
    vendorSpread: true,
    minimumTier: 2,
    isolation: "worktree",
  },
  "cross-judge": {
    hint: "read-only independent cross-vendor judgment",
    effort: "high",
    minimumTier: 2,
    otherVendor: true,
    readOnly: true,
  },
  "interrogate-reviewer": {
    hint: "prove defects with adversarial runs",
    effort: "high",
    seats: 3,
    vendorSpread: true,
    minimumTier: 2,
    isolation: "worktree",
  },
  "second-opinion": {
    hint: "independent second opinion from another vendor",
    effort: "high",
    minimumTier: 2,
    otherVendor: true,
  },
} satisfies Record<string, RoleDefaults>;

type RoleDefaults = {
  hint: string;
  effort: string;
  seats?: number;
  vendorSpread?: boolean;
  minimumTier?: number;
  isolation?: "worktree";
  readOnly?: boolean;
  otherVendor?: boolean;
};
export type Role = keyof typeof ROLE_DEFAULTS;
export const DISTINCT_BY_VALUES = ["model", "family", "vendor"] as const;
export const DEFAULT_DISTINCT_BY = "family";
export type DistinctBy = (typeof DISTINCT_BY_VALUES)[number];
export const ROLE_EFFORT_CEILING = "xhigh";
const RESOLVED_ROLE = Symbol("resolved-role");
export type RoutingConstraints = {
  [RESOLVED_ROLE]?: true;
  role?: Role;
  excludeVendor?: string[];
  distinctFrom?: string[];
  distinctBy?: DistinctBy;
  effort?: string;
  effortFloor?: string;
  hint?: string;
  seats?: number;
  vendorSpread?: boolean;
  minimumTier?: number;
  isolation?: "worktree";
  base?: string;
  readOnly?: boolean;
  sources?: Partial<
    Record<keyof RoutingConstraints, "flag" | "role" | "default" | "inherited">
  >;
};

export async function callerVendor(
  config: Config,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const catalog = normalizeConfig(config).models;
  if (environment.SMART_ROUTER_HANDLE) {
    const { loadSession } = await import("./sessions.ts");
    try {
      const session = await loadSession(environment.SMART_ROUTER_HANDLE);
      return catalog.find(
        ({ harness, model }) =>
          harness === session.harness && model === session.model,
      )?.vendor;
    } catch {
      return undefined;
    }
  }
  if (environment.T3CODE_THREAD_ID) {
    const { listSessions } = await import("./sessions.ts");
    const matching = (await listSessions()).filter(
      ({ t3ThreadId }) => t3ThreadId === environment.T3CODE_THREAD_ID,
    );
    if (matching.length) {
      const vendors = new Set(
        matching.map(
          (session) =>
            catalog.find(
              ({ harness, model }) =>
                harness === session.harness && model === session.model,
            )?.vendor,
        ),
      );
      return vendors.size === 1 ? [...vendors][0] : undefined;
    }
  }
  const isClaude = Boolean(environment.CLAUDECODE);
  const isCodex = Boolean(environment.CODEX_THREAD_ID || environment.CODEX_CI);
  if (isClaude === isCodex) return undefined;
  const harness: HarnessName = isClaude ? "claude" : "codex";
  const vendors = new Set(
    catalog
      .filter((model) => model.harness === harness)
      .map(({ vendor }) => vendor),
  );
  if (vendors.size === 1) return [...vendors][0];
  return undefined;
}

export async function resolveRole<T extends RoutingConstraints>(
  options: T,
  config: Config,
): Promise<T & RoutingConstraints> {
  if (options[RESOLVED_ROLE]) return options;
  if (options.role && !Object.hasOwn(ROLE_DEFAULTS, options.role))
    throw new Error(
      `Unknown role ${options.role}; known roles: ${Object.keys(ROLE_DEFAULTS).join(", ")}`,
    );
  const defaults: RoleDefaults | undefined = options.role
    ? ROLE_DEFAULTS[options.role]
    : undefined;
  const sources: RoutingConstraints["sources"] = { ...options.sources };
  const resolved: T & RoutingConstraints = {
    ...options,
    sources,
    [RESOLVED_ROLE]: true,
  };
  const apply = <K extends keyof RoutingConstraints>(
    key: K,
    fallback: RoutingConstraints[K],
  ) => {
    if (options[key] !== undefined) {
      sources[key] ??= "flag";
      return;
    }
    if (fallback !== undefined) {
      Object.assign(resolved, { [key]: fallback });
      sources[key] = "role";
    }
  };
  apply("hint", defaults?.hint);
  apply("isolation", defaults?.isolation);
  apply("readOnly", defaults?.readOnly);
  apply("seats", defaults?.seats);
  apply("minimumTier", defaults?.minimumTier);
  apply("vendorSpread", defaults?.vendorSpread);
  const explicitDistinctBy =
    options.distinctBy !== undefined &&
    options.sources?.distinctBy !== "default" &&
    options.sources?.distinctBy !== "inherited";
  if (explicitDistinctBy && defaults?.vendorSpread) {
    resolved.vendorSpread = false;
    sources.vendorSpread = "flag";
  }
  if (defaults?.otherVendor && options.excludeVendor === undefined) {
    const vendor = await callerVendor(config);
    if (!vendor)
      throw new Error(
        `Cannot determine caller vendor for ${options.role}; pass --exclude-vendor <vendor>`,
      );
    apply("excludeVendor", [vendor]);
  }
  return resolved;
}

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];

export function supportsRoleEffort(
  options: RoutingConstraints,
  efforts: string[],
): boolean {
  if (options.effort !== undefined) return efforts.includes(options.effort);
  if (!options.role) return true;
  const floor = ROLE_DEFAULTS[options.role].effort;
  return efforts.some(
    (effort) =>
      EFFORT_ORDER.indexOf(effort) >= EFFORT_ORDER.indexOf(floor) &&
      EFFORT_ORDER.indexOf(effort) <= EFFORT_ORDER.indexOf(ROLE_EFFORT_CEILING),
  );
}

export function effortConstraintReason(options: RoutingConstraints): string {
  if (options.effort !== undefined) return `explicit effort ${options.effort}`;
  return `role ${options.role} effort floor ${options.role ? ROLE_DEFAULTS[options.role].effort : "none"}, ceiling ${ROLE_EFFORT_CEILING}`;
}

export function roleEffort(
  options: RoutingConstraints,
  efforts: string[],
  requested: string,
): string {
  if (options.effort !== undefined) {
    if (!efforts.includes(options.effort))
      throw new Error(
        `Unsupported --effort ${options.effort}; supported: ${efforts.join(", ")}`,
      );
    return options.effort;
  }
  if (!options.role) return requested;
  const allowed = efforts.filter((effort) =>
    supportsRoleEffort(options, [effort]),
  );
  if (!allowed.length)
    throw new Error(
      `Model cannot honor ${effortConstraintReason(options)}; pass --effort to override`,
    );
  const floor = ROLE_DEFAULTS[options.role].effort;
  const target = Math.min(
    Math.max(EFFORT_ORDER.indexOf(requested), EFFORT_ORDER.indexOf(floor)),
    EFFORT_ORDER.indexOf(ROLE_EFFORT_CEILING),
  );
  return allowed.reduce((best, effort) =>
    Math.abs(EFFORT_ORDER.indexOf(effort) - target) <
    Math.abs(EFFORT_ORDER.indexOf(best) - target)
      ? effort
      : best,
  );
}

export function roleSkillSection(): string {
  const rows = Object.entries(ROLE_DEFAULTS).map(([role, value]) => {
    const defaults: RoleDefaults = value;
    const execution =
      [
        defaults.isolation,
        defaults.readOnly && "read-only",
        defaults.otherVendor && "exclude caller vendor",
      ]
        .filter(Boolean)
        .join("; ") || "caller settings";
    return `| ${role} | ${defaults.hint} | ${defaults.effort} | ${defaults.seats ?? 1} | ${defaults.minimumTier ?? "none"} | ${defaults.vendorSpread ? "unused vendors first" : "none"} | ${execution} |`;
  });
  return [
    "| Role | Routing hint | Effort floor | Seats | Minimum tier | Vendor spread | Execution default |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `All roles have an effort ceiling of ${ROLE_EFFORT_CEILING}; explicit --effort overrides both floor and ceiling.`,
  ].join("\n");
}
