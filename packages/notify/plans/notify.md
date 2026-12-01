# Notify
**The Job** — A pi extension that pings the user's phone (Telegram, or any service via a shell command) when an agent run finishes, armed on demand with `/notify`.
**The Why** — Users walk away from long runs and have to keep checking back; without a ping, finished or blocked runs sit idle unnoticed.
**The Guardrail** — Off by default; never sends anything unless armed in the current session or the user asked for a notification on a condition (in /notify or in a prompt). Never sends prompt or code content off the machine; the only free text is a short reason the agent writes when the user asked to be notified on a condition. Sending never blocks or slows the session.
**Done means** — `/notify` armed, a run finishes, a Telegram message arrives on the phone; unarmed runs send nothing.

## Decisions
- **Build mode** — Orchestrator; worker `velocirouter/gpt-6-astra` at `medium` effort; fresh reviewer `velocirouter/gpt-6-astra` at `high` effort each round
- **Where does it live?** — New workspace package `packages/notify`, registered in root `package.json` `pi.extensions`, same layout as `packages/footer` `research`
- **Connectors** — Two: `telegram` (built-in HTTP call) and `command` (runs a shell command with `PI_NOTIFY_TEXT` in env; covers Slack/ntfy/apprise/etc.). No per-service connectors beyond these.
- **Config location** — `~/.pi/agent/pi-notify/config.json` via `getAgentDir()`, like model-plus `research`
- **Config shape** — `{ onPrompt, nerdFont, connectors: [{ type: "telegram", botToken, chatId } | { type: "command", run }] }`; all connectors fire on each ping
- **Secrets** — String values of the form `"$VAR"` resolve from env
- **Arming** — Off by default, per session, never persisted; resets to off on any `session_start` (new/resume/fork). Amended: `/notify` opens a menu (After every reply / After the next reply only / Off, the `onPrompt` toggle, No condition / Specific condition… (session-only text the agent sees as one system-prompt line from the next prompt while armed; it adds a ping and keeps the end-of-reply ping; a one-shot fire clears it; Off and reset clear it), test, setup), each section explained in place, choices staged until Save and close (Esc/Discard changes nothing); Notify and Setup are tabs of one dialog with one shared Save; the condition is typed inline in its row, cursor on After the next reply only; `/notify once` = next run only, `/notify on` = every run, `/notify off` = disarm. Each choice confirms in one sentence when it fires. Status reads `next reply` / `every reply`. Amended again after UI feedback: the Notify tab is a radio picker (Off / After the next reply / After every reply, `●`/`○`) plus one Condition text row; each choice applies at once and the menu explains the final choice in one notice on close. Save and close is on the Setup tab only, which now holds the `onPrompt` and `summaries` checkboxes
- **TUI only** — Subagent children inherit parent extensions `research`, so the extension is inert unless `ctx.mode === "tui"`; `notify_me` is removed from active tools outside TUI, same as ask-user's `excludeOutsideTerminal`
- **Armed indicator** — `ctx.ui.setStatus("notify", ...)`; footer already renders extension statuses `research`. Shows 🔔 by default; user-requested follow-up: optional `nerdFont: true` config shows the Nerd Font bell (U+F0F3) instead, since font support cannot be detected. Outgoing messages keep standard emoji.
- **Ping on blocking prompt** — `onPrompt` config flag; uses `ui_prompt_start` (fires for any blocking extension UI prompt, e.g. ask-user) `research`. Only pings while an agent run is active (`agent_start` → `agent_settled`). Text is "waiting for input" — never the prompt `title`. Known gotcha: commands run immediately mid-run and the event has no source, so opening `/sessions`, `/subagents` or `/model-plus` during a run also pings; accepted since the user is at the keyboard
- **Settle detection** — `agent_before_settle` is not final (other extensions or queued messages can continue the run) and is skipped when cancellation happens before pre-settlement dispatch. Clear outcome on `agent_start` (fires per continuation too), record it on `agent_before_settle`, send on `agent_settled` only if the recorded outcome is `completed` / `error`. Same pattern as session-board. Amended with user approval: Escape during a pending asynchronous pre-settlement handler does not update the recorded outcome, and Pi exposes no final cancellation state at settlement; this narrow limitation is accepted without a code workaround.
- **Agent-callable `notify_me` tool** — Amended (was: not in v1). Tool arms one-shot, same as `/notify`, but leaves `/notify on` unchanged; user can say "notify me when you finish". Description restricts use to explicit user requests. Invalid config → tool returns error so agent tells user. Hidden outside TUI. Known gotcha: if the agent stops to ask a question, that settle consumes the ping. Amended: optional `reason` sends at once (capped at 120 characters, cleaned to one line) and consumes one-shot; for "notify me when X" the agent arms first as the fallback, then sends with a reason when X happens. The `/notify` menu suppresses the prompt ping while open
- **Message content** — Session name (if set) + cwd + outcome, e.g. `✅ fix-login · ~/src/app · done`. No prompt/reply text. Amended by #78: task summaries (on by default) send the agent's one-line summary or the error text instead of `done`/`error`
- **Aborted runs** — Normal aborts send no ping and keep one-shot armed for the next run. Accepted exception: Escape during a pending asynchronous pre-settlement handler can send the recorded completion/error notification and consume one-shot because Pi exposes no final cancellation state. Phase 2's README must document this limitation.
- **Send failures / missing config** — `/notify` with no valid config warns and stays off; failed send shows a UI warning per connector
- **Test command** — `/notify test` sends a test message through all connectors now
- **Config load timing** — Read on every `/notify` and every send; edits apply without `/reload`
- **One-shot vs prompt ping** — Prompt ping does not consume one-shot; one-shot disarms when a run settles with a recorded `completed` or `error` outcome, subject to the accepted pre-settlement cancellation limitation

