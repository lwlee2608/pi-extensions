# Pi Footer

A compact [Pi](https://pi.dev) footer in the style of the Claude Code status line.

![Pi footer with PR #34, OpenAI gpt-6.3-astra, token usage, and 3m27s of warm cache left](https://github.com/lwlee2608/pi-extensions/releases/download/media/footer-readme.png)

## Install

```sh
pi install npm:@lwlee2608/pi-footer
```

Run `/reload` after installation. Requires Node.js 22.19 or newer and Pi 1.0.0 or newer. Use a [Nerd Font](https://www.nerdfonts.com/) for the timer and cache icons.

## Display

- **Session:** the session name if set, the provider in parentheses, the model ID, and Pi's thinking level.
- **Pull request:** click `PR #98` to open the current branch's PR. Requires a trusted project, a GitHub.com `origin` and an authenticated GitHub CLI (`gh auth login`). The link disappears if the PR closes or GitHub is unavailable. The footer checks the same branch name in `origin`, not PRs from forks into another repository.
- **Cost and cache:** estimated cost and input cache hit rate for the active branch. `new` counts uncached input and cache writes, not output. The totals include tools, summaries, compaction, and background usage.
- **Context:** Pi's estimated token count and context window. The 18-cell bar is green below 200k tokens, yellow from 200k through 500k, and red above 500k. It disappears while context usage is unknown after compaction.
- **Timer:** elapsed time for the current or last run, including tools and retries. On resume, the footer uses the interval from the last user message to the last assistant reply.
- **Cache countdown:** estimated time left since the last assistant call or cache refresh. The footer uses the reported five-minute or one-hour cache tier when available. Otherwise it uses the model's declared lifetime, a local estimate (`~`), or five minutes (one hour with `PI_CACHE_RETENTION=long`). `cold` means the estimate expired, not that the provider confirmed a cache miss.

Other extensions' status messages appear at the end of the second line. Lines truncate to fit the terminal. The footer uses fixed 256-color ANSI codes and only replaces Pi's default footer in interactive mode.

Pi sessions share PR results for 60 seconds per repository and branch, even when no PR exists. The footer checks again on active use, not on a timer. A successful `git push` or a PR change such as `gh pr merge` in Pi triggers an immediate check.

## How the footer learns cache time

The footer compares consecutive requests in the same session. Three substantial cache hits in a five-minute band can extend the countdown. For example, hits at 25 minutes and misses at 30 minutes give a `~25m00s` estimate. The footer pauses observations for 30 days once three hits and three misses narrow the range to five minutes, or three hits reach one hour. It keeps that estimate while it checks again.

Pi sessions share recent hit and miss intervals under `~/.pi/agent/pi-footer/cache-ttl/`, separately for each provider, model and retention mode. The footer stores no prompts, sends no probes and does not change provider retention. Eviction or a change to the prompt can also cause a miss.

## License

MIT
