# Pi extensions

[![CI](https://github.com/lwlee2608/pi-extensions/actions/workflows/npm-publish.yml/badge.svg?branch=main)](https://github.com/lwlee2608/pi-extensions/actions/workflows/npm-publish.yml)
[![License: MIT](https://img.shields.io/github/license/lwlee2608/pi-extensions)](LICENSE)

[Pi](https://pi.dev) extensions, each published as its own npm package.

| Package | Command | Description | Downloads |
| --- | --- | --- | --- |
| [`@lwlee2608/pi-model-plus`](packages/model-plus) | `/model-plus` | Bookmark favorite models and switch between them. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-model-plus)](https://www.npmjs.com/package/@lwlee2608/pi-model-plus) |
| [`@lwlee2608/pi-session-board`](packages/session-board) | `/sessions` | Observe independent Pi terminal sessions. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-session-board)](https://www.npmjs.com/package/@lwlee2608/pi-session-board) |
| [`@lwlee2608/pi-notify`](packages/notify) | `/notify`, `notify_me` tool | Phone notifications when Pi finishes, fails, or needs you, via Telegram or a shell command. Optionally, answer Pi's questions from Telegram with pi-ask-user. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-notify)](https://www.npmjs.com/package/@lwlee2608/pi-notify) |
| [`@lwlee2608/pi-footer`](packages/footer) | Automatic | Context, cost, cache usage, and run timer in a compact footer. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-footer)](https://www.npmjs.com/package/@lwlee2608/pi-footer) |
| [`@lwlee2608/pi-ask-user`](packages/ask-user) | `ask_user_question` tool | Lean inline questionnaires with previews, notes, and review. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-ask-user)](https://www.npmjs.com/package/@lwlee2608/pi-ask-user) |
| [`@lwlee2608/pi-subagent`](packages/subagent) | `subagent` tool, `/subagents` | Persistent workers, parallel tasks, child questions, and explicit recovery. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-subagent)](https://www.npmjs.com/package/@lwlee2608/pi-subagent) |
| [`@lwlee2608/pi-output-style`](packages/output-style) | `/output-style` | Claude Code-style output styles: built-in presets or your own Markdown styles. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-output-style)](https://www.npmjs.com/package/@lwlee2608/pi-output-style) |
| [`@lwlee2608/pi-browser`](packages/browser) | `browser` tool, `/browser` | Drive your signed-in Chrome through a companion extension. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-browser)](https://www.npmjs.com/package/@lwlee2608/pi-browser) |
| [`@lwlee2608/pi-web`](packages/web) | `web_search`, `web_fetch` tools | Web search and page reads with no API key and no dependencies. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-web)](https://www.npmjs.com/package/@lwlee2608/pi-web) |
| [`@lwlee2608/pi-code-blocks`](packages/code-blocks) | Automatic | **Experimental.** Fence-free code blocks with accent-colored plain text. | [![npm](https://img.shields.io/npm/dm/@lwlee2608/pi-code-blocks)](https://www.npmjs.com/package/@lwlee2608/pi-code-blocks) |

## Install

Install one package from npm:

```sh
pi install npm:@lwlee2608/pi-model-plus
pi install npm:@lwlee2608/pi-session-board
pi install npm:@lwlee2608/pi-footer
pi install npm:@lwlee2608/pi-notify
pi install npm:@lwlee2608/pi-ask-user
pi install npm:@lwlee2608/pi-subagent
pi install npm:@lwlee2608/pi-browser
pi install npm:@lwlee2608/pi-web
pi install npm:@lwlee2608/pi-output-style
pi install npm:@lwlee2608/pi-code-blocks
```

Ask-user must not load alongside rpiv's `ask_user_question`; if you use rpiv, read its [replacement instructions](packages/ask-user#replace-rpiv-user-action-after-verification) first. Web must not load alongside another extension that registers `web_search` or `web_fetch`, such as `pi-web-search` or `pi-web-access`.

Or install all of them from git:

```sh
pi install git:github.com/lwlee2608/pi-extensions
```

Run `/reload` in an existing Pi session after installation. Requires Node.js 22.19 or newer and Pi 1.0.0.

## Experimental

[`packages/code-blocks`](packages/code-blocks) hides Markdown code fences and uses the theme’s accent color for plain-text blocks. It patches a private Pi renderer method and is **opt-in**, not part of the root package’s automatic extension list.

## Local development

```sh
npm ci --ignore-scripts
npm run check
npm test
pi -e ./packages/<name>/src/index.ts
```

No build step is required. Pi loads the TypeScript source. Shared dev dependencies live in the root `package.json`; each package declares only its runtime `dependencies` and host `peerDependencies`.

## Publishing

GitHub Actions runs type checks, tests, and package dry runs on pull requests, pushes to `main`, and release tags. Only changed packages are checked; changes to root `package.json`, `tsconfig*.json`, workflows, or lockfile dependencies check every package, and a release tag checks only its package. A tag named `<dir>-v<version>` (for example `session-board-v0.1.0`) publishes `packages/<dir>` to npm if its `package.json` version matches and the version is not already published, then creates a GitHub release with generated notes.

### One-time setup per package

CI publishes through npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); no npm token or repository secret is needed.

1. If the package is not on npm yet, publish its first version locally, because npm requires an existing package before a trusted publisher can be configured ([npm/cli#8544](https://github.com/npm/cli/issues/8544)):

   ```sh
   npm login
   npm publish -w packages/<dir> --access public --ignore-scripts
   ```

2. On npmjs.com, under the package's **Settings → Trusted Publisher**, add GitHub Actions with repository `lwlee2608/pi-extensions`, workflow `npm-publish.yml`, no environment, and **Allow `npm publish`** enabled.

### Release a version

On an up-to-date, clean `main`:

```sh
npm version patch -w packages/<dir>  # or minor / major; does not commit or tag
git commit -am "Release <dir> vX.Y.Z"
git tag <dir>-vX.Y.Z
git push origin main <dir>-vX.Y.Z
```

To retry a failed release, re-run the tag's workflow run or use **Actions → CI and npm publish → Run workflow** on the tag. Already-published versions and existing releases are skipped.

The `pi-package` keyword makes each npm package eligible for discovery at [pi.dev/packages](https://pi.dev/packages).

## License

MIT
