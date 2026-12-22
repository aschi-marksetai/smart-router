import { ingestT3Usage } from "./t3-usage.ts";
import { resetPendingWake } from "./wakes.ts";
import { createHash, randomUUID } from "node:crypto";
import { sendT3Steer } from "./t3-mcp.ts";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { record } from "./harness/types.ts";
import { STUCK_SILENCE_SECONDS } from "./activity.ts";
import {
  loadSession,
  updateSession,
  saveT3Session,
  expireT3Launch,
  type Session,
  type T3SteerMode,
} from "./sessions.ts";

export const T3_CLI_ENVIRONMENT_VARIABLE = "SMART_ROUTER_T3_CLI";
export const DEFAULT_T3_CLI = join(homedir(), ".t3", "bin", "t3");
export const T3_ATTACH_TIMEOUT_MS = 15 * 60 * 1_000;
const T3_CLI_TIMEOUT_MS = 30_000;
export const T3_SHOW_TIMEOUT_MS = 5_000;
export const T3_REFRESH_CONCURRENCY = 4;
export const T3_NO_LOG =
  "T3 sessions have no smart-router log; open the thread in T3";
const T3_NEEDS_INPUT = "waiting for an answer in T3";
class T3CliError extends Error {
  constructor(
    message: string,
    readonly kind: "not-sent" | "gone" | "other",
  ) {
    super(message);
  }
}
const T3_CLI_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
type ThreadView = {
  status: string;
  updatedAt: string;
  activeRunId?: string;
  latestRunId?: string;
  runCount?: number;
  pendingRequestCount?: number;
  model?: string;
  messages: { role: string; text: string; runId?: string }[];
};

function text(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Invalid T3 string field");
  return value;
}
export async function t3Command(
  args: string[],
  message?: string,
): Promise<string> {
  const binary = process.env[T3_CLI_ENVIRONMENT_VARIABLE] ?? DEFAULT_T3_CLI;
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        encoding: "utf8",
        timeout: args[1] === "show" ? T3_SHOW_TIMEOUT_MS : T3_CLI_TIMEOUT_MS,
        maxBuffer: T3_CLI_MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (error.code === "ENOENT")
          return reject(
            new T3CliError(
              `T3 CLI not found at ${binary}; set ${T3_CLI_ENVIRONMENT_VARIABLE}`,
              "not-sent",
            ),
          );
        const detail = stderr.trim() || error.message;
        let kind: "not-sent" | "gone" | "other" = "other";
        if (
          /Thread .+ (?:is no longer available|was not found)|The thread was not found|thread_not_found/i.test(
            detail,
          )
        )
          kind = "gone";
        else if (
          /No running T3 Code server/i.test(detail) ||
          (/Could not reach the T3 Code server/i.test(detail) &&
            /ECONNREFUSED|connection refused/i.test(detail))
        )
          kind = "not-sent";
        reject(new T3CliError(`T3 CLI failed: ${detail}`, kind));
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(message);
  });
}
async function showThread(id: string, messages: number): Promise<ThreadView> {
  const value = record(
    JSON.parse(
      await t3Command([
        "thread",
        "show",
        id,
        "--json",
        "--messages",
        String(messages),
      ]),
    ),
  );
  const thread = record(value?.thread);
  const status = text(thread?.status),
    updatedAt = text(thread?.updatedAt);
  if (!status || !updatedAt || !Number.isFinite(Date.parse(updatedAt)))
    throw new Error("Invalid T3 thread state");
  const entries = value?.messages ?? [];
  if (!Array.isArray(entries)) throw new Error("Invalid T3 messages");
  const pendingRequestCount = thread?.pendingRequestCount ?? 0;
  if (
    typeof pendingRequestCount !== "number" ||
    !Number.isInteger(pendingRequestCount) ||
    pendingRequestCount < 0
  )
    throw new Error("Invalid T3 pending request count");
  const runCount = thread?.runCount;
  return {
    status,
    updatedAt,
    activeRunId: text(thread?.activeRunId),
    latestRunId: text(thread?.latestRunId),
    runCount:
      typeof runCount === "number" && Number.isInteger(runCount)
        ? runCount
        : undefined,
    pendingRequestCount,
    model: text(thread?.model),
    messages: entries.map((entry) => {
      const message = record(entry);
      const role = text(message?.role),
        content = text(message?.text);
      if (!role || content === undefined) throw new Error("Invalid T3 message");
      return { role, text: content, runId: text(message?.runId) };
    }),
  };
}
export function t3State(thread: ThreadView): {
  status: Session["status"];
  warning?: string;
  needsInput?: boolean;
} {
  if ((thread.pendingRequestCount ?? 0) > 0)
    return { status: "running", warning: T3_NEEDS_INPUT, needsInput: true };
  let status: Session["status"];
  switch (thread.status) {
    case "idle":
    case "completed":
      status = "done";
      break;
    case "failed":
      status = "failed";
      break;
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      status = "stopped";
      break;
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      status = "running";
      break;
    default:
      return {
        status: "running",
        warning: `Unknown T3 status: ${thread.status}`,
      };
  }
  if (thread.activeRunId) status = "running";
  return { status, needsInput: false };
}

