# Browser Web Store
**The Job** — Publish Pi Browser to the Chrome Web Store, make pi, the native host and the extension keep working when their versions drift apart, and switch `/browser` and the README to the store install (issue #50).
**The Why** — Two pains: installing needs Developer mode and Load unpacked, which puts off new users, and every package update needs a manual reload in `chrome://extensions`, and a protocol bump breaks everyone until they do it.
**The Guardrail** — Every v1 and multi-session gate stays: per-host approval, eval confirmation, http/https-only navigate, per-session group isolation, no tool without UI. No new manifest permissions, now or for #43 Option B later, since a store update that adds one disables the extension until each user re-approves. Load unpacked keeps working as the dev path.
**Done means** — A user installs Pi Browser from the store in one click and pi connects; a later store update of the extension, or a pi update, keeps working with no reload in `chrome://extensions` (at worst after a Chrome restart).

## Decisions
- **Interview depth** — Key decisions only
- **Goal** — Store install plus updates that survive version drift; the self-reload on store updates is out of the first release
- **Handshake** — Each side states the lowest and highest protocol it speaks; they use the highest version all three share. No shared version names the side to update: "update Pi Browser" or "update pi", shown in `/browser`, the errors and the toolbar title
- **Stale host** — Chrome keeps the native host running across pi updates, so it can be older than pi. When it is older than pi needs, pi asks the extension to restart it instead of failing. One host serves every session, so the restart waits until no session has a call in flight, and every session gets its group back after it `agent`
- **Deprecation window** — A protocol version is dropped only after its successor has shipped in both the store and npm for at least one minor release `agent`
- **Self-reload** — Deferred. A store update then waits for a Chrome restart; the handshake covers the gap. Revisit if users hit stale extensions
- **Extension ID** — Adopt the store's key: copy the store item's public key into `chrome/manifest.json`. One ID for store and unpacked dev. The store zip strips `key`, which the store rejects
- **Existing users** — npm shows ~600 downloads a month, so 0.3.x unpacked users exist. For one minor release the host allows both the old ID and the store ID, and pi still speaks protocol 2 to the 0.3.x extension; `/browser` tells old-ID users to switch to the store
- **Edge** — pi also writes the native host file for Microsoft Edge on macOS and Linux, so Edge users can install from the store
- **Store submission** — Right after the zip phase the user uploads the zip as a draft, which gives phase 2 the item ID and public key, but does not submit: no pi on npm can connect to the store ID yet, so review would fail. The user submits the 0.4.0 zip after phase 2 merges, with auto-publish off, once npm 0.4.0 is on the `next` dist-tag; the test instructions pin `pi install npm:@lwlee2608/pi-browser@0.4.0`
- **Listing visibility** — Unlisted until #43 Option B ships; README and `/browser` carry the link. Public later, no reinstall
- **Store release** — Manual: a script builds the store zip from `chrome/`; the user uploads it in the dashboard. No CI secrets
- **Version numbers** — Target 0.4.0. The manifest version stays synced to the package version; a store upload is needed only when `chrome/` changes `agent`
- **Store assets** — A plain SVG icon rendered to the PNG sizes the store and manifest need; screenshots cropped from the existing browser-demo media. The icon is not purple, since Pi Network's "Pi Browser" app is a π on purple. The name stays; revisit it before the listing goes public
- **Privacy policy** — `PRIVACY.md` in the package, linked by a GitHub commit permalink so it works before the merge to `main`; covers the native host and the future localhost transport, the locally stored pairing secret, and that nothing leaves the machine `agent`
- **Listing text** — Store description and justifications for all 7 permissions live in the repo, outside the zip. The `debugger` justification says eval runs code from the user's own local agent, never from a server, to meet the remote-code rule `agent`
- **Unpacked dev path** — The npm package keeps shipping `chrome/`; README's dev path says to remove the store copy first, since both share one ID. Old-ID users remove the unpacked copy after the store install `agent`
- **Release** — The 0.4.0 zip is built from the integration branch. A `browser-v0.4.0` tag on the integration branch publishes npm 0.4.0 to the `next` dist-tag only, so the store reviewer can connect while `latest` users see nothing. The final PR merges to `main` and `latest` moves to 0.4.0 only after the store approves it, so the README and `/browser` never point to a store build that pi on `latest` cannot reach `agent`
- **Integration branch** — `integrate/browser-web-store` holds the plan; each phase PRs into it; one final PR to `main` `agent`
- **Verification budget** — See `## Verification budget`; it binds every phase, review round, and merge `agent`
- **Build mode** — As multi-session: orchestrator, fresh worker per phase in its own worktree, fresh reviewer per round; worker and reviewer Opus 5.5 high `agent`
- **Demo** — User runs steps
- **Phase count** — 3; 1a and 1b run in parallel, then 2

## Verification budget
Carried over from `plans/browser.md`.
- **Before the PR** — Unit tests, the phase's new e2e cases, and existing cases for code it changes.
- **After a review fix** — Unit tests, plus e2e cases for code the fix changed.
- **Before merge** — The full `npm run e2e -w packages/browser`, once: e2e is not in CI, so this is the only regression check.
- **Reviewers don't run e2e** — They read the diff; the worker owns verification.
- **Time** — Targets: full e2e under 30s with Chrome cached, unit tests under 2s. A target, not a cap: never cut coverage to fit. Over target, the phase report gives the time, the slow cases, and why.

## Progress
Active: none · 13/13 tasks

### Phase 1a — Submit Pi Browser for store review
The user runs one command and uploads the result as a draft store item, which gives phase 2 the store ID and public key; review starts with the 0.4.0 zip after phase 2.
**Blocked by:** none
- [x] Add an SVG icon and the PNG sizes the store and manifest need (`chrome/`)
- [x] Add `npm run zip`, which zips `chrome/` with `key` removed from the manifest (`package.json`, `scripts/`)
- [x] Write the privacy policy, store description, permission justifications, and crop the screenshots (`PRIVACY.md`, `store/`)
- [x] Test that the zip's manifest has icons, no `key`, and the same permissions as `chrome/manifest.json`, in a new test file (`test/`)
**Verify:** `npm run zip` writes the zip; `unzip -p <zip> manifest.json` shows icons and no `key`; `npm test` passes the new case.

### Phase 1b — pi says which side to update
pi, the host and the extension agree on a shared protocol version; with none, the user sees which side to update, and a stale host restarts instead of failing.
**Blocked by:** none
- [x] Replace the exact-version `hello` with a protocol range across pi, host and extension; pi still speaks protocol 2 to the 0.3.x extension (`src/`, `chrome/`)
- [x] Show "update Pi Browser" or "update pi" in `/browser`, the errors and the toolbar title (`src/`, `chrome/`)
- [x] Restart a native host that is older than pi needs, from the extension, once no session has a call in flight (`src/`, `chrome/`)
- [x] Unit-test the negotiation and messages; add e2e cases for an extension behind, pi behind, a stale host, and the 0.3.1 extension (`test/`)
**Verify:** `npm test` covers each mismatch message; the new e2e cases pass (`npm run e2e` filtered to them): the 0.3.1 extension still runs a `read`, a too-old extension fails with "update Pi Browser", and a stale host restarts only after another session's in-flight `read` finishes, with both sessions keeping their groups.

### Phase 2 — Install from the store
`/browser` and the README send users to the store listing; Edge works; old unpacked users keep working for one release.
**Blocked by:** 1a, 1b, and the store item ID and public key (Post-merge step 2)
- [x] Adopt the store's public key; the host allows the store ID and the old ID (`chrome/manifest.json`, `src/`, `test/`)
- [x] Write the native host file for Edge on macOS and Linux (`src/`, `test/`)
- [x] Print the store link in `/browser` and the not-connected errors, and tell old-ID users to switch to the store (`src/`, `test/`)
- [x] Rewrite install as store-first with Load unpacked as the dev path, drop the reload step, document the compatibility contract and Edge (`README.md`)
- [x] Publish a package tag whose commit is not on `main` to the npm `next` dist-tag instead of `latest` (`.github/workflows/npm-publish.yml`)
**Verify:** `npm test` checks both origins in the host file, the Edge folder, the store link in `/browser`, and the switch message for an old-ID extension; `npm run e2e` passes with the extension under the store ID; the workflow's dist-tag choice, run as a script against a commit on `main` and one only on the integration branch, picks `latest` and `next`.

## Demo
In the user's own Google Chrome, with pi running the integration branch's package and its `chrome/` folder loaded unpacked (it keeps `key`, so it gets the store ID; the zip does not):
1. `chrome://extensions` shows Pi Browser with the store ID.
2. Start pi and ask it to open a page; it works with no setup beyond `/browser`.
3. `/browser` prints the store link and the session's group.
4. Restart Chrome; pi reconnects without touching `chrome://extensions`.
5. Remove it and load the 0.3.1 `chrome/` folder (`git archive browser-v0.3.1 packages/browser/chrome`, old ID) instead; pi still connects and `/browser` says to switch to the store.

## Post-merge
For the user, in order:
1. Register a Chrome Web Store developer account ($5).
2. After phase 1a merges into the integration branch: upload the zip as a new item, set visibility to Unlisted, paste the listing text, justifications and privacy URL, add the icon and screenshots, and save it as a draft without submitting. Hand the item ID and public key (Package tab) to phase 2. Done: item ID `kpinkkhkgipfnicemfdgkdhbhacanbfi`, saved as an Unlisted draft.
3. After phase 2 merges into the integration branch: bump the package to 0.4.0 there and push the `browser-v0.4.0` tag, which publishes npm 0.4.0 to `next`. Run `npm run zip`, upload it to the draft, paste a spend-capped model provider API key into the test instructions, and submit with auto-publish off. Done: npm 0.4.0 on `next`; submitted 2026-12-10 without a key (the test instructions offer one on request), pending review.
4. Once approved: publish it. On a clean Chrome profile, install from the store link, run pi with `npm:@lwlee2608/pi-browser@0.4.0`, use the browser once, and check that it connects.
5. The final PR merges to `main` before approval, with an "In review" note in the README Install section that points to the 0.3.1 steps (the user's call, 2026-12-10). Once published, remove that note, then run `npm dist-tag add @lwlee2608/pi-browser@0.4.0 latest` and `gh release edit browser-v0.4.0 --prerelease=false --latest`.

## Notes
- A native host restart detaches the debugger from every pi tab, so other sessions lose refs and captured console and network logs (groups survive); a fix would skip the teardown during a restart and let sessions reconnect within a grace period. Found in PR #90 review.
- A host restart closes every pi socket, so a refused host from a second Chrome profile or Edge running Pi Browser can win the reconnect and take over all sessions; a fix needs the new host to take priority over a refused one. Found in PR #90 review.
- `test/host.test.ts:114` ("a folder change seen while a socket is closing is not lost") hangs in about 1 of 20 full unit runs on macOS, because its `until(...)` waits have no timeout. It hung CI once. Found in PR #91.
