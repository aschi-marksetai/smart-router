import { restoreEnvironmentVariable } from "./environment.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { sendT3Steer } from "../src/t3-mcp.ts";
import { runCli, DEFAULT_DEPS } from "../src/cli.ts";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSession,
  loadSession,
  saveSession,
  saveT3Session,
  sweepSessions,
  processStartTime,
  sessionPath,
  expireT3Launch,
  type Session,
} from "../src/sessions.ts";
import {
  attachT3Session,
  refreshT3Session,
  sendT3Session,
  t3Result,
  t3State,
  T3_ATTACH_TIMEOUT_MS,
  T3_REFRESH_CONCURRENCY,
} from "../src/t3.ts";
import { sessionStatus, sessionSummary } from "../src/session-view.ts";
import { watchWake } from "../src/wakes.ts";

let directory: string, session: Session, fixture: string, calls: string;
const saved = {
  state: process.env.SMART_ROUTER_STATE_DIR,
  config: process.env.SMART_ROUTER_CONFIG_DIR,
  cli: process.env.SMART_ROUTER_T3_CLI,
};
const TEST_T3_THREAD_ID =
  "thread:delegated-task:command%3Amcp%3A88e0911f-136c-4cff-a770-b45d4445e762%3Adelegate-task%3A6d558d53-1fee-496d-8fd6-80a6c093db42";
