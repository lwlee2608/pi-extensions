# Pi Remote

**The Job** — Control live Pi terminals from a mobile web app through a hosted relay.

**The Why** — The user wants to continue work away from the desk without a trip back to the terminal.

**The Guardrail** — Only explicitly shared terminals are accessible. The original Pi process owns the conversation and stays usable at the desk. Neither the relay nor a GitHub login alone can authorize a Pi command.

**Done means** — On a phone, choose a shared session, read live replies, send a prompt, steer and stop a run, and answer Ask User questions when installed. The terminal shows the same conversation.

## Decisions

- **Interview depth** — Key decisions only.
- **Plan location** — `packages/remote/plans/remote.md`.
- **Clients** — Mobile web first. Native iOS and Android later.
- **Service** — Multi-user hosted relay open to anyone with a GitHub account. Isolate accounts, limit abuse and encrypt content end to end.
- **Device access** — Pair once per computer via QR and local confirmation. Revoke from any terminal. The phone can select all explicitly shared terminals.
- **Ask User** — Optional. Support standard questions, including batches, multiple selections and custom answers. Preserve Telegram support.
- **Rollout** — Local proof and self-host instructions only. The user deploys later.
- **Delivery** — Five slices. Verify read-only chat before remote controls.
- **Host** — One local helper per OS user on macOS and Linux. Use private local IPC and outbound secure WebSockets. `/remote` shares only the current interactive session until unshare, reload, switch or exit. No dependency on Session Board. `agent`
- **Trust** — Same GitHub identity on both devices plus a single-use, expiring QR invitation and matching code confirmed locally. Use established authenticated end-to-end encryption libraries. A separate trusted origin serves the web app. The relay sees routing metadata, never plaintext session names, messages or commands. `agent`
- **Scope** — Recent user and assistant text and live tool status. No raw tool output, push alerts, session creation, arbitrary terminal input or other extension dialogs. Version the client protocol for future native apps. `agent`
- **Consent** — Never upgrade a read-only share silently. Require fresh local consent for control and warn that Pi can use local tools. Logout or account change closes access. Bind pairings to the account and computer. `agent`

## Progress

Active: 1 · 0/13 tasks

### Slice 1 — Sign in and see the right computers

The phone and computer sign in to the same service. Each account sees only its own online computers, not session data.

**Blocked by:** none

- [ ] Add the Pi Remote workspace, local helper and a terminal sign-in flow with an explicit logout (packages/remote).
- [ ] Add GitHub sign-in, isolated presence and limits on unauthenticated traffic, connection counts and message volume to the relay (packages/remote).
- [ ] Show account and computer presence in the mobile web app. Supply a local identity provider fixture that cannot activate in production (packages/remote).

**Verify:** Use the local fixture with accounts A and B. Sign in a computer as A. Only A sees its presence. B cannot access it directly. Logout removes it. An over-limit client cannot disrupt the other account.

### Slice 2 — Pair a phone and select shared terminals

A trusted phone can see the names and status of shared terminals. Another browser with the same login cannot.

**Blocked by:** 1

- [ ] Add QR pairing, device trust across restarts and local revocation. Protect device keys and reject expired, reused or mismatched approvals (packages/remote).
- [ ] Add `/remote` share and unshare controls, a persistent terminal indicator and an encrypted mobile session list. Bind each share to one live terminal instance (packages/remote).
- [ ] Remove stale shares on lifecycle changes and helper loss. Cut access immediately on revocation, including active connections (packages/remote).

**Verify:** Pair one of two same-account browsers locally. Share two Pi terminals in turn. Only the paired browser sees each shared name. Inspect decoded relay frames and logs for a unique name; it must be absent. Switch one terminal to a different session and revoke from the other. Neither the replacement nor a reconnect after revocation exposes a session.

### Slice 3 — Follow a live conversation

The phone can read the same conversation as the desktop without control access.

**Blocked by:** 2

- [ ] Show recent active-branch chat, streamed replies and tool status. Recover live state after background or disconnect, without duplicate messages. Render untrusted content as inert text (packages/remote).
- [ ] Show offline and terminal-only prompts. Keep slow phones or relay failures off Pi’s critical path (packages/remote).

**Verify:** Start a streamed reply in a local Pi terminal. Open it mid-reply, switch to a second conversation, disconnect and return. Compare text and tool status with each terminal. Confirm no mixed or duplicate messages and no remote changes to either terminal.

### Slice 4 — Control a live run

The phone can continue work in the same conversation as the desktop.

**Blocked by:** 3

- [ ] Route text prompts, steering and stop requests through Pi. Validate the current share, permissions and run state at execution. Reject stale and duplicate commands (packages/remote).
- [ ] Show pending, confirmed and uncertain delivery. Never queue offline or retry uncertain requests automatically. Preserve desktop input (packages/remote).

**Verify:** With a local test model and no Ask User, send a phone prompt, steer the reply, then stop a subsequent run. Check both views and the untouched second terminal. Drop a confirmation after Pi accepts a prompt, reconnect and replay it. Exactly one copy appears. Reject a read-only client, a revoked phone and a stop for an earlier run.

### Slice 5 — Answer Ask User from the phone

The phone can unblock the agent without a return to the terminal.

**Blocked by:** 4

- [ ] Extend the optional Ask User event contract for complete questionnaires and validated answers. Retain the existing single-choice Telegram interface (packages/ask-user).
- [ ] Show pending questions, options, previews, custom answers, notes and cancel on the phone. Accept only the first valid response for the current questionnaire across Pi, phone and Telegram. Refresh on reconnect (packages/remote, packages/ask-user).
- [ ] Add the full local demo and self-host guide, including GitHub setup, trusted web origin, relay TLS, limits, lost-device recovery and the authority a paired phone gains (packages/remote).

**Verify:** Use a local questionnaire with a single choice, multiple selections and custom text. Compare the Pi result to the same desktop answers. Race phone and terminal responses and check only one result. Run the existing Telegram tests and repeat a phone prompt with Ask User absent.

## Demo

After all slices merge, run a local end-to-end check with a test identity provider, relay, mobile browser viewport, two interactive Pi terminals and a deterministic test model. Pair once, share both, switch between them and follow a desktop run. Send a prompt, steer, reconnect, answer a batch and stop a later run. Verify the same conversation on both surfaces, no cross-session effects and no access after revocation. No real credentials, deployment or personal device required.
