# Chrome Web Store listing

Text and assets to paste into the Chrome Web Store dashboard for Pi Browser. Build the package with `npm run zip`.

## Store listing tab

**Summary** (the manifest `description`, 132 characters at most): Lets a local Pi session drive Chrome.

**Category:** Developer Tools

**Language:** English

**Homepage URL:** https://github.com/lwlee2608/pi-extensions/tree/main/packages/browser#readme

**Support URL:** https://github.com/lwlee2608/pi-extensions/issues

**Description:**

```text
Pi Browser lets Pi, a coding agent that runs on your own computer, use the Chrome you're already signed into. The agent opens pages, reads them, fills forms, takes screenshots, and checks console and network errors in your real profile, without a separate automation browser.

What you can ask Pi:
• "Open localhost:3000, submit the signup form with a test email, and tell me what errors show up in the console."
• "Open my issue tracker and summarize what's assigned to me. Don't change anything."
• "Open this dashboard and list the numbers on it."

How it works:
• Pi Browser is the companion to the Pi package @lwlee2608/pi-browser. Install the package in Pi and run /browser; it sets up a small native messaging host that connects this extension to each Pi session on the same computer. The extension and the host open no network port and talk to no server; results go only to your local Pi session.
• Each Pi session works only in its own tab group, named "pi · <session name>". Your other tabs stay out of reach.
• The first action on every new site asks you in Pi: allow once, for this session, always, or deny.
• Pi only navigates to http and https pages. Turn on "Ask before eval" in /browser settings to review any JavaScript before it runs.
• Chrome shows its "started debugging this browser" bar while the agent is attached. Press Cancel on it to stop every session at once.

Requires Pi with the @lwlee2608/pi-browser package, Node.js 22.19+, and Linux or macOS.
```

**Store icon:** `chrome/icons/icon-128.png`

**Screenshots** (640x400, JPEG):
1. `store/screenshot-1.jpg` — Pi filling a registration form in Chrome
2. `store/screenshot-2.jpg` — the browser tool calls streaming in Pi

**Small promo tile** (440x280, JPEG): `store/promo-small.jpg`, rendered from `store/promo-small.svg`

## Test instructions tab

```text
Pi Browser is a companion to Pi, a command-line coding agent that runs on the user's computer. On its own the extension does nothing: it waits for a local Pi session to connect through a native messaging host that the Pi package installs.

Pi needs an AI model provider account to act on anything. For this review we provide a spend-capped Anthropic API key:

ANTHROPIC_API_KEY=<paste key at submission>

To test it (macOS or Linux):
1. Install Pi Browser from this item in Chrome.
2. Install Node.js 22.19 or later.
3. In a terminal, install Pi and the browser package:
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   pi install npm:@lwlee2608/pi-browser@0.4.0
   Use exactly this version: 0.4.0 is the first Pi package that connects to this store item.
4. In the same terminal, start Pi with the key above:
   export ANTHROPIC_API_KEY=<paste key at submission>
   pi
5. In Pi, run /browser. It installs the native host and reports whether Chrome is connected. If it says not connected, wait about 15 seconds or click the Pi Browser toolbar icon, then run /browser again.
6. Ask Pi: "Open https://example.com and tell me what the page says." Approve example.com when Pi asks.
```

Before submitting, replace both `<paste key at submission>` slots in the dashboard with a real spend-capped key. Never commit the key.

## Privacy tab

**Single purpose:**

```text
Pi Browser lets the user's own local Pi coding agent read and operate the tabs in that agent's tab group in Chrome, at the user's request and with per-site approval.
```

**Permission justifications:**

| Permission | Justification |
| --- | --- |
| `debugger` | The core of the extension. Pi Browser attaches Chrome's debugger to the tabs in a Pi session's own tab group to read the accessibility tree, take screenshots, send real mouse and keyboard input, and read console messages and network request metadata. Through the debugger it also draws its own overlay in an isolated world of the page, which page scripts cannot reach: a glow around the tab, a dot that shows where the agent clicks, and a Stop button that ends the agent's turn. Its eval action runs JavaScript in the page through the debugger, like the DevTools console, never in the extension itself. The AI model the user configured in Pi writes that code for the user's task, and the user's own Pi agent on the same computer sends it over Chrome native messaging; the extension never downloads code. The user approves each site first and can require approval of each eval's code. |
| `scripting` | Used only to remove other extensions' iframes from a tab the agent is working in, because Chrome refuses to attach the debugger to a page that contains another extension's frame. It injects no other code. |
| Host permission `<all_urls>` | The user decides which sites the agent works on, one approval per site, so the extension cannot know them in advance. It needs host access on any page so `scripting` can remove other extensions' frames there before the debugger attaches. |
| `nativeMessaging` | Connects the extension to the Pi native messaging host that the Pi package installs on the same computer. This is the only channel between the extension and Pi; it opens no network port. |
| `tabs` | Before every action, Pi checks the URL of the target tab in its group: it acts only on http and https pages the user approved, and refuses any other page by its scheme. Host access exposes the URL and title only of web pages, so without `tabs` the extension could not see the URL of the blank tab it opens for the agent, the new tab page, `chrome://` pages, or `data:` pages, and Pi could not tell the user what such a tab shows or why it refused it. |
| `tabGroups` | Each Pi session works only in its own tab group. The extension creates, finds, names, and colors that group, and marks it as ended when the session exits. |
| `storage` | Keeps which tab group belongs to which Pi session, and whether the user pressed Cancel on Chrome's debugging bar, in session storage so that state survives the service worker restarting. Nothing is synced or sent anywhere. |

**Are you using remote code?** No. The dashboard asks for no text with "No"; this note is for review questions:

```text
All extension code ships in the package, and the extension never downloads code. The eval action runs JavaScript in the page through the debugger, like the DevTools console, never in the extension itself. The AI model the user configured in Pi writes that code for the user's task, and the user's own Pi agent on the same computer sends it over Chrome native messaging. The user approves each site first and can require approval of each eval's code.
```

**Data usage:**
Each checked type below is read only from tabs in the local Pi agent's group. It goes only to the user's own Pi agent on the same computer, on the agent's request and only for sites the user approved, and Pi sends it to the AI model provider the user configured, as `PRIVACY.md` says.
- Website content: checked. Page text, screenshots, and console messages.
- Web history: checked. Titles and URLs of tabs in the agent's group.
- User activity: checked. Network monitoring of those tabs' pages: the URL, method, type, and status of each request, never headers or bodies.
- Every other data type: unchecked.
- Certify all three statements: no selling or transfer to third parties outside the approved use cases, no use unrelated to the single purpose, no use for creditworthiness or lending.

**Privacy policy URL:** https://github.com/lwlee2608/pi-extensions/blob/a2af7e848d1bb1cf7c22e18cc1eacf32b3593df9/packages/browser/PRIVACY.md