const TEST_T3_RUN_PREFIX = `run:thread:${encodeURIComponent(TEST_T3_THREAD_ID)}:ordinal:`;
const updatedAt = new Date().toISOString();
async function view(
  values: Record<string, unknown> = {},
  messages = [{ role: "assistant", runId: "run-1", text: "final reply" }],
) {
  await writeFile(
    fixture,
    JSON.stringify({
      thread: {
        status: "running",
        updatedAt,
        activeRunId: null,
        latestRunId: "run-1",
        ...values,
      },
      messages,
    }),
  );
}
function cli(args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args],
    { env: process.env },
  );
  return {
    exitCode: result.exitCode,
    json: JSON.parse(result.stdout.toString()),
  };
}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "smart-router-t3-"));
  fixture = join(directory, "fixture.json");
  calls = join(directory, "calls.jsonl");
  process.env.SMART_ROUTER_STATE_DIR = directory;
  process.env.SMART_ROUTER_CONFIG_DIR = join(directory, "config");
  const binary = join(directory, "fake-t3");
  process.env.SMART_ROUTER_T3_CLI = binary;
  await writeFile(
    binary,
    `#!/usr/bin/env bun
import {readFileSync,appendFileSync,writeFileSync} from "node:fs";
const argv=process.argv.slice(2), file=${JSON.stringify(fixture)}, calls=${JSON.stringify(calls)};
const input=await Bun.stdin.text(), value=JSON.parse(readFileSync(file,"utf8"));
appendFileSync(calls,JSON.stringify({argv,input,start:Date.now()})+"\\n");
if(argv[0]==="mcp"){console.log(JSON.stringify({url:value.url}));process.exit(0);}
if(argv[0]==="auth"){console.log(JSON.stringify({credential:"fake-pairing-secret"}));process.exit(value.failPairing?1:0);}
if(value.delayMs){await Bun.sleep(value.delayMs);appendFileSync(calls,JSON.stringify({argv,input,end:Date.now()})+"\\n");}
if(value.fail||(argv[1]==="send"&&value.failSend)||(argv.at(-1)==="1"&&value.failResult)){console.error(value.failSend??value.failResult??(typeof value.fail==="string"?value.fail:"fake T3 failure"));process.exit(1);}
if(argv[1]==="show"&&value.views?.length){const shown=value.views.shift();writeFileSync(file,JSON.stringify(value));if(argv.at(-1)==="0")shown.messages=[];console.log(JSON.stringify(shown));process.exit(0);}
if(argv[1]==="send"){
 value.thread.status="running";value.thread.latestRunId=value.sendReply?.runId??"run-2";value.thread.updatedAt=new Date().toISOString();
 writeFileSync(file,JSON.stringify(value));console.log(JSON.stringify(value.sendReply??{runId:"run-2",delivery:"queued"}));
}else {const limit=Number(argv.at(-1));if(limit===0)value.messages=[];else if(Array.isArray(value.messages))value.messages=value.messages.slice(-limit);console.log(JSON.stringify(value));}
`,
  );
  await chmod(binary, 0o755);
  await view();
  session = await createSession({
    harness: "claude",
    model: "test",
    effort: "high",
    cwd: directory,
    prompt: "task",
    runner: "t3",
    t3ThreadId: "",
    status: "launched",
  });
});
afterEach(async () => {
  for (const [name, value] of [
    ["SMART_ROUTER_STATE_DIR", saved.state],
    ["SMART_ROUTER_CONFIG_DIR", saved.config],
    ["SMART_ROUTER_T3_CLI", saved.cli],
  ]) {
    restoreEnvironmentVariable(name!, value);
  }
  await rm(directory, { recursive: true, force: true });
});
async function history(): Promise<{ argv: string[]; input: string }[]> {
  return (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((call) => !call.end);
}
test("attach validates and unattached launches expire", async () => {
  expect(cli(["wait", session.handle, "--timeout", "0"]).exitCode).toBe(124);
  const attached = cli([
    "attach",
    session.handle,
    "--t3-thread",
    TEST_T3_THREAD_ID,
  ]);
  expect(attached.exitCode).toBe(0);
  expect(attached.json.t3ThreadId).toBe(TEST_T3_THREAD_ID);
  expect(cli(["attach", session.handle, "--t3-thread", "other"]).exitCode).toBe(
    1,
  );
  const orphan = await createSession({
    ...session,
    handle: undefined,
    prompt: "unattached",
  });
  orphan.createdAt = new Date(
    Date.now() - T3_ATTACH_TIMEOUT_MS - 1,
  ).toISOString();
  await saveSession(orphan);
  await sweepSessions();
  expect(await Bun.file(sessionPath(orphan.handle)).exists()).toBe(false);
  expect(
    cli(["attach", orphan.handle, "--t3-thread", TEST_T3_THREAD_ID]).json.error,
  ).toContain("unknown or expired handle");
  expect((await history()).every((call) => call.argv.at(-1) === "0")).toBe(
    true,
  );
});
test("maps every bundle status, active runs, children and unknown statuses", () => {
  for (const status of [
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "idle",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
    "rolled_back",
    "future-status",
  ]) {
    const result = t3State({ status, updatedAt, messages: [] });
    if (["idle", "completed"].includes(status))
      expect(result.status).toBe("done");
    else if (["interrupted", "cancelled", "rolled_back"].includes(status))
      expect(result.status).toBe("stopped");
    else if (status === "failed") expect(result.status).toBe("failed");
    else expect(result.status).toBe("running");
    if (status === "future-status") expect(result.warning).toContain("Unknown");
  }
  expect(
    t3State({
      status: "completed",
      updatedAt,
      messages: [],
      activeRunId: "active",
    }).status,
  ).toBe("running");
});
test("routine sweeps read zero messages; settled status caches result for wait and preview", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await sweepSessions();
  expect((await history()).every((call) => call.argv.at(-1) === "0")).toBe(
    true,
  );
  await view({ status: "completed" });
  const status = cli(["status", session.handle]);
  expect(status.json.result).toBe("final reply");
  expect(status.json.running).toBe(false);
  expect(cli(["wait", session.handle]).json.result).toBe("final reply");
  expect(cli(["sessions", "--all"]).json[0].resultPreview).toBe("final reply");
  expect(
    (await history()).filter((call) => call.argv.at(-1) === "1"),
  ).toHaveLength(2);
});
test("status and wait retain a reply after an empty T3 continuation", async () => {
  const firstRun = `${TEST_T3_RUN_PREFIX}1`;
  const continuation = `${TEST_T3_RUN_PREFIX}2`;
  await view({ latestRunId: firstRun, runCount: 1 });
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ status: "completed", latestRunId: continuation, runCount: 2 }, [
    { role: "assistant", runId: firstRun, text: "A" },
    {
      role: "system",
      runId: continuation,
      text: "Background command finished",
    },
  ]);
  for (const command of ["status", "wait"]) {
    expect(cli([command, session.handle])).toMatchObject({
      exitCode: 0,
      json: { result: "A" },
    });
  }
  expect((await loadSession(session.handle)).status).toBe("done");
});
test("an empty T3 turn sent after completion excludes the previous reply", async () => {
  const firstRun = `${TEST_T3_RUN_PREFIX}1`;
  const nextRun = `${TEST_T3_RUN_PREFIX}2`;
  const messages = [{ role: "assistant", runId: firstRun, text: "A" }];
  await view(
    { status: "completed", latestRunId: firstRun, runCount: 1 },
    messages,
  );
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(cli(["status", session.handle]).json.result).toBe("A");
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.sendReply = { runId: nextRun, delivery: "queued" };
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["send", session.handle, "new turn"]).exitCode).toBe(0);
  await view(
    { status: "completed", latestRunId: nextRun, runCount: 2 },
    messages,
  );
  for (const command of ["status", "wait"]) {
    expect(cli([command, session.handle])).toMatchObject({
      exitCode: 0,
      json: { result: "" },
    });
  }
  expect((await loadSession(session.handle)).status).toBe("done");
});
test("T3 send queues while busy and wake sends without waiting for the current turn", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(cli(["send", session.handle, "queued message"]).json).toMatchObject({
    sent: true,
    queued: true,
  });
  session = await loadSession(session.handle);
  session.wakes = [
    {
      id: "wake",
      pid: 999999,
      startTime: "gone",
      command: "job",
      armedAt: updatedAt,
      state: "pending",
      watcherPid: process.pid,
      watcherStartTime: processStartTime(process.pid),
    },
  ];
  await saveSession(session, "claim");
  await watchWake(
    session.handle,
    "wake",
    async (message) =>
      sendT3Session(await loadSession(session.handle), message, "wake"),
    async () => {
      throw new Error("must not wait for turn");
    },
  );
  expect((await loadSession(session.handle)).wakes![0].state).toBe("sent");
  const sends = (await history()).filter((call) => call.argv[1] === "send");
  expect(sends).toHaveLength(2);
  expect(sends[0].input).toBe("queued message");
  expect(sends[1].input).toContain("job");
  await view({ status: "completed", latestRunId: "run-2" });
  expect(cli(["wait", session.handle, "--timeout", "1"]).exitCode).toBe(0);
});
test("stop refuses T3 termination but cancels pending wakes", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  session.wakes = [
    {
      id: "wake",
      pid: process.pid,
      startTime: processStartTime(process.pid)!,
      command: "job",
      armedAt: updatedAt,
      state: "pending",
      watcherPid: process.pid,
      watcherStartTime: processStartTime(process.pid),
    },
  ];
  await saveSession(session, "claim");
  const stopped = cli(["stop", session.handle]);
  expect(stopped.exitCode).toBe(1);
  expect(stopped.json.error).toBe("stop it in T3");
  expect((await loadSession(session.handle)).wakes![0].state).toBe("cancelled");
  expect((await loadSession(session.handle)).status).toBe("running");
});
test("T3 stuck uses updatedAt silence, unknown state warns, and missing CLI does not abort sweep", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({
    updatedAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
    status: "new-state",
  });
  await refreshT3Session(session);
  expect(session.warning).toContain("Unknown");
  expect(session.stuck?.reason).toContain("CPU unavailable");
  expect(session.activity?.cpuSeconds).toBeNull();
  await view();
  await refreshT3Session(session);
  expect(session.stuck).toBeNull();
  process.env.SMART_ROUTER_T3_CLI = join(directory, "missing");
  const local = await createSession({
    harness: "codex",
    model: "test",
    effort: "high",
    cwd: directory,
    prompt: "local",
    status: "done",
  });
  await sweepSessions();
  expect((await loadSession(session.handle)).warning).toContain(
    "T3 CLI not found",
  );
  expect((await loadSession(local.handle)).status).toBe("done");
});
test("invalid CLI state and send errors are reported", async () => {
  await expect(sendT3Session(session, "unattached")).rejects.toThrow("attach");
  for (const thread of [
    { status: 1, updatedAt },
    { status: "running", updatedAt: "bad" },
  ]) {
    await writeFile(fixture, JSON.stringify({ thread }));
    await expect(
      attachT3Session(session.handle, TEST_T3_THREAD_ID),
    ).rejects.toThrow("Invalid T3");
  }
  await view();
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  for (const messages of [{}, [{ role: "assistant" }]]) {
    await writeFile(
      fixture,
      JSON.stringify({ thread: { status: "completed", updatedAt }, messages }),
    );
    session.status = "done";
    expect((await t3Result(session)).warning).toContain("Invalid T3");
  }
  await view();
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.fail = true;
  await writeFile(fixture, JSON.stringify(data));
  await refreshT3Session(session);
  expect(session.warning).toContain("fake T3 failure");
  await view();
  data.fail = false;
  data.sendReply = {};
  await writeFile(fixture, JSON.stringify(data));
  await expect(sendT3Session(session, "uncertain")).rejects.toThrow(
    "delivery uncertain",
  );
});
test("T3 writes reject stale revisions and removed records", async () => {
  const stale = structuredClone(session);
  await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(await saveT3Session({ ...stale, status: "failed" }, stale)).toBe(
    false,
  );
  await rm(sessionPath(session.handle));
  expect(await saveT3Session({ ...session }, session)).toBe(false);
});

