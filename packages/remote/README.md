# Pi Remote — live chat and control

Select a shared terminal on a paired phone to follow recent chat and live replies. The phone shows up to 24 user and assistant messages on the active branch, with a size limit, and the latest eight tool statuses. Sharing starts read-only. The only dialog the phone can display or answer is an optional Ask User questionnaire. Thinking, other tool arguments, raw tool output and other dialogs stay off the phone.

## Demo

From the repository root on macOS or Linux, with Node.js 22.19+ (use a current LTS), npm, Google Chrome and tmux installed:

```sh
npm ci
npm run demo -w packages/remote
```

This is the automated [end-to-end demo](plans/remote.md#demo), separate from `npm run e2e -w packages/remote`. It starts the loopback identity fixture and relay, a helper, two interactive Pi sessions in an isolated tmux server, an offline model and Chrome in a mobile viewport with standalone mode simulated. It uses temporary profiles and a temporary home. No credentials, deployment or phone needed. Allow 90 seconds.

The command pairs once, shares both sessions, approves only the first, switches sessions and follows a desktop reply. It sends a prompt and a steer, reconnects, checks the transcript, answers a batch, stops a later run and checks the other session did not change. It revokes from the second terminal and checks access again. Look for one passing test and the progress messages. A mismatch exits nonzero.

## Try it locally

From the repo root after `npm ci`, on macOS or Linux:

1. Run `npm run fixture -w packages/remote`. This starts three loopback servers. Use a disposable browser profile, not a real GitHub account.
2. In another terminal, run `npm run login -w packages/remote`. Open its link, choose **A**, and paste the short-lived code back into that terminal. Keep the helper running.
3. Open `http://127.0.0.1:8788` and choose **A**. Match the computer ID to the one in the terminal. In a separate private browser profile choose **B**. The computer should not appear there.
4. Install the app from the browser menu. Open it in standalone mode and sign in as **A**. Only the installed app offers **Open** next to each computer. For a disposable mobile simulation, run `npm run e2e -w packages/remote` with Chrome and tmux installed. This uses two interactive Pi terminals, a simulated camera and separate browser profiles. No phone or credentials are required.
5. Run `pi -e ./packages/remote/src/index.ts`. Enter `/remote pair` and give the phone a local label. On the phone, open the matching computer and scan the QR in the app or type the code. Enter the phone’s eight digits back in Pi. Each invitation lasts two minutes and allows five attempts. If the app closes after approval, open the computer again. If Pi did not approve it, start a new invitation.
6. Set a name with `/name`, then use `/remote share`. All paired phones for this account and computer can read recent chat, including text from before sharing. Select a terminal to follow it. After a network interruption or a return from the background, the app checks access and refreshes the selected conversation. Use `/remote unshare` to stop. Reload, switch, exit and helper loss also stop sharing. If you lose a phone, use `/remote revoke` in any Pi terminal with this extension. Select it by label, pairing date (UTC) and ID. If unsure, choose **Revoke all phones**. Confirm to disconnect the selected phones and require fresh pairing on this computer for this account.
7. For control, select the terminal on the phone. Run `/remote control` in that terminal, match the phone ID and confirm. **An approved phone can ask Pi to use its tools, including shell commands and file changes.** Pi shows the phone and expiry. Only one phone can control this share. Approval lasts up to 12 hours, including time offline. Repeat `/remote control` locally to renew or replace it.
8. Choose **Send prompt** while idle or **Steer** during a run. Pi takes a steer at the next turn boundary as a visible Remote message with user-role text for the model. A steer expires if the turn takes too long. **Pending** is not confirmation. If delivery is uncertain, check the chat before sending again. The app never retries commands. **Stop run** refuses to stop with queued input because Pi would move it into the desk editor.
9. Unsharing or signing out ends control. Run `npm run logout -w packages/remote` or press Ctrl+C in the helper. The web app’s **Sign out** ends that browser login and its control approvals. Neither action revokes pairings.

A helper disconnect requires a new login and gives the computer a new display ID. The relay keeps logins in memory. Restarting it ends them. The helper stores its key and approved phones per relay and GitHub ID in owner-only files under `~/.pi-remote`. The app stores a non-exportable private key in IndexedDB. Losing either key requires pairing again. Invitations stay off the relay. The app and helper use authenticated HPKE for pairing, session lists, chat and commands.

## Answer Ask User

Load both extensions from this checkout instead of step 5 above. Don't load another copy of Ask User.

```sh
pi -e ./packages/remote/src/index.ts -e ./packages/ask-user/src/index.ts
```

Open a shared terminal to see pending questions, option descriptions and plain-text previews. With control, choose one or several options, enter a custom answer (also alongside checkboxes), add question notes or a batch note, then choose **Submit answers** or **Cancel questionnaire**. Cancellation discards the whole questionnaire, not the run. Pi accepts only the first complete valid response or cancellation. A desk answer or a Telegram tap can win instead. Telegram still handles only a single single-choice question, through Pi Notify and its own trust settings. Desk drafts are not sent or merged. Explain and Chat remain terminal-only.

If approval expires while the questionnaire owns the editor, keep the session selected on the phone. At the shared terminal, press **F6**, choose the matching phone with ↑/↓, read the warning and press **F7** to approve or Esc to go back. This grants the same 12-hour control as `/remote control`, not just permission to answer one question. A reconnect refreshes pending questions, not drafts or approval time. If delivery is uncertain, check Pi before submitting again.

Questionnaires share the chat size budget. Forms larger than 12,000 serialized UTF-8 bytes, including previews, stay at the terminal rather than showing partial choices. Keep responses under 1,000 serialized bytes, including selections and notes. Without Ask User, normal Remote controls work unchanged.

## Self-host

Use a checkout of the same revision for the service and computers. Do not expose the fixture. These steps describe a single service instance, not a public deployment.

1. **Choose origins.** Use two distinct HTTPS hostnames on the same registrable site, for example `https://pi.example.com` and `https://relay.example.com`. Set DNS and install valid TLS certificates for both. The app origin and the code it serves are trusted: scripts there can read decrypted chat and use phone keys. Serve no third-party scripts or unrelated apps there. Protect the web build, host, proxy and deployment credentials. The supplied process serves both origins, so compromise of that server could also change the app. Encryption protects against a relay that cannot change the app, not a compromised endpoint. The relay sees account identity, connection IDs, public keys, timing and sizes; it can interrupt traffic.
2. **Configure GitHub.** In GitHub Settings → Developer settings → OAuth Apps, register an OAuth app. Use the app origin as the homepage and `https://relay.example.com/callback` as the authorization callback. Provide the client ID and generated secret as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in the server's private environment. Never put the secret in the web bundle, terminal settings or repository. The service requests no repository scopes. Anyone with a GitHub account can sign in.
3. **Build and run** as an unprivileged service user from the repository root. Set origins without paths or trailing slashes. Keep `PI_REMOTE_FIXTURE` unset; production refuses it. Ensure outbound HTTPS to GitHub works.

   ```sh
   npm ci
   npm run build -w packages/remote
   export PI_REMOTE_APP=https://pi.example.com
   export PI_REMOTE_RELAY=https://relay.example.com
   npm start -w packages/remote
   ```

4. **Proxy TLS.** Forward the app host to `127.0.0.1:8788` and relay host to `127.0.0.1:8787`, preserving the original Host, Origin, cookies and Authorization. Keep both upstream ports private. Overwrite `X-Real-IP` with the actual client IP, never an untrusted forwarded header. Allow WebSocket upgrades on the relay with timeouts longer than the 15-second heartbeat. Do not cache responses or log cookies, authorization headers, OAuth query strings or bodies. For example, with Caddy directly facing the clients:

   ```caddyfile
   pi.example.com {
       reverse_proxy 127.0.0.1:8788
   }
   relay.example.com {
       reverse_proxy 127.0.0.1:8787 {
           header_up X-Real-IP {remote_host}
       }
   }
   ```

5. **Connect.** On each computer, run `npm ci` and then `PI_REMOTE_RELAY=https://relay.example.com npm run login -w packages/remote`. Complete sign-in on that computer. On the phone, install the app from the trusted app URL first, open the home-screen app and sign in with the same GitHub account. Follow steps 5–9 above. No inbound connection to the computer is needed.

**Limits.** One helper per OS user, 16 paired phones and 16 shares per computer. Up to eight online computers and eight browser sessions per account, 16 live phone connections per computer, 1,024 WebSockets total. Per minute: 30 login starts and 90 other anonymous requests per IP, 240 upgrades and 1,800 phone messages per account, 1,800 outgoing messages per computer. A phone frame is limited to 2 KiB and a computer frame to 32 KiB. Exceeding limits can cause HTTP 429 or disconnect. Add ingress limits for connection floods. Browser sessions expire after 24 hours. A service restart ends all logins and live shares, not pairings.

**Lost device.** Run `/remote revoke` from any Remote-enabled Pi terminal on each paired computer under the same OS user and GitHub account. If necessary, sign the helper in again first. Revoke all if unsure. There is no remote revocation. Until revoked, a paired phone with a login can read every shared terminal on that computer, including pending questions, even after control expires. During approval it can direct Pi to use its tools with your permissions. Revocation cannot erase what the phone already saw. Protect `~/.pi-remote` like a credential. If a phone loses its keys or app storage, revoke its old entry and pair afresh. If the computer loses its key file, pair every phone again. GitHub sign-in alone cannot restore access.

Before public use, check real GitHub sign-in and logout on both devices. On iPhone, install from Safari, pair inside the app, close and reopen it, check Safari does not inherit pairing, and verify local revocation disconnects the app.