## Progress
Phase 2 of 2 · 13/13 tasks · Both phases merged into `integrate/notify`: PR #20 and PR #22, each after two review rounds and green CI. Phase 2 had no actionable findings or review fixes. Final Demo passed by user confirmation: Telegram test delivery shown in a screenshot; user confirmed armed completion, unarmed silence, and agent-requested notification checks work. Final PR #23 targets `main`; user owns the merge.

Integration verification: merged updated `main` and reran `npm run check` (all 7 workspaces), `npm test` (149 tests), and `git diff --check`; all passed.

Phase 2 verification: `npm test -w packages/notify` passes (6 tests), including disposable command/env fixtures, literal shell metacharacters, nonzero exit, cancellation/timeout cleanup, tool arming/config errors/non-TUI exclusion, and active-run prompt privacy/one-shot settlement. `npm run check` passes all 7 workspaces; `env -u PI_SUBAGENT_TOKEN -u PI_SUBAGENT_TOOLS npm test` passes all 148 tests. `git diff --check` passes. Initial type checking found missing local dependencies (`tsc: not found`); `npm ci --ignore-scripts` installed them and checks then passed. No credentials or external services used. The manual agent/phone proof was deferred to the final Demo and is now user-confirmed.

Phase 1 verification: `npm test -w packages/notify` passes (5 tests); `npm run check` passes all 7 workspaces; `env -u PI_SUBAGENT_TOKEN -u PI_SUBAGENT_TOOLS npm test` passes all 147 tests. Plain `npm test` initially exceeded a 120-second timeout, then failed 5 subagent integration tests because this retained worker's inherited `PI_SUBAGENT_TOKEN` disables the subagent extension; clearing worker-only variables fixes the test environment.

Round 1 review: finding 1, “Abort during pre-settlement still sends and consumes one-shot” (Medium severity / Medium likelihood), consciously accepted by the user as a narrow Pi lifecycle limitation. No code workaround; locked decisions amended above. Round 2 found no new actionable issues. All automated checks passed again on the final phase commit before merge.

Unrelated dependency note: `npm audit --json` reports one existing high-severity `brace-expansion` dependency vulnerability under Pi; dependency versions are unchanged. The user's real-bot `pi -e ./packages/notify/src/index.ts` → `/notify test` delivery and final Demo are now user-confirmed.

### Phase 1 — Get a Telegram ping when an armed run finishes
User can `/notify`, walk away, and get a Telegram message when the run completes or errors.
- [x] Scaffold `@lwlee2608/pi-notify` package and register it in root `package.json` (packages/notify)
- [x] Load and validate config with `$VAR` env resolution (packages/notify/src/config.ts)
- [x] Send via Telegram connector with a timeout (packages/notify/src/connectors.ts)
- [x] Track armed state: once / on / off, normal abort keeps one-shot armed (accepted pre-settlement exception above), reset on session start (packages/notify/src/state.ts)
- [x] Format message from session name, cwd, outcome (packages/notify/src/message.ts)
- [x] Register `/notify` with `on`, `off`, `test`; refuse to arm on bad config; inert outside TUI (packages/notify/src/index.ts)
- [x] Track run outcome (clear on `agent_start`, record on `agent_before_settle`) and ping on `agent_settled` when armed; warn per failed connector (packages/notify/src/index.ts)
- [x] Show 🔔 status while armed (packages/notify/src/index.ts)
- [x] Test config, state, message, settle lifecycle, Telegram request with stubbed fetch (packages/notify/test)
**Verify:** `npm test -w packages/notify` passes (state incl. session reset, config, message, telegram tests; settle lifecycle: run continued after `agent_before_settle` pings once at `agent_settled`, normal aborted run pings nothing and keeps one-shot armed (accepted pre-settlement exception above)); user step (deferred to the final Demo with user approval; now confirmed): `pi -e ./packages/notify/src/index.ts` with a real bot config → `/notify test` delivers to phone

