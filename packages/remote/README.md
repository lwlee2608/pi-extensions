# Pi Remote — account and presence

Only signed-in computers appear. No Pi sessions or commands are available.

## Try it locally

From the repo root after `npm ci`, on macOS or Linux:

1. Run `npm run fixture -w packages/remote`. This starts three loopback servers. Use a disposable browser profile, not a real GitHub account.
2. In another terminal, run `npm run login -w packages/remote`. Open its link, choose **A**, and paste the short-lived code back into that terminal. Keep the helper running.
3. Open `http://127.0.0.1:8788` and choose **A**. Match the computer ID to the one in the terminal. In a separate private browser profile choose **B**. The computer should not appear there.
4. Run `npm run logout -w packages/remote` or press Ctrl+C in the helper. Within one refresh (four seconds) the computer disappears. The web app's **Sign out** ends only that browser login.

The helper keeps no credentials on disk. A disconnect requires a new login and gives the computer a new display ID. The relay keeps logins in memory. Restarting it ends them.

`npm run build -w packages/remote` compiles the production code without the test provider. The production entry point rejects `PI_REMOTE_FIXTURE` even if `NODE_ENV` is unset. Production expects separate, same-site HTTPS hosts (`PI_REMOTE_APP`, `PI_REMOTE_RELAY`) and a TLS proxy that preserves Host, overwrites X-Real-IP and supports WebSocket upgrades. Use only the local fixture for this proof.