test("direct result reads cache final text and reject stale thread views", async () => {
  expect(await t3Result(session)).toBe(session);
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(sessionStatus(session).running).toBe(true);
  await view({ status: "completed" });
  await refreshT3Session(session);
  const completed = await t3Result(session);
  expect(completed.result).toBe("final reply");
  expect(sessionSummary(completed)).toMatchObject({
    runner: "t3",
    t3ThreadId: TEST_T3_THREAD_ID,
    resultPreview: "final reply",
  });
  expect((await t3Result(completed)).result).toBe("final reply");
  completed.t3ResultKey = undefined;
  await view({ status: "running" });
  expect(await t3Result(completed)).toBe(completed);
  await view({ status: "completed", latestRunId: "different" });
  expect(await t3Result(completed)).toBe(completed);
});
test("stale sends and attachment races cannot overwrite a newer revision", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  const stale = structuredClone(session);
  await refreshT3Session(session);
  await sendT3Session(stale, "manual message");
  expect(
    (await history()).filter((call) => call.argv[1] === "send"),
  ).toHaveLength(1);
});

test("result uses its own settled view and only the matching assistant run", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ status: "completed" });
  await refreshT3Session(session);
  await t3Result(session);
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.thread.latestRunId = "run-2";
  data.thread.updatedAt = new Date(Date.now() + 1000).toISOString();
  await writeFile(fixture, JSON.stringify(data));
  expect((await t3Result(session)).result).toBe("");
  data.messages = [{ role: "assistant", runId: "run-2", text: "new reply" }];
  await writeFile(fixture, JSON.stringify(data));
  expect((await t3Result(session)).result).toBe("new reply");
});
test("wait loops when the result view is no longer settled", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  const data = JSON.parse(await readFile(fixture, "utf8"));
  const terminal = (id: string, answer: string) => ({
    thread: { status: "completed", updatedAt, latestRunId: id },
    messages: [{ role: "assistant", runId: id, text: answer }],
  });
  data.views = [
    terminal("old", "old reply"),
    {
      thread: {
        status: "running",
        updatedAt,
        latestRunId: "new",
        activeRunId: "new",
      },
      messages: [],
    },
    terminal("new", "new reply"),
    terminal("new", "new reply"),
  ];
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["wait", session.handle, "--timeout", "4"])).toMatchObject({
    exitCode: 0,
    json: { result: "new reply" },
  });
});
test("transient CLI errors preserve terminal statuses; gone threads fail", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  for (const status of ["completed", "failed", "cancelled"]) {
    await view({ status });
    await refreshT3Session(session);
    const previous = session.status;
    const data = JSON.parse(await readFile(fixture, "utf8"));
    data.fail = true;
    await writeFile(fixture, JSON.stringify(data));
    await refreshT3Session(session);
    expect(session.status).toBe(previous);
    expect(session.warning).toContain("fake T3 failure");
  }
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.fail = `Thread ${TEST_T3_THREAD_ID} is no longer available`;
  await writeFile(fixture, JSON.stringify(data));
  await refreshT3Session(session);
  expect(session.status).toBe("failed");
  expect(session.error).toContain("no longer available");
});
test("sweep refreshes only active T3 records with a maximum of four CLI calls", async () => {
  for (let index = 0; index < 9; index++)
    await createSession({
      ...session,
      handle: undefined,
      prompt: "parallel",
      status: index < 7 ? "running" : "done",
      t3ThreadId: `${TEST_T3_THREAD_ID}%3A${index}`,
    });
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.delayMs = 40;
  await writeFile(fixture, JSON.stringify(data));
  await sweepSessions();
  expect(
    (await history()).filter((call) => call.argv[1] === "show"),
  ).toHaveLength(7);
  const events = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  let active = 0,
    maximum = 0;
  for (const event of events) {
    active += event.end === undefined ? 1 : -1;
    maximum = Math.max(maximum, active);
  }
  expect(maximum).toBeLessThanOrEqual(T3_REFRESH_CONCURRENCY);
  expect(maximum).toBeGreaterThan(1);
});
test("unchanged refreshes do not write or increment the revision", async () => {
  const { stat } = await import("node:fs/promises");
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await refreshT3Session(session);
  const revision = session.t3Revision,
    modified = (await stat(sessionPath(session.handle))).mtimeMs;
  await Bun.sleep(20);
  await refreshT3Session(session);
  expect(session.t3Revision).toBe(revision);
  expect((await stat(sessionPath(session.handle))).mtimeMs).toBe(modified);
});
test("result read failure excludes the previous turn in status and wait", async () => {
  const firstRun = `${TEST_T3_RUN_PREFIX}1`;
  const nextRun = `${TEST_T3_RUN_PREFIX}2`;
  await view({ status: "completed", latestRunId: firstRun, runCount: 1 }, [
    { role: "assistant", runId: firstRun, text: "A" },
  ]);
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(cli(["status", session.handle]).json.result).toBe("A");
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.sendReply = { runId: nextRun, delivery: "queued" };
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["send", session.handle, "new turn"]).exitCode).toBe(0);
  await view({ status: "completed", latestRunId: nextRun, runCount: 2 }, [
    { role: "assistant", runId: nextRun, text: "B" },
  ]);
  const failed = JSON.parse(await readFile(fixture, "utf8"));
  failed.failResult = "result unavailable";
  await writeFile(fixture, JSON.stringify(failed));
  expect(cli(["status", session.handle])).toMatchObject({
    exitCode: 0,
    json: {
      result: "",
      warning: expect.stringContaining("result unavailable"),
    },
  });
  delete failed.failResult;
  await writeFile(fixture, JSON.stringify(failed));
  expect(cli(["wait", session.handle])).toMatchObject({
    exitCode: 0,
    json: { result: "B" },
  });
  expect((await loadSession(session.handle)).status).toBe("done");
});
test("result read failure keeps the cached reply and warns in status and wait", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ status: "completed" });
  await refreshT3Session(session);
  await t3Result(session);
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.failResult = "result unavailable";
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["status", session.handle]).json).toMatchObject({
    status: "done",
    result: "final reply",
    warning: expect.stringContaining("result unavailable"),
  });
  expect(cli(["wait", session.handle])).toMatchObject({
    exitCode: 0,
    json: {
      result: "final reply",
      warning: expect.stringContaining("result unavailable"),
    },
  });
});
test("result read failure keeps the cached reply of a session without a turn start", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ status: "completed" });
  await refreshT3Session(session);
  await t3Result(session);
  const legacy = await loadSession(session.handle);
  delete legacy.t3TurnStartRunId;
  await saveSession(legacy);
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.failResult = "result unavailable";
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["status", session.handle]).json).toMatchObject({
    status: "done",
    result: "final reply",
    warning: expect.stringContaining("result unavailable"),
  });
});
test("human requests stop wait with exit 2 and expose warning and needsInput", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ pendingRequestCount: 1 });
  await refreshT3Session(session);
  expect(session.needsInput).toBe(true);
  const result = cli(["wait", session.handle]);
  expect(result.exitCode).toBe(2);
  expect(result.json).toMatchObject({
    needsInput: true,
    warning: "waiting for an answer in T3",
    stuck: { reason: "waiting for an answer in T3" },
  });
  expect((await history()).every((call) => call.argv.at(-1) === "0")).toBe(
    true,
  );
});
test("stale wake claims reload before sending, and certain non-delivery retries", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  const binary = process.env.SMART_ROUTER_T3_CLI!;
  for (const failure of [
    "missing",
    "No running T3 Code server found.",
    "No running T3 Code server uses /tmp/t3. Start T3 Code, then retry.",
    "Could not reach the T3 Code server: connect ECONNREFUSED 127.0.0.1",
  ]) {
    session = await loadSession(session.handle);
    session.wakes = [
      {
        id: "retry",
        pid: 999999,
        startTime: "gone",
        command: "job",
        armedAt: updatedAt,
        state: "pending",
        watcherPid: process.pid,
        watcherStartTime: processStartTime(process.pid),
      },
    ];
    await saveSession(session, "claim");
    const stale = structuredClone(session);
    await refreshT3Session(session);
    if (failure === "missing")
      process.env.SMART_ROUTER_T3_CLI = join(directory, "missing");
    else {
      const data = JSON.parse(await readFile(fixture, "utf8"));
      data.failSend = failure;
      await writeFile(fixture, JSON.stringify(data));
    }
    let retries = 0;
    await watchWake(
      session.handle,
      "retry",
      async (message) => sendT3Session(stale, message, "retry"),
      async (delay) => {
        expect(delay).toBe(2000);
        expect((await loadSession(session.handle)).wakes![0].state).toBe(
          "pending",
        );
        retries++;
        process.env.SMART_ROUTER_T3_CLI = binary;
        const data = JSON.parse(await readFile(fixture, "utf8"));
        delete data.failSend;
        await writeFile(fixture, JSON.stringify(data));
      },
    );
    expect(retries).toBe(1);
    expect((await loadSession(session.handle)).wakes![0].state).toBe("sent");
  }
}, 15000);
test("gone-thread sends fail a wake immediately", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  session.wakes = [
    {
      id: "gone",
      pid: 999999,
      startTime: "gone",
      command: "job",
      armedAt: updatedAt,
      state: "pending",
      watcherPid: process.pid,
      watcherStartTime: processStartTime(process.pid),
    },
  ];
  await saveSession(session, "claim");
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.failSend = `Thread ${TEST_T3_THREAD_ID} is no longer available`;
  await writeFile(fixture, JSON.stringify(data));
  await expect(
    watchWake(
      session.handle,
      "gone",
      async (message) =>
        sendT3Session(await loadSession(session.handle), message, "gone"),
      async () => {
        throw new Error("must not retry");
      },
    ),
  ).rejects.toThrow("no longer available");
  expect((await loadSession(session.handle)).wakes![0].state).toBe("failed");
  expect((await loadSession(session.handle)).status).toBe("failed");
});
test("attach rejects flag-like or invalid thread ids without invoking T3", async () => {
  for (const id of [
    "-thread",
    "thread\ncontrol",
    "thread\u0000control",
    "thread\u007fcontrol",
    "has space",
    "",
  ])
    await expect(attachT3Session(session.handle, id)).rejects.toThrow(
      "invalid T3 thread id",
    );
  expect(await Bun.file(calls).exists()).toBe(false);
});

