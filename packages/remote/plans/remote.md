# Pi Remote

**The Job** — Control live Pi terminals from a mobile web app through a hosted relay.

**The Why** — The user wants to continue work away from the desk without a trip back to the terminal.

**The Guardrail** — Only explicitly shared terminals are accessible. The original Pi process owns the conversation and stays usable at the desk. Neither the relay nor a GitHub login alone can authorize a Pi command.

**Done means** — On a phone, choose a shared session, read live replies, send a prompt, steer and stop a run, and answer Ask User questions when installed. The terminal shows the same conversation.

## Decisions

- **Interview depth** — Key decisions only.
- **Build mode** — Orchestrator. Workers and reviewers: `velocirouter/gpt-6.3-astra`, high effort.
- **Plan location** — `packages/remote/plans/remote.md`.
- **Clients** — Install the mobile web app (PWA) on the home screen before pairing. Native iOS and Android later.
- **Service** — Multi-user hosted relay open to anyone with a GitHub account. Isolate accounts, limit abuse and encrypt content end to end.
- **Device access** — Scan a QR code or enter a one-time code inside the installed app. Confirm the match at the computer. Pairing persists across restarts until local revocation or loss of device keys. Lost keys require a new pairing, never just a login.
- **Lost phone** — Revoke from any Pi terminal on that computer. Remote revocation is deferred. Until revoked, a paired phone can read explicitly shared sessions, even after control expires.
- **Ask User** — Optional. Support standard questions, including batches, multiple selections and custom answers. Preserve Telegram support.
- **Rollout** — Local proof and self-host instructions only. The user deploys later.
- **Delivery** — Five slices. Verify read-only chat before remote controls.
- **Host** — One local helper per OS user on macOS and Linux. Use private local IPC and outbound secure WebSockets. `/remote` shares only the current interactive session until unshare, reload, switch or exit. No dependency on Session Board. `agent`
- **Trust** — Require the same GitHub identity and an expiring, single-use invitation. Bind local confirmation to both device keys. Use established authenticated end-to-end encryption libraries. Trust the separate web app origin and the code it serves, not the relay. The relay sees routing metadata, never plaintext session names, messages or commands.
- **Scope** — Recent user and assistant text and live tool status. No raw tool output, push alerts, session creation, arbitrary terminal input or other extension dialogs. Version the client protocol for future native apps. `agent`
- **Consent** — Start read-only. Local approval grants one phone control of one live share for 12 hours at most. Only fresh local approval can renew it. Reconnect never resets expiry. Unshare, logout, account change or revocation ends the grant. Bind pairings to the account and computer.

## Progress

Active: complete · 14/14 tasks

### Slice 1 — Sign in and see the right computers

The phone and computer sign in to the same service. Each account sees only its own online computers, not session data.

**Blocked by:** none

- [x] Add the Pi Remote workspace, local helper and a terminal sign-in flow with an explicit logout (packages/remote).
- [x] Add GitHub sign-in, isolated presence and limits on unauthenticated traffic, connection counts and message volume to the relay (packages/remote).
- [x] Show account and computer presence in the mobile web app. Supply a local identity provider fixture that cannot activate in production (packages/remote).

**Verify:** Use the local fixture with accounts A and B. Sign in a computer as A. Only A sees its presence. B cannot access it directly. Logout removes it. An over-limit client cannot disrupt the other account. Start the production build with the fixture enabled. It must refuse to start.

### Slice 2 — Pair a phone and select shared terminals

A trusted phone can see the names and status of shared terminals. Another browser with the same login cannot.

**Blocked by:** 1

- [x] Add home-screen installation, in-app QR and rate-limited code pairing, protected device keys and local revocation. Reject expired, reused or mismatched approvals (packages/remote).
- [x] Add `/remote` share and unshare controls, a persistent terminal indicator and an encrypted mobile session list. Bind each share to one live terminal instance (packages/remote).
- [x] Remove stale shares on lifecycle changes and helper loss. Cut access immediately on revocation, including active connections (packages/remote).

