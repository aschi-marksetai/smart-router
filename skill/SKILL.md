---
name: smart-router
description: Delegate a task to whichever coding-agent harness and model fits it best, then keep talking to that session by handle.
---

# smart-router

Use this when you delegate work; inside T3 Code, follow the section below. It picks the harness and model from the user's routing preferences and current quota, runs the task, and hands back a session you can continue.

## Routing provider

Routing uses the shared CLI configuration for every harness, including Codex. To call OpenAI directly, set `jev` to `{ "provider": "openai", "zdr": true }` and export `OPENAI_API_KEY` in the CLI environment. `jev.apiKeyEnv` overrides the variable; `jev.model` defaults to `gpt-6-luna` (no dated snapshot currently documented). The [Decisions API](https://developers.openai.com/api/docs/guides/decisions) adapter preserves the existing route and record fields. With `zdr`, prompt caching is disabled; true zero data retention requires an eligible OpenAI organization setting. Run `smart-router doctor` to check the key and retention note.

## Inside T3 Code

When T3's `delegate_task` is available, use it instead of `spawn`:

1. Run `smart-router route "<task>" --launch --cwd <repo>` (routing flags still apply).
2. Call `orchestrator_capabilities` once per thread to discover provider instance IDs for Claude/Codex and each model's option names.
3. Call `delegate_task` with `target.providerInstanceId` for `launch.harness`, `target.model` = `launch.model`, the effort entry in `target.options` = `launch.effort`, `task` = `launch.prompt`, and a short title. Request full-access runtime when `launch.sandbox` requires network (`+network`) or full access (`danger-full-access`); children cannot exceed the parent's permissions.

4. Read `launch.handle`, then run `smart-router attach <handle> --t3-thread <childThreadId>` after delegation. The launch is registered after prompt construction succeeds and removed after 15 minutes if not attached.

To retry a T3 child, run `smart-router retry <handle> --launch` (add `--up` to escalate), call `delegate_task` with the returned `launch` exactly as in step 3, then `attach` the new handle. `attach` records a warning on the route when the thread runs a different model than the pick, so pass `launch.model` through unchanged.

Use `status`, `sessions`, `wait`, `send` and `wake` by handle. T3 sends queue without interrupting a busy child. `stop` cancels pending wakes but cannot stop the thread: stop it in T3. The `/sr` All view marks these rows T3. Routine polling reads no messages; settled `status` and `wait` cache the final reply. T3 stuck flags use `updatedAt` silence alone because CPU is unavailable. The CLI defaults to `~/.t3/bin/t3`; override with `SMART_ROUTER_T3_CLI`.

Follow up on an attached T3 child by handle, including Codex children. Use `smart-router steer <handle> "<message>"` to redirect a running turn or add `--interrupt` to interrupt and restart it. Use `smart-router send <handle> "<message>"` for a queued follow-up. Continue tracking the same handle with `status` or `wait`.

Only the user should run `smart-router t3 login`. It grants Full access for 30 days. Check local expiry with `smart-router t3 status`. The user can revoke with `smart-router t3 logout`. If steering fails, report the error and next step. Never silently queue instead. For uncertain delivery, inspect the thread before retrying the identical command with the same sign-in.

## Delegate

```sh
smart-router spawn "<full task prompt>" --cwd <repo path>
```

Always pass `--cwd` so the delegate works in the right repo. Blocks until the delegate finishes its turn. Stdout is JSON: read `result` for the delegate's final message, `handle` to continue, and `route.pick` plus `route.reason` to tell the user what ran.

For Codex, the sandbox is chosen from the task; pass `--sandbox <policy>` to override it.

Codex `workspace-write` adds SwiftPM/Clang cache roots for Swift/Xcode markers up to the Git root, plus DerivedData for Xcode. `spawn.codexExtraWritableRoots` (default `[]`) adds other toolchain roots and expands `~`. The appended toolchain note directs SwiftPM commands to use `--disable-sandbox` and `xcodebuild` to use both `-IDEPackageSupportDisableManifestSandbox=YES` and `OTHER_SWIFT_FLAGS='$(inherited) -disable-sandbox'` for Swift packages and macro plugins. The manifest flag alone does not disable the compiler's macro plugin sandbox. iOS Simulator, simctl, XCUITest, UI-test execution and WebKit/WKWebView tests need full access: Codex 0.159.0 blocks CoreSimulator service access even with its directory writable, and WebKit content rule-list compilation fails even with `swift test --disable-sandbox`. `autoSandbox` selects full access when `allowFullAccess` is enabled and Jev's score exceeds 0.5. Codex 0.159.0 has no standalone loopback-only workspace-write setting; opt into `spawn.codexLocalhostNeedsNetwork: true` (default `false`) for localhost tests, allowing general outbound networking too. These additions apply only to `workspace-write`.

For repos with effective `commit.gpgsign=true`, Codex `workspace-write` prompts on spawn and resume tell the delegate to stage changes and report `commit not signed: needs overseer`; never use `--no-gpg-sign` or change Git config to disable signing. Codex 0.159.0's Seatbelt blocks the gpg-agent socket even with `~/.gnupg` writable (`IPC connect call failed`, verified with the agent running). Signed commits need `--sandbox danger-full-access` or an overseer commit.

Every prompt states what done looks like and where to stop, for example "Done when `bun test` passes and the endpoint returns paginated results; stop there, do not refactor callers." Some models are configured to refuse a prompt without one, and the refusal tells you to add it and call again. Task-independent operating rules for the chosen model are appended automatically from the user's guardrails file, so do not repeat those.

Unless `--no-guardrails` is set, the delegate also receives a context section with its handle and depth, the maximum-depth rule, and guidance to avoid commands on itself or an ancestor. It explains that a shell yield is not completion and recommends detached helpers with `smart-router wait <child> --timeout 90`.

Codex results require a completed final turn; Claude error result events fail the session. `wait --timeout` exits 124 while the delegate is running, and `status` reports `outcome` while remaining informational for failed or stopped sessions.

Pass repeatable `--mcp-config <file>` with Claude-format MCP JSON and optional `--strict-mcp-config` on spawn or send; paths and strict mode persist for follow-ups (Claude and Codex; pi ignores them).

Optional flags:

- `--hint "<text>"` adds context for the routing decision, such as "needs a browser" or "bulk mechanical work".
- `--browser` enables Claude in Chrome for browser work and persists on `send`.
- `--confidential` drops the models the user excluded for confidential work, for routed picks and for pins.
- `--model harness:model --effort <level>` skips routing and picks directly; some setups disable it. Do not pin to get around quota: limits and the pace tilt are enforced in code, and a pin that works against the balance runs with a warning that is recorded and counted. To stay on one harness, pass `--model <harness>:auto` and let the router choose within it.
- `--no-guardrails` skips the appended operating rules when the prompt already carries its own.
- `--result-limit <chars>` bounds returned result text while retaining the full result in the session.
- `--label "<group>:<name>"` and `--phase "<name>"` (one line, at most 80 characters) name the delegation in Claude Code's `/sr` pane, which groups rows by phase and shows each one's model, effort, status and elapsed time. Pass `--label` on every spawn run in the background: the live card under that spawn call finds its session by label, and an unlabeled background spawn gets no card.

Use `spawn --events` or `send --events` for normalized JSONL progress ending in one result or error event. Use `logs <handle> --follow --events` to follow normalized progress from a detached session, optionally starting with `--tail N` raw lines.

## Balance and escalation

The router enforces quota itself. A pool or model window at its cutoff is excluded, and each candidate is weighted by how far its pool is ahead of or behind its weekly pace, so the pick can differ from the model you expected. `route.reason` says why; relay it with `route.pick`, and relay any `route.warnings`.

- **Escalate with `smart-router retry <handle> --up --note "<what was wrong>"`**, not by spawning again with `--model` one rung up. It reruns the saved prompt on a stronger model or a higher effort, tells the router what the last attempt did, and links the two sessions. Without `--up` it reruns on whatever the router now picks. Spawn's flags apply (`--detach`, `--label`, `--cwd`). A retry keeps the original's confinement, tool limits, permission mode and sandbox, and your flags can only tighten them; with `--up`, an `--effort` on the same model must be higher than before.
- **Rate every delegate once you have judged its result:** `smart-router rate <handle> good` or `bad --note "<why>"`. Ratings are the only quality signal the router's statistics get.
- **Check balance with `smart-router stats`** (`--window current` for this quota week): each pool's share of sessions and cost against its pace, how often picks were pinned or fell back, per-model failure and retry rates, and its share of measured list spend. Check cost coverage: missing costs are unknown, and incomplete spend shares are lower bounds. T3 status refreshes backfill local transcript usage.

When a pool is over pace and another has reserve, native subagents (Claude Code's Agent tool, Codex's `spawn_agent`) are denied by a hook with a message telling you to delegate through smart-router instead. Do that; do not look for another way to start the subagent.

## Router A/B test

An optional top-level `challenger` in `config.json` accepts the full `jev` shape plus a probability: `{"provider":"openrouter","model":"openai/gpt-6-luna-decisions-20261006","zdr":true,"share":0.5}`. Provider accepts `typesafe`, `openrouter` or `openai`. All four fields are required; optional `apiKeyEnv` names a custom key variable. Share is in [0, 1]; absent or 0 keeps first routes on the incumbent, and 1 selects the challenger. A challenger must keep ZDR enabled when `jev.zdr` is true.

Spawn, `route`, and `route --launch` assign an arm using the same routing client. Relay `route.reason`, which identifies the router. Retry, `--up`, T3 launch/attach and refusal reruns keep the saved arm and router config. Challenger errors fall back to the incumbent and exclude the affected chain from outcome comparisons; subsequent retries keep using the incumbent. Concrete model pins skip assignment.

`stats` (also `--json`) reports per-arm sample sizes, default-model and lower-effort/cheaper-tier pick shares, ratings, failures, retry-up rate, refusals, delegated cost, router latency p50/p95, reported router cost and challenger errors. Costs include coverage counts. At least 30 settled sessions per arm are needed for a sufficient sample; no winner is inferred. Keep rating outcomes as usual. OpenClaw and the Claude plugin display the shared reason without adapter changes; quota pool balance is unaffected.

### Downshift experiment

`rules.experiments.downshift` is the probability of a cheaper eligible first route (default 0; 0 or 1 pins it). Eligibility requires policy routing, a single pick, no role minimum tier, usable judgments with taste below 0.5, browser need below 0.5, and a priced cheaper target. Pins, routing fallback, refusal fallback, retries, sends and panels are ineligible. The target has the highest Jev probability among candidates passing all original filters, including hard quota limits, with a strictly lower list output-token price. Effort is the original pick's effort clamped to the target's supported efforts.

Relay the shared reason identifying the downshift. Judge and rate the result normally; if it misses, use `retry --up`. That restores the original `from` model at its saved effort without another Jev call. Existing restrictions still apply; recovery errors if the control is unavailable or violates current constraints or hard limits. Conflicting explicit effort is rejected. Retries retain the arm and never downshift again. `experiments.downshift` records on/off; `downshift` stores eligibility, `from`, hypothetical `to` (both with effort), and any skipped reason. Eligible controls also record their hypothetical target.

`stats` and `stats --json` report downshifted versus eligible controls: n, settled, ratings, failures, retry-up rate, follow-up sends, and median/mean measured list cost with coverage, by pair and difficulty. Pair outcome lines require 30 settled sessions in each arm; smaller pairs show counts and insufficient. No winner is inferred. Retries are not new samples. With `outcomeFeedback` on, the same 14-day feedback includes pairs with at least 10 settled downshifted runs, within a 2,000-character budget. Unknown costs and unrated runs remain unknown.

## Continue

```sh
smart-router send <handle> "<follow-up message>"
```

Resumes the same session with its full context. Stdout is JSON with `result`.
Pass `--wait-for-slot <seconds>` to wait for capacity while preserving the handle and session ID. Seconds must be finite and non-negative; a capacity timeout exits 3 without launching the resume.

## Long tasks

Killing your own wait, status or shell never stops a detached delegate; use `smart-router stop <handle>` (or steer) and run `smart-router sessions` to find ones you no longer need. Foreground spawns stop when you interrupt them.

Use `smart-router spawn "<task>" --cwd <repo path> --detach` for work that should outlive this command. Claude Code parents should run `smart-router wait <handle>` as a background task. For bounded waits, pass `--timeout 90`; a timeout means the delegate or a wake is still pending. Do not wait on, stop, send to or steer your own handle or an ancestor. A shell command returning early is a yield, not completion. Stopped or failed waits exit 1 with the last message and action when available. Use `smart-router logs <handle> --tail 50`; use `smart-router stop <handle>` to end a child delegate.
Use `smart-router steer <handle> "<message>"` to redirect a running delegate, detached or foreground. Claude delegates take the message mid-turn, or with `--interrupt` stop the current step first. Codex delegates are always interrupted: the run is stopped and resumed with the message, so any step in progress is lost, and the output is the resumed turn's result.
Exit code 3 with `error: "capacity"` means the configured concurrency or depth cap was reached. Add `--wait-for-slot <seconds>` on spawn or send to opt into waiting for a running slot; depth-limited delegates must do the work themselves. `running` lists only the caller's blockers; `otherOwnersRunning` counts other owners' running sessions. If only other sessions hold the global slots, retry later or use `--wait-for-slot`.

Use `smart-router sessions` to list your sessions (`--all` includes other owners), `rm <handle>` to remove one, or `prune --older-than <days>` for finished sessions.

## Inspect

`smart-router route "<prompt>"` shows the decision without running anything, as the full route record: Jev's probabilities, the pace weights, every excluded candidate with its reason, and the shadow picks of the other policies. `smart-router doctor` lists the harnesses and candidate models the router can see, and `smart-router quota` shows each pool's usage, its pace gap (positive is reserve) and any model-specific windows. If either reports no candidates, ask the user to run `smart-router init`.

Reset inventories show counts, next expiry, coverage and observation time. `adjustedPaceGap` is the weekly gap used by routing, the guard and stats; `resetAdjusted` marks a Codex weekly window shortened to the earliest usable reset expiry before refresh. The 95% cutoffs still apply. Claude shows its count and expiry text with coverage unknown and never changes the gap. Route summaries, guard decisions and stats warn at 90% weekly usage with a usable covering reset or within 24 hours of a usable reset’s expiry. The guard shows reset guidance only for the pool the subagent spends. Tell the user how many resets remain and the next expiry. Redemption is manual; smart-router never redeems, triggers or buys resets. OpenClaw and T3 launches carry the same reasons and warnings.

### Waiting for detached work

Codex delegates must run long work in the foreground: background processes are stopped when the command that started them ends.

Run `smart-router wake "$SMART_ROUTER_HANDLE" --after-pid <pid>` before ending a delegate turn that started detached work. The watcher makes no model calls while waiting, then sends a follow-up once the process exits and the current turn ends. Use `--message "<text>"` to customize it; `smart-router wake <handle> --cancel [<wake-id>]` cancels pending wakes. Status includes each wake's state. A crash during delivery is reported as failed with an uncertain outcome and is never blindly resent.

`smart-router wait <handle>... [--timeout <seconds>]` waits until all listed sessions are no longer running and have no pending or sending wakes. It prints the result and resume command (an array for multiple handles), exits 0 for successful results, 1 for failed or stopped sessions, 2 when a T3 thread needs an answer, or 124 on timeout. Claude Code parents should run this as a background task when they need notification that a delegate has really finished, including turns started by wakes.

`status`, `sessions` and `/sr` show pending wakes and a separate stuck flag. Running sessions are flagged only after at least 30 minutes of log silence with unchanged process-tree CPU for at least 30 minutes; CPU progress clears the flag. Runtime alone never flags a session.

T3 threads waiting for an answer report `needsInput: true`; `wait` exits 2 so the parent can answer in T3.

## Native pstack routing

When a pstack skill asks for a model, effort, panel, N seats, worker, explorer, cloud agent or another vendor's reviewer, call smart-router once with the matching `--role`. For N swarm workers, route once with `--role swarm-worker` and run N workers on that one pick. Use `--seats` only for panels and multi-model races. Ignore pstack's named-model defaults and pstack-models files. A cloud agent maps to `swarm-worker` with worktree isolation: the caller launches that worker on its available execution surface; smart-router does not provision cloud infrastructure.

{{ROLE_DEFAULTS}}

Panel counts come from arena Phase A and interrogate's adoption of that panel. The caller runs the returned seats. Explicit flags replace the matching role defaults, including lists: `--exclude-vendor` replaces automatic caller-vendor exclusion, `--effort` below the floor wins, and `--hint` replaces the role hint. A role floor raises the routed effort within the model's supported efforts.

Routing flags on `route`, `route --launch` and `spawn`:

- `--role <role>` applies the table above.
- `--exclude-vendor <vendor>` is repeatable. Vendors are model providers, such as anthropic and openai, independent of harness.
- `--distinct-from <harness:model>` is repeatable and excludes the corresponding identity under `--distinct-by model|family|vendor` (default family). Family is a catalog field; Fable and Opus are different families from the same vendor.
- `--effort <effort>` explicitly chooses supported effort.
- `--seats N` on route and route --launch returns `{ picks, requested, returned, warnings }`. Each pick has its own reason and effort; with --launch each also has a registered handle and launch block. A short panel returns a shortfall warning. Spawn rejects explicit --seats and reports when a role's panel default is reduced to one worker.
- `--isolation worktree` and `--base <ref>` on route --launch pass through to each launch block. Pass `launch.isolation` to delegate_task's isolation and use `launch.base` as the requested base on execution surfaces that support it. T3 delegate_task does not expose a base-ref field: do not silently discard a requested base; report that limitation before launching.

Use `smart-router route "<task>" --role arena-runner --seats 3 --launch --cwd <repo>` for a panel, then run each pick's launch and attach its own handle. On spawn, worktree roles use the existing --worktree support; unsupported harness/confinement combinations emit warnings. Read-only launches carry the existing read-only sandbox or Claude plan permission mode; a caller whose T3 surface cannot enforce plan mode must report that limitation rather than launch a writing explorer.

Cross-judge and second-opinion resolve the caller from the session named by SMART_ROUTER_HANDLE, then a saved session whose t3ThreadId matches T3CODE_THREAD_ID, then fall back to unambiguous Claude Code or Codex environment markers. If detection is unavailable or ambiguous, supply `--exclude-vendor` explicitly. Constraints and their flag/role/default sources are included in the route JSON and saved with the session; retries and provider-refusal fallback retain them.

### Arena runners and independent judge

Arena-runner and interrogate-reviewer default to family-distinct panels that spread across vendors: each later seat uses an unused vendor while an eligible candidate remains there, then reuses vendors. Spread overrides pace balance, while exhausted pools, model windows, exclusions, distinctness, effort floors and tier floors still apply. Warnings report a pace override or a panel limited to one vendor. Explicit --distinct-by replaces the role's vendor-spread default; its source is recorded.

Arena-runner, interrogate-reviewer, cross-judge and second-opinion require model tier 2 or higher. Tier 1 haiku/luna models and models without a tier are excluded; sonnet/terra and stronger models remain eligible. An explicit --model pin overrides the tier floor, without overriding other routing constraints.

On the judge route, pass --distinct-from for every runner pick so the judge cannot score its own model's candidate. Keep the default family distinction to exclude the runners' model lines too. For example, if the seats route returns codex:gpt-6.1-terra, codex:gpt-6.2-sol and claude:claude-sonnet-5-6:

```sh
smart-router route "Produce the arena candidates; stop when verified" --role arena-runner --seats 3 --launch --cwd "$PWD"
smart-router route "Judge all arena candidates; stop after scoring" --role cross-judge --launch --cwd "$PWD" --distinct-from codex:gpt-6.1-terra --distinct-from codex:gpt-6.2-sol --distinct-from claude:claude-sonnet-5-6
```

Use the actual runner harness:model picks in the second command. If no independent judge survives, report that constraint instead of reusing a runner family.
