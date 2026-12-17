import { DOWNSHIFT_FEEDBACK_MINIMUM_SAMPLE } from "./experiments.ts";
import type { Session, SessionRating } from "./sessions.ts";

export const RERUN_WINDOW_MS = 24 * 60 * 60 * 1_000;

export type SessionOutcome = {
  status: Session["status"];
  failed: boolean;
  retried: boolean;
  followUpSends: number;
  rating: SessionRating["value"] | null;
  // The same prompt was started again within a day without `retry`: a sign the first run was not good enough.
  rerun: boolean;
};

// For each retried session, the handles that retried it, oldest first. retryOf on the retry is the
// only stored link, so a crash can never leave the two ends disagreeing. One pass, because session
// lists run to thousands.
export function retriesByOriginal(sessions: Session[]): Map<string, string[]> {
  const retries = new Map<string, string[]>();
  const oldestFirst = [...sessions].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  for (const { retryOf, handle } of oldestFirst)
    if (retryOf)
      retries.set(retryOf, [...(retries.get(retryOf) ?? []), handle]);
  return retries;
}

// Derived on read from the session records, so there is no second copy to keep in step.
export function sessionOutcome(
  session: Session,
  sessions: Session[],
): SessionOutcome {
  const createdAt = Date.parse(session.createdAt);
  const rerun =
    session.promptSha256 !== undefined &&
    sessions.some((other) => {
      const sincePrevious = Date.parse(other.createdAt) - createdAt;
      return (
        other.promptSha256 === session.promptSha256 &&
        // Any linked retry is counted as a retry of its original, never as a manual rerun.
        !other.retryOf &&
        sincePrevious > 0 &&
        sincePrevious <= RERUN_WINDOW_MS
      );
    });
  return {
    status: session.status,
    failed: session.status === "failed",
    retried: sessions.some(({ retryOf }) => retryOf === session.handle),
    followUpSends: (session.turns ?? []).filter(
      ({ kind }) => kind === "resumed",
    ).length,
    rating: session.rating?.value ?? null,
    rerun,
  };
}

export const RECENT_OUTCOMES_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000;

export type ModelOutcomes = {
  runs: number;
  failed: number;
  retried: number;
  escalatedFrom: number;
  ratedGood: number;
  ratedBad: number;
};

// What each candidate model did over the last two weeks, given to Jev when the outcomeFeedback arm is on.
export function recentModelOutcomes(
  sessions: Session[],
  modelIds: string[],
  now: number,
): Record<string, ModelOutcomes> {
  const recent = sessions.filter(
    ({ createdAt }) => now - Date.parse(createdAt) <= RECENT_OUTCOMES_WINDOW_MS,
  );
  const retries = retriesByOriginal(sessions);
  const escalatedFrom = new Set(
    sessions.flatMap(({ escalated, retryOf }) =>
      escalated && retryOf ? [retryOf] : [],
    ),
  );
  return Object.fromEntries(
    modelIds.map((modelId) => {
      const runs = recent.filter(
        ({ harness, model }) => `${harness}:${model}` === modelId,
      );
      const count = (matches: (session: Session) => boolean) =>
        runs.filter(matches).length;
      return [
        modelId,
        {
          runs: runs.length,
          failed: count(({ status }) => status === "failed"),
          retried: count(({ handle }) => retries.has(handle)),
          escalatedFrom: count(({ handle }) => escalatedFrom.has(handle)),
          ratedGood: count(({ rating }) => rating?.value === "good"),
          ratedBad: count(({ rating }) => rating?.value === "bad"),
        },
      ];
    }),
  );
}

const DOWNSHIFT_FEEDBACK_MAX_CHARACTERS = 2_000;

export function isSettledSession(session: Session): boolean {
  return (
    session.status === "done" ||
    session.status === "failed" ||
    session.status === "stopped"
  );
}

export function isDownshiftSample(session: Session): boolean {
  const route = session.route;
  return (
    !session.retryOf &&
    route?.kind === "routed" &&
    route.downshift?.eligible === true &&
    !!route.downshift.from &&
    !!route.downshift.to &&
    (route.experiments?.downshift === "on" ||
      route.experiments?.downshift === "off")
  );
}

export function pickModel(pick: string | null | undefined): string | undefined {
  return pick?.split("@", 1)[0];
}

export function downshiftPair(session: Session): string {
  const { from, to } = session.route!.downshift!;
  return `${pickModel(from)} → ${pickModel(to)}`;
}

export function downshiftTrial(
  root: Session,
  byHandle: Map<string, Session>,
  retries: Map<string, string[]>,
) {
  const chain = [root];
  let final = root;
  for (const attempt of chain) {
    if (attempt.createdAt >= final.createdAt) final = attempt;
    for (const handle of retries.get(attempt.handle) ?? [])
      chain.push(byHandle.get(handle)!);
  }
  return { chain, final, retryUp: chain.some(({ escalated }) => escalated) };
}

export function recentDownshiftOutcomes(
  sessions: Session[],
  now: number,
): string[] {
  const recorded = sessions.filter(
    ({ createdAt }) => Date.parse(createdAt) <= now,
  );
  const byHandle = new Map(
    recorded.map((session) => [session.handle, session]),
  );
  const retries = retriesByOriginal(recorded);
  const pairs = new Map<string, ReturnType<typeof downshiftTrial>[]>();
  for (const session of recorded) {
    const age = now - Date.parse(session.createdAt);
    if (
      !(age >= 0 && age <= RECENT_OUTCOMES_WINDOW_MS) ||
      !isDownshiftSample(session) ||
      session.route?.experiments.downshift !== "on"
    )
      continue;
    const trial = downshiftTrial(session, byHandle, retries);
    if (!isSettledSession(trial.final)) continue;
    const pair = downshiftPair(session);
    pairs.set(pair, [...(pairs.get(pair) ?? []), trial]);
  }
  const summaries: string[] = [];
  let characters = 0;
  for (const [pair, runs] of [...pairs].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (runs.length < DOWNSHIFT_FEEDBACK_MINIMUM_SAMPLE) continue;
    const good = runs.filter(
      ({ final }) => final.rating?.value === "good",
    ).length;
    const bad = runs.filter(
      ({ final }) => final.rating?.value === "bad",
    ).length;
    const failed = runs.filter(({ final }) => final.status === "failed").length;
    const retryUp = runs.filter((trial) => trial.retryUp).length;
    const summary = `${pair}: ${good} of ${runs.length} downshifted runs rated good, ${bad} rated bad, ${failed} failed, ${retryUp} needed retry --up`;
    if (characters + summary.length > DOWNSHIFT_FEEDBACK_MAX_CHARACTERS)
      continue;
    summaries.push(summary);
    characters += summary.length;
  }
  return summaries;
}
