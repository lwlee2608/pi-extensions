# Pi Browser Privacy Policy

Last updated: 2026-12-10

Pi Browser is a Chrome extension that lets [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), a coding agent running on your own computer, use your Chrome. It ships with the npm package `@lwlee2608/pi-browser`, which also contains a small native messaging host. This policy covers the extension and that host.

**In short:** Pi Browser has no server. The extension and the native host make no network requests of their own, collect no analytics, and send nothing to the developer or any third party. Everything they read goes only to the Pi agent on the same machine.

## What Pi Browser reads

Only in the tabs in that Pi session's own tab group, and only when your local Pi agent asks, except for the logs described below. On sites you approved in Pi, it reads:

- Page text and the accessibility tree, to find elements to click or type into.
- Screenshots of the visible part of a tab.
- Console messages and errors from the tab's page.
- Network request metadata from the tab's page: method, status, type, and URL. Never headers or bodies.
- The result of JavaScript that your Pi agent runs in the page (the `eval` action). The AI model you configured in Pi writes that code.

Console messages and network request metadata are recorded between requests. Once the agent first acts on a tab, the extension keeps recording them for that tab in its own memory, also after you navigate the tab to a site you have not approved, so it can report what happened before the agent asked. It keeps the last 200 entries per tab and starts over when the tab's page navigates. The entries reach Pi only when the agent asks, and only after you approve the tab's current site.

When the agent lists its tabs, the extension reads the title and URL of every tab in the group, on approved sites or not. For a tab on a site you have not approved, Pi passes on only its host; for a non-web tab, such as a `chrome:` page, only its scheme. Tabs outside the group are only counted.

Pi Browser does not read your passwords, cookies, bookmarks, or browsing history (Chrome's History page) on its own, and reads nothing from tabs outside a Pi session's group.

## Where it goes

```
Chrome extension ──stdio──► native host ──Unix socket──► Pi session
                 (all on your computer, no network)
```

- **Native host.** Chrome starts the native host, a Node.js script from the npm package, and talks to it over standard input and output. Chrome lets only the Pi Browser extension start it. The host relays messages between the extension and each Pi session's Unix socket in `~/.pi/agent/pi-browser/sessions/`, which only your user account can open. It opens no network port.
- **Pi.** What Pi does with a result is up to your Pi setup. Pi normally sends tool results, page text and screenshots included, to the AI model provider you configured in Pi, as part of your conversation. That transfer is made by Pi, under your provider's terms, not by Pi Browser, and the developer of Pi Browser never receives it.

## Future localhost transport

A later version may also connect to Pi over the loopback interface (`127.0.0.1`), for browsers that cannot start the native host, such as Windows and Snap or Flatpak browsers. That connection would also never leave your computer:

- Each Pi session listens on a local port in a small fixed range, and the extension connects only to `127.0.0.1`.
- Pi and the extension pair with a shared secret. Pi keeps it in a file under `~/.pi/agent/pi-browser/`, you paste it into the extension once, and the extension keeps it in Chrome's local extension storage for that profile.
- Each side proves it holds the secret with a challenge and response, so the secret itself is never sent, not even over loopback. It is never sent to the developer or anyone else.

## What is stored, and where

| Where | What | Removed when |
| --- | --- | --- |
| Chrome session storage of the extension | Which tab group belongs to which Pi session, which groups have ended, and whether you pressed **Cancel** on Chrome's debugging bar | Chrome closes, or you remove the extension |
| Chrome local storage of the extension (future localhost transport only) | The pairing secret | You remove the extension |
| `~/.pi/agent/pi-browser/config.json` | Sites you approved with **Always**, and whether Pi asks before `eval` | You edit the file or use `/browser settings` |
| A private `pi-browser-*` folder in the system temp folder | Screenshots Pi took, so you can open them | Your system clears its temp folder |
| `NativeMessagingHosts` folder of each Chromium browser | The native host's manifest and launcher script | You delete them |

All of it stays on your computer. `~/.pi/agent` moves to `PI_CODING_AGENT_DIR` when that is set.

## Sharing and selling

Pi Browser sells no data, shares no data, shows no ads, and uses no data to determine creditworthiness or for lending.

## Changes and contact

Changes to this policy are made in this file, and its history is in the repository. Questions or concerns: [open an issue](https://github.com/lwlee2608/pi-extensions/issues).