### Phase 2 — Ask the agent to notify you, reach any service, and get pinged when it waits on you
User can ask the agent "notify me when you finish", route pings to Slack/ntfy/apprise via a shell command, and gets a ping when ask-user blocks.
- [x] Register `notify_me` tool that arms one-shot exactly like `/notify`; remove from active tools outside TUI (packages/notify/src/index.ts)
- [x] Add `command` connector passing `PI_NOTIFY_TEXT` in env, with a timeout (packages/notify/src/connectors.ts)
- [x] Ping on `ui_prompt_start` when armed and `onPrompt` is set, without consuming one-shot (packages/notify/src/index.ts)
- [x] Write package README, document the accepted pre-settlement cancellation limitation, and add row/install line to root README (packages/notify/README.md, README.md)
**Verify:** `npm test -w packages/notify` with new tests: command connector writes `$PI_NOTIFY_TEXT` to a temp file; prompt event pings when armed + `onPrompt` during a run, does not ping outside a run, never includes the title, and one-shot still pings on settle; `notify_me` tool call arms one-shot, returns error on bad config, and is not active when mode is not `tui`. Manual: tell agent "notify me when done" → 🔔 appears, ping arrives on settle

## Demo
Result: user confirmed the checks work after showing the received Telegram test message. Live results are user-reported, not independently observed by the agent beyond that screenshot.

User runs, with their phone:
1. Create Telegram bot, write `~/.pi/agent/pi-notify/config.json` with a `telegram` connector
2. `/notify test` → message arrives
3. `/notify`, run a short prompt → done message arrives, 🔔 indicator clears
4. Run another prompt unarmed → nothing arrives
5. Ask the agent "implement X and notify me when you finish" → 🔔 appears, message arrives when the run ends

### Phase 3 — Answer ask-user questions from the phone
Amended: when ask-user opens one single-select question during an armed run with `onPrompt` on, the Telegram alert carries the question and one inline button per option; a tap answers the questionnaire in the terminal.
- **Bridge** — ask-user emits `ask-user:open` `{ question, options, answer(index) }` on `pi.events` before `ctx.ui.custom`, and `ask-user:close` with the same object when the tool ends. Notify takes the pending question on the next `ui_prompt_start` (fired in a microtask after `custom` starts). `answer` goes through the questionnaire's settle guard, so a tap and a terminal answer cannot both win. Old ask-user → plain alert; ask-user without notify → no listener.
- **Privacy** — user accepted sending the question text and option labels to Telegram under the existing `onPrompt` setting (README Privacy updated). Command connectors stay plain text.
- **Polling** — `getUpdates` every 2 s while the question is open, never setting `allowed_updates` (it persists and would break Find my chat). `callback_data` is `nonce:index`; a tap counts only with the matching nonce, message ID and chat. An offset is confirmed only past updates this poller has seen for 30 s, so other sessions on the same bot still see their taps. A webhook on the bot blocks taps.
- **Cleanup** — tap → `answerCallbackQuery` and edit to `✅ <label>`; terminal answer, cancel or session end → edit to `Closed in Pi.`
- **Known limits** — not confirmed with real Telegram yet: that `editMessageText` without `reply_markup` removes the buttons, and that two sessions polling one bot do not get 409. A used tap is never confirmed, and nothing is confirmed in the first 30 s, so a bot with more than 100 pending updates sees new taps late. A question that stays open for a long time can drop the "hi" message that Find my chat needs in another session. With a webhook or a permanent `getUpdates` error, the buttons show but taps do nothing, and Pi gives no warning. Subagents run as separate RPC processes, so they do not share the bus.

**Demo (user, with phone):**
1. Turn on **Notify on mid-task questions** and run `/notify on`. Ask Pi to ask one single-choice question. The buttons arrive, a tap answers in the terminal, the run continues, and the message shows `✅ <label>`.
2. Do it again and answer in the terminal. The message changes to `Closed in Pi.`
3. Ask a question with two parts. The plain alert arrives, with no buttons.
4. Run two sessions on one bot. Each gets its own tap.