test("expiry cannot remove an attached successor and tolerates an already removed record", async () => {
  const old = structuredClone(session);
  await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(await expireT3Launch(old)).toBe(false);
  expect((await loadSession(session.handle)).t3ThreadId).toBe(
    TEST_T3_THREAD_ID,
  );
  await rm(sessionPath(session.handle));
  expect(await expireT3Launch(old)).toBe(true);
});

test("attach reports expired handles and rejects malformed input counts", async () => {
  await expect(attachT3Session("missing", TEST_T3_THREAD_ID)).rejects.toThrow(
    "unknown or expired handle",
  );
  await view({ pendingRequestCount: -1 });
  await expect(
    attachT3Session(session.handle, TEST_T3_THREAD_ID),
  ).rejects.toThrow("pending request count");
  await view();
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await expect(
    attachT3Session(session.handle, TEST_T3_THREAD_ID),
  ).rejects.toThrow("not an unattached T3 launch");
});

test("attach accepts the exact encoded id emitted for real delegated children", async () => {
  const attached = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect(attached.t3ThreadId).toBe(TEST_T3_THREAD_ID);
  expect((await history())[0].argv[2]).toBe(TEST_T3_THREAD_ID);
});
test("all thread-not-found variants fail a wake without retry", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  for (const failure of [
    `Thread ${TEST_T3_THREAD_ID} was not found.`,
    `Thread '${TEST_T3_THREAD_ID}' was not found.`,
    "The thread was not found.",
    "thread_not_found",
  ]) {
    session = await loadSession(session.handle);
    session.status = "running";
    session.wakes = [
      {
        id: "missing",
        pid: 999999,
        startTime: "gone",
        command: "job",
        armedAt: updatedAt,
        state: "pending",
        watcherPid: process.pid,
        watcherStartTime: processStartTime(process.pid),
      },
    ];
    await saveSession(session, "claim");
    const data = JSON.parse(await readFile(fixture, "utf8"));
    data.failSend = failure;
    await writeFile(fixture, JSON.stringify(data));
    await expect(
      watchWake(
        session.handle,
        "missing",
        async (message) =>
          sendT3Session(await loadSession(session.handle), message, "missing"),
        async () => {
          throw new Error("must not retry");
        },
      ),
    ).rejects.toThrow(failure);
    expect((await loadSession(session.handle)).wakes![0].state).toBe("failed");
  }
});
test("send and wake keep their expected run while show still reports the old result", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  for (const wake of [false, true]) {
    await view({ status: "completed", latestRunId: "run-1" });
    session = await loadSession(session.handle);
    await refreshT3Session(session);
    await t3Result(session);
    if (wake) {
      session.wakes = [
        {
          id: "resume",
          pid: 999999,
          startTime: "gone",
          command: "job",
          armedAt: updatedAt,
          state: "pending",
          watcherPid: process.pid,
          watcherStartTime: processStartTime(process.pid),
        },
      ];
      await saveSession(session, "claim");
      await watchWake(session.handle, "resume", async (message) =>
        sendT3Session(await loadSession(session.handle), message, "resume"),
      );
    } else await sendT3Session(session, "new turn");
    await view({
      status: "completed",
      latestRunId: "run-1",
      pendingRequestCount: 1,
    });
    session = await loadSession(session.handle);
    await refreshT3Session(session);
    expect(session).toMatchObject({
      status: "running",
      t3LatestRunId: "run-2",
      t3ExpectedRunId: "run-2",
      needsInput: false,
    });
    expect(cli(["wait", session.handle, "--timeout", "0"]).exitCode).toBe(124);
    await view({ status: "completed", latestRunId: "run-2" });
    const data = JSON.parse(await readFile(fixture, "utf8"));
    data.messages = [{ role: "assistant", runId: "run-2", text: "new result" }];
    await writeFile(fixture, JSON.stringify(data));
    expect(cli(["wait", session.handle, "--timeout", "1"])).toMatchObject({
      exitCode: 0,
      json: { result: "new result" },
    });
    expect((await loadSession(session.handle)).t3ExpectedRunId).toBeUndefined();
  }
});
test("a stale run count keeps the sent run pending; a later run supersedes it", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ status: "completed", latestRunId: "run-1", runCount: 1 });
  await sendT3Session(await loadSession(session.handle), "new turn");
  session = await loadSession(session.handle);
  expect(session).toMatchObject({
    t3ExpectedRunId: "run-2",
    t3BaselineRunCount: 1,
  });
  await view({ status: "completed", latestRunId: "run-1", runCount: 1 });
  await refreshT3Session(session);
  expect(session.status).toBe("running");
  await view({ status: "completed", latestRunId: "run-3", runCount: 3 });
  session = await loadSession(session.handle);
  await refreshT3Session(session);
  expect(session.status).toBe("done");
  expect(session.t3ExpectedRunId).toBeUndefined();
  expect(session.t3BaselineRunCount).toBeUndefined();
});
test("a failed view does not reuse needsInput from an older read", async () => {
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  await view({ pendingRequestCount: 1 });
  await refreshT3Session(session);
  expect(session.needsInput).toBe(true);
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.fail = "No running T3 Code server found.";
  await writeFile(fixture, JSON.stringify(data));
  expect(cli(["wait", session.handle, "--timeout", "0"]).exitCode).toBe(124);
  expect(await loadSession(session.handle)).toMatchObject({
    needsInput: false,
    warning: expect.stringContaining("No running T3 Code server"),
  });
  await view({ pendingRequestCount: 1 });
  expect(cli(["wait", session.handle]).exitCode).toBe(2);
});

