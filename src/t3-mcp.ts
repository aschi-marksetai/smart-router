import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, open, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isMissingFile, record } from "./files.ts";
import { stateDir } from "./paths.ts";
import { t3Command, t3SteerDigest } from "./t3.ts";
import {
  HANDLE_PATTERN,
  loadSession,
  withSessionsLock,
  type T3SteerMode,
} from "./sessions.ts";

const CLIENT = "smart-router";
const REDIRECT = "http://127.0.0.1:1/smart-router-callback";
const SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "source-control:write",
];
const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 15_000;
const EXPIRY_WARNING_MS = 5 * 24 * 60 * 60 * 1000;
const AUTH_LOCK = ".t3-oauth.lock";
const PRIVATE_MODE = 0o600;
const LOGIN = "run smart-router t3 login";
const UNREACHABLE =
  "Cannot reach T3. Start T3 Code and check t3 mcp url before retrying.";
const INVALID =
  "Invalid T3 response. Check T3 Code and smart-router t3 status.";
const credentialPath = () => join(stateDir(), "t3-oauth");

type Credential = { origin: string; token: string; expiresAt: number };

function endpoint(value: unknown) {
  const url = typeof value === "string" && URL.parse(value);
  if (
    !url ||
    value !== url.origin + "/mcp" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error(
      "T3 requires an HTTPS or loopback MCP URL. Check t3 mcp url.",
    );
  return url.origin;
}

function parse(value: string) {
  try {
    const data = record(JSON.parse(value));
    if (data) return data;
  } catch {}
  throw new Error(INVALID);
}

async function credential(): Promise<Credential | undefined> {
  const file = await open(
    credentialPath(),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error) => {
    if (!isMissingFile(error))
      throw new Error(
        "Cannot open private T3 credential. Check smart-router state permissions.",
      );
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o777) !== PRIVATE_MODE ||
      info.uid !== process.getuid?.()
    )
      throw new Error(
        "T3 credential must be owned by you with mode 0600. Check smart-router state permissions.",
      );
    const { origin, token, expiresAt } = parse(await file.readFile("utf8"));
    if (
      typeof origin !== "string" ||
      typeof token !== "string" ||
      !token ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(new Date(expiresAt).getTime())
    )
      throw new Error(
        "Invalid T3 credential. Revoke it in T3 and remove the local t3-oauth file.",
      );
    return { origin: endpoint(origin + "/mcp"), token, expiresAt };
  } finally {
    await file.close();
  }
}

function status(saved?: Credential) {
  if (!saved) return { signedIn: false, warning: LOGIN };
  const remaining = saved.expiresAt - Date.now();
  return {
    signedIn: remaining > 0,
    expiresAt: new Date(saved.expiresAt).toISOString(),
    warning:
      remaining <= EXPIRY_WARNING_MS
        ? `T3 sign-in ${remaining <= 0 ? "expired" : "expires soon"}. Run smart-router t3 logout, then ${LOGIN}.`
        : undefined,
  };
}

export async function t3Status() {
  return status(await credential());
}

function unreachable(): never {
  throw new Error(UNREACHABLE);
}

