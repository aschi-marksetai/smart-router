import { normalizeConfig, HARNESS_VENDORS, type Config } from "./config.ts";
import {
  DEFAULT_DISTINCT_BY,
  DISTINCT_BY_VALUES,
  type RoutingConstraints,
} from "./roles.ts";

type Candidate = { id: string; vendor: string; family: string };

export function constrainCandidates<T extends Candidate>(
  candidates: T[],
  options: RoutingConstraints,
  config: Config,
): T[] {
  const catalog = normalizeConfig(config).models;
  const vendors = [
    ...new Set([
      ...catalog.map(({ vendor }) => vendor),
      ...Object.values(HARNESS_VENDORS).filter(
        (vendor): vendor is string => vendor !== undefined,
      ),
    ]),
  ];
  for (const vendor of options.excludeVendor ?? []) {
    if (!vendors.includes(vendor))
      throw new Error(
        `Unknown vendor ${vendor}; known vendors: ${vendors.join(", ")}`,
      );
  }
  const distinctBy = options.distinctBy ?? DEFAULT_DISTINCT_BY;
  if (!DISTINCT_BY_VALUES.includes(distinctBy))
    throw new Error(`--distinct-by must be ${DISTINCT_BY_VALUES.join(", ")}`);
  const key = (candidate: Candidate) =>
    distinctBy === "model" ? candidate.id : candidate[distinctBy];
  const previous = (options.distinctFrom ?? []).map((id) => {
    const candidate = catalog.find((candidate) => candidate.id === id);
    if (!candidate)
      throw new Error(
        `Unknown --distinct-from model ${id}; use a catalog harness:model`,
      );
    return key(candidate);
  });
  return candidates.filter(
    (candidate) =>
      !options.excludeVendor?.includes(candidate.vendor) &&
      !previous.includes(key(candidate)),
  );
}

export function constraintDescription(options: RoutingConstraints): string {
  return `minimum-tier=${options.minimumTier ?? "none"}, exclude-vendor=${options.excludeVendor?.join(",") ?? "none"}, distinct-from=${options.distinctFrom?.join(",") ?? "none"}, distinct-by=${options.distinctBy ?? DEFAULT_DISTINCT_BY}, role=${options.role ?? "none"}`;
}

export function inheritConstraints(
  saved: RoutingConstraints | undefined,
  options: RoutingConstraints,
): RoutingConstraints {
  if (!saved) return options;
  if (
    options.distinctBy &&
    saved.distinctBy &&
    options.distinctBy !== saved.distinctBy
  )
    throw new Error(
      "Retry cannot change --distinct-by; start a new route instead",
    );
  const excludeVendor = [
    ...new Set([
      ...(saved.excludeVendor ?? []),
      ...(options.excludeVendor ?? []),
    ]),
  ];
  const distinctFrom = [
    ...new Set([
      ...(saved.distinctFrom ?? []),
      ...(options.distinctFrom ?? []),
    ]),
  ];
  const { effort: _effort, seats: _seats, ...inherited } = saved;
  const sources = { ...saved.sources };
  delete sources.effort;
  delete sources.seats;
  if (options.distinctBy !== undefined) sources.distinctBy = "flag";
  for (const key of Object.keys(inherited) as (keyof RoutingConstraints)[]) {
    if (key !== "sources") sources[key] = "inherited";
  }
  return {
    ...inherited,
    ...options,
    role: saved.role ?? options.role,
    readOnly: saved.readOnly || options.readOnly,
    isolation: saved.isolation ?? options.isolation,
    base: saved.base ?? options.base,
    ...(excludeVendor.length ? { excludeVendor } : {}),
    ...(distinctFrom.length ? { distinctFrom } : {}),
    sources: { ...sources, ...options.sources },
  };
}

export class NoCandidatesError extends Error {}