test("attach records a warning when the T3 thread runs a different model than planned", async () => {
  const planned = await createSession({
    ...session,
    handle: undefined,
    prompt: "planned",
    route: {
      version: 2,
      kind: "routed",
      pick: "claude:test@high",
      warnings: ["earlier warning"],
    } as Session["route"],
  });
  await view({ model: "claude-other" });
  const mismatched = await attachT3Session(planned.handle, TEST_T3_THREAD_ID);
  expect(mismatched.route?.warnings).toEqual([
    "earlier warning",
    "T3 thread runs claude-other, not the planned test",
  ]);
  expect((await loadSession(planned.handle)).route?.warnings).toHaveLength(2);
  await view({ model: "test" });
  const matching = await createSession({
    ...planned,
    handle: undefined,
    t3ThreadId: "",
    prompt: "matching",
  });
  expect(
    (await attachT3Session(matching.handle, TEST_T3_THREAD_ID)).route?.warnings,
  ).toEqual(["earlier warning"]);
  // A launch saved without a route record has nowhere to keep the warning.
  await view({ model: "claude-other" });
  expect(
    (await attachT3Session(session.handle, TEST_T3_THREAD_ID)).route,
  ).toBeUndefined();
});

test("attach handles a route record saved before warnings existed", async () => {
  const legacy = await createSession({
    ...session,
    handle: undefined,
    prompt: "legacy",
    route: { pick: "claude:test@high", reason: "old" } as Session["route"],
  });
  await view({ model: "claude-other" });
  const attached = await attachT3Session(legacy.handle, TEST_T3_THREAD_ID);
  expect(attached.route?.warnings).toEqual([
    "T3 thread runs claude-other, not the planned test",
  ]);
  expect(attached.t3ThreadId).toBe(TEST_T3_THREAD_ID);
});