**Verify:** Use two local clients with the same account. Simulate a relay that substitutes a device key. Pairing must fail. Pair one client normally, restart it and confirm it stays paired. Clear its keys and confirm it cannot recover access by login alone. Pair it again. Share two Pi terminals in turn. Only the paired browser sees each shared name. Inspect decoded relay frames and logs for a unique name; it must be absent. Switch one terminal to a different session and revoke from the other. Neither the replacement nor a reconnect after revocation exposes a session.

### Slice 3 — Follow a live conversation

The phone can read the same conversation as the desktop without control access.

**Blocked by:** 2

- [x] Show recent active-branch chat, streamed replies and tool status. Recover live state after background or disconnect, without duplicate messages. Render untrusted content as inert text (packages/remote).
- [x] Show offline and terminal-only prompts. Keep slow phones or relay failures off Pi’s critical path (packages/remote).

**Verify:** Start a streamed reply in a local Pi terminal. Open it mid-reply, switch to a second conversation, disconnect and return. Compare text and tool status with each terminal. Confirm no mixed or duplicate messages and no remote changes to either terminal.

### Slice 4 — Control a live run

The phone can continue work in the same conversation as the desktop.

**Blocked by:** 3

- [x] Add local consent with a warning about Pi’s tool access. Show the approved phone and expiry. Enforce the deadline on the computer, even on an open connection (packages/remote).
- [x] Validate the grant, share and run at execution. Reject stale or duplicate commands. Stop must preserve the desk draft and never insert or resubmit queued text. If Pi cannot stop safely, refuse the stop before it changes the queue and tell the phone why (packages/remote).
- [x] Confirm a prompt or steer only when Pi starts the corresponding user message. Show queued input as pending and ambiguous delivery as uncertain. Never queue offline or retry automatically (packages/remote).

**Verify:** With a local test model and no Ask User:

- Send a prompt, steer and stop a later run. Check both views and the untouched second terminal. Repeat stop with a queued steer and an unsent desk draft. The draft stays intact, the steer never appears twice and the phone reports the actual outcome.
- Drop a confirmation after Pi accepts a prompt. Reconnect and replay it. Exactly one copy appears. Reject forged, altered and replayed relay frames, commands without a paired key and a stop for an earlier run.
- Advance a test clock past 12 hours. Reject control on the open connection and after reconnect. Confirm read-only access remains. Renew locally, then revoke and verify that both read and control access end.

### Slice 5 — Answer Ask User from the phone

The phone can unblock the agent without a return to the terminal.

**Blocked by:** 4

- [x] Extend the optional Ask User event contract for complete questionnaires and validated answers. Retain the existing single-choice Telegram interface (packages/ask-user).
- [x] Show pending questions, options, previews, custom answers, notes and cancel on the phone. Require a live control grant for phone answers and cancellation. Accept only the first valid response for the current questionnaire across Pi, phone and Telegram. Refresh on reconnect (packages/remote, packages/ask-user).
- [x] Add the full local demo and self-host guide, including GitHub setup, trusted web origin, relay TLS, limits, lost-device recovery and the authority a paired phone gains (packages/remote).

**Verify:** Use a local questionnaire with a single choice, multiple selections and custom text. Compare the Pi result to the same desktop answers. Expire the grant mid-question. Confirm the phone cannot answer or cancel. Renew locally, race phone and terminal responses and check only one result. Run the existing Telegram tests and repeat a phone prompt with Ask User absent.

## Demo

After all slices merge, run a local end-to-end check with a test identity provider, relay, mobile browser viewport, two interactive Pi terminals and a deterministic test model. Pair once, share both, approve control locally on one, switch between them and follow a desktop run. Send a prompt, steer, reconnect, answer a batch and stop a later run. Verify the same conversation on both surfaces, no cross-session effects and no access after revocation. No real credentials, deployment or personal device required.

## Before public release

After self-host setup, the user checks real GitHub sign-in and logout on both devices. On an iPhone, install from Safari, pair inside the home-screen app, then close and reopen it. Confirm that pairing survives, Safari does not inherit access, and local revocation cuts off the app.