async function request(
  origin: string,
  path: string,
  body?: string | URLSearchParams,
  headers: Record<string, string> = {},
) {
  const response = await fetch(origin + path, {
    method: body === undefined ? "DELETE" : "POST",
    headers: {
      ...(typeof body === "string"
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(unreachable);
  if (!response.ok) {
    if (path === "/mcp" && [401, 403].includes(response.status))
      throw new Error(
        `T3 rejected the sign-in. Run smart-router t3 logout, then ${LOGIN}.`,
      );
    throw new Error(
      `T3 ${path} failed (HTTP ${response.status}). Check T3 Code and retry.`,
    );
  }
  return response;
}

async function oauth(origin: string, action: string, data: object) {
  const response = await request(
    origin,
    "/oauth/mcp/" + action,
    data instanceof URLSearchParams ? data : JSON.stringify(data),
  );
  return parse(await response.text().catch(unreachable));
}

export function t3Login() {
  return withSessionsLock(login, undefined, AUTH_LOCK);
}

async function login() {
  await mkdir(stateDir(), { recursive: true, mode: 0o700 });
  for (
    let dir = await realpath(stateDir());
    dirname(dir) !== dir;
    dir = dirname(dir)
  ) {
    if (existsSync(join(dir, ".git")))
      throw new Error(
        "Set SMART_ROUTER_STATE_DIR outside any repository before signing in.",
      );
  }
  const prior = await credential();
  if (prior && prior.expiresAt > Date.now())
    throw new Error("Run smart-router t3 logout before signing in again.");
  const origin = endpoint(
    parse(await t3Command(["mcp", "url", "--json"]).catch(unreachable)).url,
  );
  const { client_id } = await oauth(origin, "register", {
    client_name: CLIENT,
    redirect_uris: [REDIRECT],
  });
  if (typeof client_id !== "string" || !client_id) throw new Error(INVALID);
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const resource = origin + "/mcp";
  const client = { client_id, redirect_uri: REDIRECT, resource };
  const pairing = await t3Command([
    "auth",
    "pairing",
    "create",
    ...SCOPES.flatMap((scope) => ["--scope", scope]),
    "--ttl",
    "2m",
    "--label",
    CLIENT,
    "--json",
  ]).catch(() => {
    throw new Error(
      "Could not create a T3 pairing code. Check t3 auth pairing create permissions.",
    );
  });
  const { credential: code } = parse(pairing);
  if (typeof code !== "string" || !code) throw new Error(INVALID);
  const { redirectTo } = await oauth(origin, "decision", {
    authorization: {
      ...client,
      response_type: "code",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
    },
    decision: { _tag: "pairing-code", access: "full-access", code },
  });
  const back = typeof redirectTo === "string" && URL.parse(redirectTo);
  if (
    !back ||
    back.origin + back.pathname !== REDIRECT ||
    back.searchParams.get("state") !== state ||
    back.searchParams.get("iss") !== origin ||
    !back.searchParams.get("code")
  )
    throw new Error("T3 sign-in failed. Check OAuth approval and retry.");
  const { access_token: token, expires_in } = await oauth(
    origin,
    "token",
    new URLSearchParams({
      ...client,
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
    }),
  );
  if (
    typeof token !== "string" ||
    !token ||
    typeof expires_in !== "number" ||
    expires_in <= 0
  )
    throw new Error(INVALID);
  const saved = { origin, token, expiresAt: Date.now() + expires_in * 1000 };
  try {
    if (prior) await unlink(credentialPath());
    await writeFile(credentialPath(), JSON.stringify(saved), {
      mode: PRIVATE_MODE,
      flag: "wx",
    });
  } catch {
    await revoke(saved).catch(() => {
      throw new Error(
        "Could not save or revoke the new sign-in. Revoke smart-router in T3 Settings → Sharing & access.",
      );
    });
    throw new Error(
      "Could not save the T3 sign-in. Check smart-router state permissions.",
    );
  }
  return status(saved);
}

async function revoke(saved: Credential) {
  await request(
    saved.origin,
    "/oauth/mcp/revoke",
    new URLSearchParams({ token: saved.token }),
  );
}

export function t3Logout() {
  return withSessionsLock(logout, undefined, AUTH_LOCK);
}

async function logout() {
  const saved = await credential();
  if (saved) {
    if (saved.expiresAt > Date.now()) await revoke(saved);
    await unlink(credentialPath());
  }
  return { signedIn: false };
}

export async function sendT3Steer(
  handle: string,
  message: string,
  mode: T3SteerMode,
  clientRequestId: string,
) {
  if (!HANDLE_PATTERN.test(handle))
    throw new Error("Expected a smart-router session handle");
  const session = await loadSession(handle);
  const threadId = session.t3ThreadId;
  if (session.handle !== handle || session.runner !== "t3" || !threadId)
    throw new Error("Attach a T3 launch before steering.");
  const pending =
    session.t3PendingSteers?.[t3SteerDigest(threadId, mode, message)];
  if (pending?.clientRequestId !== clientRequestId || pending.mode !== mode)
    throw new Error(
      "No matching pending T3 steer. Check smart-router status " + handle,
    );
  const saved = await credential();
  if (!saved || saved.expiresAt <= Date.now())
    throw new Error(status(saved).warning);
  const { origin } = saved;
  const headers: Record<string, string> = {
    authorization: "Bearer " + saved.token,
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL,
  };
  const sessionHeader = "mcp-session-id";
  async function rpc(method: string, id?: number, params?: object) {
    const response = await request(
      origin,
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      headers,
    );
    const sessionId = response.headers.get(sessionHeader);
    if (sessionId) headers[sessionHeader] = sessionId;
    if (!id) return;
    const body = await response.text().catch(unreachable);
    const replies = response.headers
      .get("content-type")
      ?.includes("text/event-stream")
      ? body
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => parse(line.slice(5)))
      : [parse(body)];
    const reply = replies.find((item) => item.id === id);
    const result = record(reply?.result);
    if (reply?.error || result?.isError)
      throw new Error(
        "T3 refused the request. Check the running turn and permissions in T3.",
      );
    if (!result) throw new Error(INVALID);
    return result;
  }
  try {
    await rpc("initialize", 1, {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: CLIENT, version: "1" },
    });
    await rpc("notifications/initialized");
    const result = await rpc("tools/call", 2, {
      name: "t3_thread_send",
      arguments: { threadId, message, mode, clientRequestId },
    });
    const data = record(result?.structuredContent);
    if (
      data?.threadId !== threadId ||
      typeof data.runId !== "string" ||
      !data.runId
    )
      throw new Error(INVALID);
    return { runId: data.runId, delivery: data.delivery };
  } finally {
    if (headers[sessionHeader])
      await request(saved.origin, "/mcp", undefined, headers).catch(() => {});
  }
}