const fakeToken = "fake-oauth-secret";
const credentialFile = () => join(directory, "t3-oauth");
async function invoke(...args: string[]) {
  let stdout = "",
    stderr = "",
    exitCode: number | undefined;
  await runCli(args, {
    ...DEFAULT_DEPS,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    exit: (code) => {
      exitCode = code;
    },
  });
  expect(stdout + stderr).not.toContain(fakeToken);
  expect(stdout + stderr).not.toContain("fake-pairing-secret");
  return { json: JSON.parse(stdout), exitCode };
}

async function fakeMcp() {
  const requests: { path: string; headers: Headers; body: any }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname;
      const input = await request.text();
      const body = input.startsWith("{")
        ? JSON.parse(input)
        : Object.fromEntries(new URLSearchParams(input));
      requests.push({ path, headers: request.headers, body });
      if (path === "/oauth/mcp/register")
        return Response.json({ client_id: "test-client" }, { status: 201 });
      if (path === "/oauth/mcp/decision") {
        const auth = body.authorization;
        const query = new URLSearchParams({
          state: mock.badState ? "wrong" : auth.state,
          iss: mock.origin,
          code: "test-code",
        });
        return Response.json({ redirectTo: auth.redirect_uri + "?" + query });
      }
      if (path === "/oauth/mcp/token") {
        if (mock.blockSave) await mkdir(credentialFile());
        return Response.json({
          access_token: fakeToken,
          expires_in: mock.lifetime,
        });
      }
      if (path === "/oauth/mcp/revoke")
        return new Response(null, { status: mock.revokeStatus });
      if (request.method === "DELETE")
        return new Response(null, { status: 404 });
      if (body.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      if (body.method === "initialize")
        return Response.json(
          { id: body.id, result: { protocolVersion: "2025-06-18" } },
          { headers: { "mcp-session-id": "test-session" } },
        );
      if (mock.failure)
        return new Response(fakeToken, { status: mock.failure });
      const result = {
        isError: mock.refuse,
        structuredContent: {
          threadId: TEST_T3_THREAD_ID,
          runId: mock.runId,
          delivery: mock.delivery,
        },
      };
      const reply = { id: body.id, result };
      if (!mock.stream) return Response.json(reply);
      return new Response(
        "event: message\ndata: " + JSON.stringify(reply) + "\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const mock = {
    origin: server.url.origin,
    requests,
    runId: "run-1",
    delivery: "steered",
    stream: false,
    lifetime: 30 * 86400,
    badState: false,
    blockSave: false,
    failure: 0,
    refuse: false,
    revokeStatus: 200,
    calls: () =>
      requests
        .filter((item) => item.body.method === "tools/call")
        .map((item) => item.body.params.arguments),
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
  const data = JSON.parse(await readFile(fixture, "utf8"));
  await writeFile(
    fixture,
    JSON.stringify({ ...data, url: mock.origin + "/mcp" }),
  );
  return mock;
}

test("T3 OAuth binds PKCE, issuer and state, keeps secrets private, warns before expiry and revokes before deleting", async () => {
  using mock = await fakeMcp();
  expect((await invoke("t3", "status")).json.signedIn).toBe(false);
  mock.lifetime = 86400;
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  const [registration, decision, token] = mock.requests;
  expect(registration.path).toBe("/oauth/mcp/register");
  expect(decision.body.decision).toEqual({
    _tag: "pairing-code",
    access: "full-access",
    code: "fake-pairing-secret",
  });
  expect(decision.body.authorization).toMatchObject({
    resource: mock.origin + "/mcp",
    client_id: "test-client",
    redirect_uri: registration.body.redirect_uris[0],
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(token.body.code_verifier)
      .digest("base64url"),
  });
  expect(token.body.code).toBe("test-code");
  expect(token.headers.get("content-type")).toContain(
    "application/x-www-form-urlencoded",
  );
  expect((await history())[1].argv).toEqual([
    "auth",
    "pairing",
    "create",
    "--scope",
    "orchestration:read",
    "--scope",
    "orchestration:operate",
    "--scope",
    "settings:write",
    "--scope",
    "source-control:write",
    "--ttl",
    "2m",
    "--label",
    "smart-router",
    "--json",
  ]);
  expect((await stat(credentialFile())).mode & 0o777).toBe(0o600);
  expect((await invoke("t3", "status")).json).toMatchObject({
    signedIn: true,
    expiresAt: expect.any(String),
    warning: expect.stringContaining("soon"),
  });
  expect((await invoke("t3", "login")).exitCode).toBe(1);
  mock.revokeStatus = 503;
  expect((await invoke("t3", "logout")).exitCode).toBe(1);
  expect(await Bun.file(credentialFile()).exists()).toBe(true);
  mock.revokeStatus = 200;
  expect((await invoke("t3", "logout")).exitCode).toBe(0);
  expect(mock.requests.at(-1)).toMatchObject({
    path: "/oauth/mcp/revoke",
    body: { token: fakeToken },
  });
  expect(await Bun.file(credentialFile()).exists()).toBe(false);
  expect((await invoke("t3", "logout")).exitCode).toBe(0);
});

test("T3 login rejects mismatched state, failed pairing, insecure URLs and state inside a repository", async () => {
  using mock = await fakeMcp();
  mock.badState = true;
  expect((await invoke("t3", "login")).json.error).toContain("sign-in failed");
  expect(mock.requests).toHaveLength(2);
  await writeFile(
    fixture,
    JSON.stringify({ url: mock.origin + "/mcp", failPairing: true }),
  );
  expect((await invoke("t3", "login")).json.error).toContain("pairing");
  await writeFile(fixture, JSON.stringify({ url: "http://lan.invalid/mcp" }));
  expect((await invoke("t3", "login")).json.error).toContain("HTTPS");
  await mkdir(join(directory, ".git"));
  expect((await invoke("t3", "login")).json.error).toContain("outside");
  expect(await Bun.file(credentialFile()).exists()).toBe(false);
});

test("T3 steer refuses raw ids, unattached, missing, expired, over-readable and offline credentials without queueing", async () => {
  using mock = await fakeMcp();
  const steer = () => invoke("steer", session.handle, "redirect");
  expect((await invoke("steer", TEST_T3_THREAD_ID, "redirect")).exitCode).toBe(
    1,
  );
  expect(
    (await invoke("steer", "../" + session.handle, "redirect")).exitCode,
  ).toBe(1);
  expect((await steer()).json.error).toContain("Attach");
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect((await steer()).json.error).toContain("t3 login");
  await writeFile(
    credentialFile(),
    JSON.stringify({ origin: mock.origin, token: fakeToken, expiresAt: 1 }),
    { mode: 0o600 },
  );
  expect((await steer()).json.error).toContain("expired");
  await chmod(credentialFile(), 0o644);
  expect((await steer()).json.error).toContain("0600");
  await chmod(credentialFile(), 0o600);
  expect(mock.requests).toHaveLength(0);
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  mock.failure = 401;
  expect((await steer()).json.error).toContain("t3 login");
  mock.failure = 0;
  mock.runId = "";
  expect((await steer()).json.error).toContain("Invalid T3 response");
  mock.refuse = true;
  expect((await steer()).json.error).toContain("refused");
  mock[Symbol.dispose]();
  expect((await steer()).json.error).toContain("Start T3");
  await view({ status: "completed" });
  expect((await steer()).json.error).toContain("running");
  await writeFile(fixture, JSON.stringify({ fail: true }));
  expect((await steer()).json.error).toContain("Start T3");
  expect((await history()).some((call) => call.argv[1] === "send")).toBe(false);
});

test.each([false, true])(
  "T3 steers and in-run restarts keep the active run, including pending queued work (interrupt=%s)",
  async (interrupt) => {
    using mock = await fakeMcp();
    mock.delivery = interrupt ? "restarted" : "steered";
    mock.stream = interrupt;
    session.harness = "codex";
    await saveSession(session);
    session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
    expect((await invoke("t3", "login")).exitCode).toBe(0);
    await view({ runCount: 1, activeRunId: "run-1" });
    const steer = () =>
      invoke(
        "steer",
        session.handle,
        "redirect",
        ...(interrupt ? ["--interrupt"] : []),
      );
    expect(await steer()).toMatchObject({
      exitCode: 0,
      json: { interrupted: interrupt, delivery: mock.delivery, runId: "run-1" },
    });
    const call = mock.requests.find(
      (item) => item.body.method === "tools/call",
    )!;
    expect(call.headers.get("authorization")).toBe("Bearer " + fakeToken);
    expect(call.headers.get("mcp-session-id")).toBe("test-session");
    expect(call.body.params).toEqual({
      name: "t3_thread_send",
      arguments: {
        threadId: TEST_T3_THREAD_ID,
        message: "redirect",
        mode: interrupt ? "restart" : "steer",
        clientRequestId: expect.any(String),
      },
    });
    expect((await loadSession(session.handle)).t3ExpectedRunId).toBeUndefined();
    await view({ status: "completed", runCount: 1 });
    expect(cli(["wait", session.handle, "--timeout", "1"]).json.result).toBe(
      "final reply",
    );
    await view({ runCount: 1, activeRunId: "run-1" });
    await sendT3Session(session, "queued");
    await view({ runCount: 1, activeRunId: "run-1" });
    expect((await steer()).exitCode).toBe(0);
    expect(await loadSession(session.handle)).toMatchObject({
      t3ExpectedRunId: "run-2",
      t3BaselineRunCount: 1,
    });
  },
);

test("a same-run T3 steer preserves the queued turn boundary", async () => {
  const activeRun = `${TEST_T3_RUN_PREFIX}1`;
  const queuedRun = `${TEST_T3_RUN_PREFIX}2`;
  await view({ activeRunId: activeRun, latestRunId: activeRun, runCount: 1 });
  using mock = await fakeMcp();
  mock.runId = activeRun;
  const data = JSON.parse(await readFile(fixture, "utf8"));
  data.sendReply = { runId: queuedRun, delivery: "queued" };
  await writeFile(fixture, JSON.stringify(data));
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  expect(cli(["send", session.handle, "new turn"])).toMatchObject({
    exitCode: 0,
    json: { queued: true },
  });
  expect(await invoke("steer", session.handle, "redirect")).toMatchObject({
    exitCode: 0,
    json: { runId: activeRun, delivery: "steered" },
  });
  await view({ status: "completed", latestRunId: queuedRun, runCount: 2 }, [
    { role: "assistant", runId: activeRun, text: "A" },
  ]);
  expect(cli(["status", session.handle])).toMatchObject({
    exitCode: 0,
    json: { status: "done", result: "" },
  });
  expect(cli(["wait", session.handle, "--timeout", "1"])).toMatchObject({
    exitCode: 0,
    json: { result: "" },
  });
});

test("a lost T3 steer keeps its request id across a different successful steer", async () => {
  using mock = await fakeMcp();
  await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  const steer = (message: string) => invoke("steer", session.handle, message);
  mock.failure = 502;
  expect((await steer("A")).exitCode).toBe(1);
  mock.failure = 0;
  expect((await steer("B")).exitCode).toBe(0);
  const unresolved = (await loadSession(session.handle)).t3PendingSteers;
  expect(Object.values(unresolved ?? {})).toEqual([
    { clientRequestId: mock.calls()[0].clientRequestId, mode: "steer" },
  ]);
  expect((await steer("A")).exitCode).toBe(0);
  const [first, other, retry] = mock.calls();
  expect(other.clientRequestId).not.toBe(first.clientRequestId);
  expect(retry.clientRequestId).toBe(first.clientRequestId);
  expect((await loadSession(session.handle)).t3PendingSteers).toBeUndefined();
});

test("a retried T3 restart reuses its request id and waits past the interrupted run for the replacement", async () => {
  using mock = await fakeMcp();
  session = await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  mock.delivery = "restarted";
  mock.runId = "run-2";
  await view({ runCount: 1, activeRunId: "run-1" });
  const restart = () =>
    invoke("steer", session.handle, "restart now", "--interrupt");
  session.t3PendingSteer = {
    digest: createHash("sha256")
      .update(JSON.stringify([TEST_T3_THREAD_ID, "restart", "restart now"]))
      .digest("hex"),
    clientRequestId: "legacy-restart",
  };
  await saveSession(session);
  mock.failure = 502;
  expect((await restart()).exitCode).toBe(1);
  expect(mock.calls()[0].clientRequestId).toBe("legacy-restart");
  expect((await loadSession(session.handle)).t3PendingSteer).toBeUndefined();
  mock.failure = 0;
  expect((await restart()).exitCode).toBe(0);
  expect(mock.calls()[1]).toEqual(mock.calls()[0]);
  await view({ status: "interrupted", runCount: 1 });
  expect(cli(["status", session.handle]).json).toMatchObject({
    running: true,
    t3ExpectedRunId: "run-2",
    t3BaselineRunCount: 1,
  });
  expect(cli(["wait", session.handle, "--timeout", "0"]).exitCode).toBe(124);
  await writeFile(
    fixture,
    JSON.stringify({
      thread: {
        status: "completed",
        updatedAt,
        latestRunId: "run-2",
        runCount: 2,
      },
      messages: [{ role: "assistant", text: "replacement", runId: "run-2" }],
    }),
  );
  expect(cli(["wait", session.handle, "--timeout", "1"])).toMatchObject({
    exitCode: 0,
    json: { result: "replacement" },
  });
  expect((await loadSession(session.handle)).t3ExpectedRunId).toBeUndefined();
  await view({ runCount: 2, latestRunId: "run-2" });
  mock.delivery = "queued";
  expect((await restart()).json.error).toContain("queued");
  expect(mock.calls()[2].clientRequestId).not.toBe(
    mock.calls()[0].clientRequestId,
  );
  expect(
    Object.values((await loadSession(session.handle)).t3PendingSteers ?? {}),
  ).toEqual([
    { clientRequestId: mock.calls()[2].clientRequestId, mode: "restart" },
  ]);
});

test("T3 credential parsing refuses corrupt state and symlinks without exposing contents", async () => {
  await writeFile(credentialFile(), fakeToken, { mode: 0o600 });
  expect((await invoke("t3", "status")).exitCode).toBe(1);
  await writeFile(credentialFile(), JSON.stringify({ token: fakeToken }));
  expect((await invoke("t3", "status")).json.error).toContain(
    "Invalid T3 credential",
  );
  await rm(credentialFile());
  await symlink(fixture, credentialFile());
  expect((await invoke("t3", "status")).json.error).toContain("Cannot open");
});

test("T3 login requires a reachable CLI and a valid token lifetime", async () => {
  using mock = await fakeMcp();
  mock.lifetime = 0;
  expect((await invoke("t3", "login")).json.error).toContain(
    "Invalid T3 response",
  );
  process.env.SMART_ROUTER_T3_CLI = join(directory, "nonexistent");
  expect((await invoke("t3", "login")).json.error).toContain("Start T3");
  expect(await Bun.file(credentialFile()).exists()).toBe(false);
});

test.each([200, 503])(
  "T3 revokes an unsaved credential or directs the user to revoke manually (HTTP %i)",
  async (code) => {
    using mock = await fakeMcp();
    mock.blockSave = true;
    mock.revokeStatus = code;
    expect((await invoke("t3", "login")).json.error).toContain(
      code === 200 ? "state permissions" : "Revoke smart-router",
    );
    expect(mock.requests.at(-1)?.path).toBe("/oauth/mcp/revoke");
  },
);

test("the MCP transport rejects raw thread ids and unclaimed requests even with a valid sign-in", async () => {
  using mock = await fakeMcp();
  expect((await invoke("t3", "login")).exitCode).toBe(0);
  await attachT3Session(session.handle, TEST_T3_THREAD_ID);
  for (const target of [TEST_T3_THREAD_ID, session.handle])
    await expect(
      sendT3Steer(target, "redirect", "steer", "unclaimed"),
    ).rejects.toThrow();
  expect(mock.requests.some((request) => request.path === "/mcp")).toBe(false);
});
