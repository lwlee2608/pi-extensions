# Pi Notify

Get a phone notification when Pi finishes, fails, or needs you. Optionally, answer Pi's questions from your phone.

- **Answer from your phone (optional, needs pi-ask-user):** when Pi asks a question with [pi-ask-user](https://github.com/lwlee2608/pi-extensions/tree/main/packages/ask-user), the Telegram message has one button for each option. A tap answers the question in the terminal, and Pi continues. See [Answer from your phone](#answer-from-your-phone).
- **Send to any service:** Telegram is built in, with guided setup. ntfy, Slack, Discord, Pushover, Gotify, Bark, or any other service works through a [shell command](#shell-command-connector).
- **Useful messages:** the message holds the agent's one-line summary of what it did, or the error text when the run fails.
- **You choose which runs:** after the next reply, after every reply, or when something happens, such as "notify me when the tests pass".
- **Alerts for mid-task questions:** a notification when Pi waits for you in a dialog.
- **Off by default:** works in the TUI only. Print, JSON, RPC, and subagent sessions never send. Bot tokens are masked, and the config file is saved with mode `0600`.
- **No runtime dependencies.**

![The /notify menu on the Notify tab, choosing to get a notification after the next reply and typing a condition](https://github.com/lwlee2608/pi-extensions/releases/download/media/notify-demo.png)

![The /notify Setup tab with a Telegram destination and option checkboxes](https://github.com/lwlee2608/pi-extensions/releases/download/media/notify-setup-demo.png)

## Install

```sh
pi install npm:@lwlee2608/pi-notify
pi install npm:@lwlee2608/pi-ask-user   # optional: answer questions from your phone
```

Requires Node.js 22.19+ and Pi 1.0.0. Run `/reload` after installing. Without pi-ask-user, everything else works, and mid-task questions send the plain alert without buttons.

## Set up Telegram

1. Run `/notify setup`, choose **+ Add destination**, then **Telegram**.
2. In Telegram, message @BotFather, send `/newbot`, and paste the token it gives you.
3. Open your new bot in Telegram and send it any message, like "hi".
4. Back in Pi, choose **Find my chat** and pick your chat.
5. Choose **Save and close** and send the test.

Bot tokens are masked as you type and never shown again. To use a shell command instead, see [Shell command connector](#shell-command-connector).

## Use

`/notify` opens a menu. Tab or ←/→ switches between the **Notify** and **Setup** tabs. A choice on the Notify tab applies at once and lasts for this session. Changes on the Setup tab are saved for all sessions, but only when you choose **Save and close**. The Setup tab does not open while Pi is working.

```text
[ Notify ]     Setup     tab ⇄
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
When Pi finishes
  ○ Off
→ ● After the next reply
  ○ After every reply

Also when something happens
  Condition   the tests pass
```

| Command or prompt | Result |
| --- | --- |
| `/notify` | Open the menu. |
| `/notify once` | Notify when the next run ends (done or error), then turn off. |
| `/notify on` | Notify after every run in this session. |
| `/notify off` | Turn notifications off. |
| `/notify test` | Send a test now. |
| `/notify setup` | Add or edit destinations. Not available during a run. |
| "Notify me when you finish" | The agent arms a one-shot notification. |
| "Notify me when the tests pass" | The agent notifies when the tests pass, or at the end of the run if they never pass. |

- **Condition:** type a condition such as `the tests pass`. The agent decides when it happens and sends a notification at once. If notifications are off, setting a condition turns on **After the next reply**. Clear the text to remove the condition.
- A reply that ends with a question to you counts as finished, so it sends and uses up a one-shot.
- **Notify on mid-task questions** (Setup tab): also notify when Pi waits for you in a dialog, such as a question picker or an approval prompt. This does not use up a one-shot. With pi-ask-user, you can [answer from your phone](#answer-from-your-phone). Other dialogs opened during a run, such as `/sessions` or `/model-plus`, can also trigger it.
- **Add a task summary** (Setup tab, on by default): while notifications are on, the agent ends its final reply with a `Summary:` line, and that line replaces `done` or `error` in the message. A failed run without one sends the provider's error text. See [Privacy](#privacy).
- The status bar shows `🔔 next reply` or `🔔 every reply` while armed. New, resumed, and forked sessions start with notifications off.

## Answer from your phone

This feature is optional. To use it, install [pi-ask-user](https://github.com/lwlee2608/pi-extensions/tree/main/packages/ask-user) 0.5.0 or later. Then turn on **Notify on mid-task questions** on the Setup tab.

When Pi asks one question and you can choose only one option, the Telegram message shows the question and one button for each option:

```text
🔔 fix-login · ~/src/app · waiting for input

Which storage should we use?
 [ SQLite ]
 [ PostgreSQL ]
```

- A tap answers the question in Pi, and the run continues. The message changes to `✅ PostgreSQL`, and the buttons go away.
- If you answer or cancel in the terminal first, the message changes to `Closed in Pi.` and the buttons go away.
- Questionnaires with more than one question, or with checkboxes, get the plain `waiting for input` alert. Answer them in the terminal.
- Shell command destinations get the plain alert only.
- Pi checks for taps every 2 seconds while the question is open.
- If another app reads your bot's updates, for example through a webhook, taps do not reach Pi. Use a bot only for Pi.

## Scenarios

With **Add a task summary** on (the default), end-of-run messages show the agent's summary line. Turned off, or when the agent writes no summary, they show `done` or `error`, as in the later scenarios.

**One-shot: `/notify once`**

```text
/notify once
"fix the login bug"
  agent works ...... run ends ──▶ ✅ my-session · ~/src/app · Fixed login redirect; tests pass.
  later runs ───────────────────▶ (nothing; the one-shot is used)
```

**Every run: `/notify on`**

```text
run 1 ── completed ──▶ ✅ … · Added the export button; 8 tests pass.
run 2 ── API error ──▶ ❌ … · 429 rate limit exceeded
run 3 ── completed ──▶ ✅ … · done      (no summary line in the reply)
```

**Ask in the prompt: "fix the tests, notify me when they pass"**

```text
agent arms a one-shot (sends nothing yet)
agent runs tests ✗, fixes, runs tests ✓
  ──▶ 🔔 … · tests pass        (one-shot used; the end of the run sends nothing)

if the tests never pass:
run ends ──▶ ✅ … · done
```

**Condition in the menu, with After every reply**

```text
/notify: After every reply, condition "build fails"
agent sees the build fail ──▶ 🔔 … · build fails
run ends ───────────────────▶ ✅ … · done
(with After the next reply only, you get only the first message)
```

**Mid-task question, with Notify on mid-task questions on**

```text
agent opens a question dialog ──▶ 🔔 … · waiting for input
you answer, run ends ───────────▶ ✅ … · done
```

**No notification when:**

- You abort the run with Esc. A one-shot stays armed. Rarely, an Esc right as the run ends still sends.
- Notifications are off. After `/notify off`, the agent cannot send until your next prompt.
- Pi runs in print, JSON, or RPC mode.
- The config is invalid. Pi shows a warning.

## Privacy

A message contains the session name, the working directory, and one label of at most 120 characters on one line:

```text
✅ fix-login · ~/src/app · Fixed login redirect; all 12 tests pass.
❌ fix-login · ~/src/app · 429 rate limit exceeded
✅ fix-login · ~/src/app · done
🔔 fix-login · ~/src/app · waiting for input
🔔 fix-login · ~/src/app · tests pass
```

With **Add a task summary** on, the label can be the agent's summary line from its reply, or the provider's error text. That content goes to your destinations. Turn the setting off to send only `done` or `error`.

With **Notify on mid-task questions** on, a question from [pi-ask-user](#answer-from-your-phone) also sends its text and option labels to Telegram. Shell command destinations do not get them. If the destination is a group or a channel, any member can tap a button and answer for you.

Apart from these, no prompt, code, or dialog content is sent. Avoid sensitive session names and directory names if that matters to you.

## Manual config

Setup writes `~/.pi/agent/pi-notify/config.json` (under `PI_CODING_AGENT_DIR` when set). You can also edit it by hand:

```json
{
  "onPrompt": true,
  "nerdFont": false,
  "summaries": true,
  "connectors": [
    { "type": "telegram", "botToken": "$TELEGRAM_BOT_TOKEN", "chatId": "$TELEGRAM_CHAT_ID" }
  ]
}
```

- A value that is only `$VAR` comes from Pi's environment. Literal strings also work.
- `onPrompt` is **Notify on mid-task questions** (default `false`). `summaries` is **Add a task summary** (default `true`). `nerdFont` shows the Nerd Font bell in the status bar instead of 🔔.
- Every connector gets each notification. Edits apply at the next send, without `/reload`.
- Keep tokens private. Setup saves the file with mode `0600`.

### Shell command connector

Send to ntfy, Slack, or any other service with a local command. The message is in `PI_NOTIFY_TEXT`:

```json
{
  "connectors": [
    { "type": "command", "run": "curl -fsS --data-binary \"$PI_NOTIFY_TEXT\" https://ntfy.sh/YOUR_PRIVATE_TOPIC" }
  ]
}
```

| Service | `run` |
| --- | --- |
| ntfy | `curl -fsS --data-binary "$PI_NOTIFY_TEXT" https://ntfy.sh/YOUR_PRIVATE_TOPIC` |
| Gotify | `curl -fsS --form-string "message=$PI_NOTIFY_TEXT" "https://GOTIFY_HOST/message?token=$GOTIFY_TOKEN"` |
| Pushover | `curl -fsS --form-string "token=$PUSHOVER_TOKEN" --form-string "user=$PUSHOVER_USER" --form-string "message=$PI_NOTIFY_TEXT" https://api.pushover.net/1/messages.json` |
| Bark | `curl -fsS --data-urlencode "body=$PI_NOTIFY_TEXT" "https://api.day.app/$BARK_KEY"` |
| Discord | `curl -fsS --form-string "content=$PI_NOTIFY_TEXT" "$DISCORD_WEBHOOK_URL"` |
| Slack | `jq -n --arg text "$PI_NOTIFY_TEXT" '{text: $text}' \| curl -fsS -H 'Content-Type: application/json' --data-binary @- "$SLACK_WEBHOOK_URL"` |

Escape `"` as `\"` inside JSON. Quote `"$PI_NOTIFY_TEXT"` in the command.

The command runs in the session directory with your shell, your permissions, and your environment, so configure only commands you trust. Exit code 0 means success; output is discarded. Each send times out after 10 seconds. Keep the command in the foreground: Pi cannot stop a background process when it times out.