export async function attachT3Session(
  handle: string,
  threadId: string,
): Promise<Session> {
  if (!threadId || threadId.startsWith("-") || /[\s\p{Cc}]/u.test(threadId))
    throw new Error("invalid T3 thread id");
  const session = await loadSession(handle).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new Error(`unknown or expired handle ${handle}`);
    throw error;
  });
  if (session.runner !== "t3" || session.t3ThreadId)
    throw new Error("session is not an unattached T3 launch");
  const view = await showThread(threadId, 0);
  const attached = {
    ...session,
    t3ThreadId: threadId,
    t3UpdatedAt: view.updatedAt,
    t3LatestRunId: view.latestRunId,
    t3TurnStartRunId: view.activeRunId ?? view.latestRunId ?? null,
    ...t3State(view),
  };
  // delegate_task takes the model from the caller, so the thread may not run the planned pick.
  if (view.model && view.model !== session.model && attached.route)
    attached.route = {
      ...attached.route,
      warnings: [
        // A route record saved before warnings existed has none.
        ...(attached.route.warnings ?? []),
        `T3 thread runs ${view.model}, not the planned ${session.model}`,
      ],
    };
  await ingestT3Usage(attached);
  if (!(await saveT3Session(attached, session)))
    throw new Error("session changed while attaching; retry");
  return attached;
}
// A thread runs one turn at a time, so once it has had more runs than before our send, our run has
// happened, even if a later run (e.g. a message sent from T3 itself) has replaced it as the latest.
function expectedRunPending(next: Session, view: ThreadView): boolean {
  if (next.t3ExpectedRunId === view.latestRunId) return false;
  // shortcut: without a runCount on both sides, wait for the exact run id; a later run then keeps it pending.
  if (next.t3BaselineRunCount === undefined || view.runCount === undefined)
    return true;
  return view.runCount <= next.t3BaselineRunCount;
}

