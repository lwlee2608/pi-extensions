# Pi Remote — read-only chat

Select a shared terminal on a paired phone to follow recent chat and live replies. The phone shows up to 24 user and assistant messages on the active branch, with a size limit, and the latest eight tool statuses. It does not show thinking, tool arguments, raw tool output or dialog contents. Answer prompts at the terminal. Remote commands are not available.

## Try it locally

From the repo root after `npm ci`, on macOS or Linux:

1. Run `npm run fixture -w packages/remote`. This starts three loopback servers. Use a disposable browser profile, not a real GitHub account.
2. In another terminal, run `npm run login -w packages/remote`. Open its link, choose **A**, and paste the short-lived code back into that terminal. Keep the helper running.
3. Open `http://127.0.0.1:8788` and choose **A**. Match the computer ID to the one in the terminal. In a separate private browser profile choose **B**. The computer should not appear there.
4. Install the app from the browser menu. Open it in standalone mode and sign in as **A**. Only the installed app offers **Open** next to each computer. For a disposable mobile simulation, run `npm run e2e -w packages/remote` with Chrome and tmux installed. This uses two interactive Pi terminals, a simulated camera and separate browser profiles. No phone or credentials are required.
5. Run `pi -e ./packages/remote/src/index.ts`. Enter `/remote pair` and give the phone a local label. On the phone, open the matching computer and scan the QR in the app or type the code. Enter the phone’s eight digits back in Pi. Each invitation lasts two minutes and allows five attempts. If the app closes after approval, open the computer again. If Pi did not approve it, start a new invitation.
6. Set a name with `/name`, then use `/remote share`. All paired phones for this account and computer can read recent chat, including text from before sharing. Select a terminal to follow it. After a network interruption or a return from the background, the app checks access and refreshes the selected conversation. Use `/remote unshare` to stop. Reload, switch, exit and helper loss also stop sharing. If you lose a phone, use `/remote revoke` in any Pi terminal with this extension. Select it by label, pairing date (UTC) and ID. If unsure, choose **Revoke all phones**. Confirm to disconnect the selected phones and require fresh pairing on this computer for this account.
7. Run `npm run logout -w packages/remote` or press Ctrl+C in the helper. The web app's **Sign out** ends only that browser login. Neither action revokes pairings.

A helper disconnect requires a new login and gives the computer a new display ID. The relay keeps logins in memory. Restarting it ends them. The helper stores its key and approved phones per relay and GitHub ID in owner-only files under `~/.pi-remote`. The app stores a non-exportable private key in IndexedDB. Losing either key requires pairing again. Invitations stay off the relay. The app and helper use authenticated HPKE for pairing, session lists and chat.

`npm run build -w packages/remote` compiles the production code without the test provider. The production entry point rejects `PI_REMOTE_FIXTURE` even if `NODE_ENV` is unset. Production expects separate, same-site HTTPS hosts (`PI_REMOTE_APP`, `PI_REMOTE_RELAY`) and a TLS proxy that preserves Host, overwrites X-Real-IP and supports WebSocket upgrades. Use only the local fixture for this proof.