function applyView(next: Session, view: ThreadView): void {
  if (next.t3ExpectedRunId && expectedRunPending(next, view)) {
    next.status = "running";
    next.needsInput = false;
    next.warning = undefined;
    next.stuck = null;
    return;
  }
  if (next.t3ExpectedRunId) next.t3TurnStartRunId ??= next.t3ExpectedRunId;
  next.t3ExpectedRunId = undefined;
  next.t3BaselineRunCount = undefined;
  const state = t3State(view);
  Object.assign(next, state);
  next.needsInput = state.needsInput ?? false;
  next.warning = state.warning;
  next.t3LatestRunId = view.latestRunId;
  next.t3UpdatedAt = view.updatedAt;
  const silentSeconds = Math.max(
    0,
    (Date.now() - Date.parse(view.updatedAt)) / 1000,
  );
  next.activity = {
    runtimeSeconds: Math.max(
      0,
      (Date.now() - Date.parse(next.createdAt)) / 1000,
    ),
    silentSeconds,
    cpuSeconds: null,
  };
  next.stuck = null;
  if (next.needsInput)
    next.stuck = { reason: T3_NEEDS_INPUT, since: view.updatedAt };
  else if (
    next.status === "running" &&
    silentSeconds >= STUCK_SILENCE_SECONDS
  ) {
    next.stuck = {
      reason: "T3 updatedAt silent; CPU unavailable",
      since: new Date(
        Date.parse(view.updatedAt) + STUCK_SILENCE_SECONDS * 1000,
      ).toISOString(),
    };
  }
  next.error = next.status === "failed" ? "T3 thread failed" : undefined;
}
function noteError(next: Session, error: unknown): void {
  next.warning = String(error);
  next.needsInput = false;
  if (next.stuck?.reason === T3_NEEDS_INPUT) next.stuck = null;
  if (error instanceof T3CliError && error.kind === "gone") {
    next.status = "failed";
    next.needsInput = false;
    next.stuck = null;
    next.error = error.message;
  }
}
async function persistView(next: Session, session: Session): Promise<void> {
  if (
    JSON.stringify({ ...next, activity: session.activity }) !==
    JSON.stringify(session)
  )
    await saveT3Session(next, session);
  Object.assign(session, next);
}
export async function refreshT3Session(session: Session): Promise<boolean> {
  if (!session.t3ThreadId) {
    if (
      session.status === "launched" &&
      Date.now() - Date.parse(session.createdAt) >= T3_ATTACH_TIMEOUT_MS
    )
      return !(await expireT3Launch(session));
    return true;
  }
  const next = structuredClone(session);
  try {
    applyView(next, await showThread(session.t3ThreadId, 0));
  } catch (error) {
    noteError(next, error);
  }
  await ingestT3Usage(next);
  await persistView(next, session);
  return true;
}
export async function refreshT3Sessions(
  sessions: Session[],
  requested: ReadonlySet<string> = new Set(),
): Promise<Session[]> {
  let cursor = 0;
  const retained = sessions.map(() => true);
  await Promise.all(
    Array.from(
      { length: Math.min(T3_REFRESH_CONCURRENCY, sessions.length) },
      async () => {
        while (cursor < sessions.length) {
          const index = cursor++,
            session = sessions[index];
          if (
            session.runner === "t3" &&
            (session.status === "running" ||
              session.status === "launched" ||
              requested.has(session.handle))
          )
            retained[index] = await refreshT3Session(session);
        }
      },
    ),
  );
  return sessions.filter((_, index) => retained[index]);
}
function runOrdinal(prefix: string, runId?: string): number {
  if (!runId?.startsWith(prefix)) return NaN;
  const suffix = runId.slice(prefix.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : NaN;
}

function turnRunOrdinals(session: Session) {
  const prefix = `run:thread:${encodeURIComponent(session.t3ThreadId!)}:ordinal:`;
  const start =
    session.t3TurnStartRunId === null
      ? 1
      : runOrdinal(prefix, session.t3TurnStartRunId);
  return { prefix, start };
}

function resultFromEarlierTurn(session: Session): boolean {
  if (session.t3TurnStartRunId === undefined) return false;
  if (session.t3ResultKey === session.t3TurnStartRunId) return false;
  const { prefix, start } = turnRunOrdinals(session);
  return !(runOrdinal(prefix, session.t3ResultKey) >= start);
}

export async function t3Result(session: Session): Promise<Session> {
  if (
    session.runner !== "t3" ||
    !session.t3ThreadId ||
    session.status === "running" ||
    session.status === "launched"
  )
    return session;
  const next = structuredClone(session);
  try {
    for (let messageLimit = 1; ; messageLimit *= 2) {
      const view = await showThread(session.t3ThreadId, messageLimit);
      applyView(next, view);
      if (next.status === "running") break;
      const { prefix: runPrefix, start: startOrdinal } = turnRunOrdinals(next);
      const latestOrdinal = runOrdinal(runPrefix, view.latestRunId);
      const canUseEarlierRuns =
        next.status === "done" && latestOrdinal >= startOrdinal;
      const reply = view.messages.findLast(({ role, text, runId }) => {
        if (role !== "assistant" || !text.trim() || !runId) return false;
        if (runId === view.latestRunId) return true;
        const ordinal = runOrdinal(runPrefix, runId);
        return (
          canUseEarlierRuns &&
          ordinal >= startOrdinal &&
          ordinal < latestOrdinal
        );
      });
      const reachedEarlierTurn = view.messages.some(
        ({ runId }) => runOrdinal(runPrefix, runId) < startOrdinal,
      );
      if (
        !reply &&
        canUseEarlierRuns &&
        !reachedEarlierTurn &&
        view.messages.length === messageLimit
      )
        continue;
      next.result = reply?.text ?? "";
      next.lastResult = next.result;
      next.t3ResultKey = view.latestRunId;
      break;
    }
  } catch (error) {
    if (resultFromEarlierTurn(next)) {
      next.result = "";
      next.lastResult = "";
      next.t3ResultKey = undefined;
    }
    noteError(next, error);
  }
  await ingestT3Usage(next);
  await persistView(next, session);
  return session;
}
function expectedRun(runId: string, baselineRunCount?: number) {
  return {
    status: "running" as const,
    t3LatestRunId: runId,
    t3ExpectedRunId: runId,
    t3BaselineRunCount: baselineRunCount,
    t3TurnStartRunId: runId,
    stuck: null,
  };
}

export function t3SteerDigest(
  threadId: string,
  mode: T3SteerMode,
  message: string,
) {
  return createHash("sha256")
    .update(JSON.stringify([threadId, mode, message]))
    .digest("hex");
}

export async function steerT3Session(
  session: Session,
  message: string,
  interrupt: boolean,
) {
  const { handle, t3ThreadId: threadId } = session;
  if (!threadId) throw new Error("Attach a T3 launch before steering.");
  const view = await showThread(threadId, 0).catch(() => {
    throw new Error(
      "Cannot read the T3 thread. Start T3 Code and check smart-router status " +
        handle,
    );
  });
  if (view.status !== "running" || view.pendingRequestCount)
    throw new Error(
      "Steering requires a running T3 turn. Check smart-router status " +
        handle,
    );
  const mode = interrupt ? "restart" : "steer";
  const digest = t3SteerDigest(threadId, mode, message);
  const current = await updateSession(handle, (stored) => {
    if (
      stored.runner !== "t3" ||
      stored.t3ThreadId !== threadId ||
      stored.handle !== handle
    )
      throw new Error(
        "T3 attachment changed. Check smart-router status " + handle,
      );
    const pending = (stored.t3PendingSteers ??= {});
    if (stored.t3PendingSteer?.digest === digest) {
      pending[digest] ??= {
        clientRequestId: stored.t3PendingSteer.clientRequestId,
        mode,
      };
      delete stored.t3PendingSteer;
    }
    pending[digest] ??= { clientRequestId: randomUUID(), mode };
  });
  const { clientRequestId } = current.t3PendingSteers![digest];
  const { runId, delivery } = await sendT3Steer(
    handle,
    message,
    mode,
    clientRequestId,
  );
  const confirmed = delivery === (interrupt ? "restarted" : "steered");
  await updateSession(handle, (stored) => {
    const pending = stored.t3PendingSteers;
    if (pending?.[digest]?.clientRequestId !== clientRequestId) return;
    if (confirmed) {
      delete pending[digest];
      if (!Object.keys(pending).length) delete stored.t3PendingSteers;
    }
    if (runId !== (view.activeRunId ?? view.latestRunId))
      Object.assign(stored, expectedRun(runId, view.runCount));
  });
  if (!confirmed)
    throw new Error(
      `T3 ${delivery === "queued" ? "queued the message" : "did not confirm the requested delivery"}. Check the thread before resending.`,
    );
  return { runId, delivery };
}

export async function sendT3Session(
  session: Session,
  message: string,
  wakeId?: string,
): Promise<void> {
  if (!session.t3ThreadId)
    throw new Error("attach this launch to a T3 thread before sending");
  const threadId = session.t3ThreadId;
  if (wakeId) {
    while (!(await saveT3Session({ ...session }, session, wakeId)))
      session = await loadSession(session.handle);
  }
  const baselineRunCount = (
    await showThread(threadId, 0).catch(() => undefined)
  )?.runCount;
  let sent: ReturnType<typeof record>;
  try {
    sent = record(
      JSON.parse(
        await t3Command(["thread", "send", threadId, "-", "--json"], message),
      ),
    );
  } catch (error) {
    if (wakeId && error instanceof T3CliError && error.kind === "not-sent")
      await resetPendingWake(session.handle, wakeId);
    if (error instanceof T3CliError && error.kind === "gone") {
      const current = await loadSession(session.handle),
        next = { ...current };
      noteError(next, error);
      await persistView(next, current);
    }
    throw error;
  }
  const runId = text(sent?.runId);
  if (!runId)
    throw new Error("T3 send did not return a run id; delivery uncertain");
  while (true) {
    const stored = await loadSession(session.handle);
    const next = { ...stored, ...expectedRun(runId, baselineRunCount) };
    if (await saveT3Session(next, stored)) return;
  }
}
