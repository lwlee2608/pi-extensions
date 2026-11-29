# Pi Output Style

Output styles for [Pi](https://pi.dev), like Claude Code's. A style changes how the agent writes its replies. The tools and the coding work stay the same.

## Install

```sh
pi install npm:@lwlee2608/pi-output-style
```

Run `/reload` after installation. Requires Node.js 22.19 or newer and Pi 1.0.0.

## Choose a style

```text
/output-style            open the picker
/output-style concise    set a style by name
/output-style default    turn styles off
```

The choice applies to all projects from the next prompt. It is saved in `~/.pi/agent/pi-output-style/config.json`.

| Style | What it does |
| --- | --- |
| Default | Pi's standard replies. No style text is added. |
| Explanatory | Does the task and adds short **Insight** notes on why the code and the choices are the way they are. |
| Learning | Explanatory, and asks you to write small, meaningful pieces of code, marked `TODO(human)`. |
| Concise | Short, direct replies with the most important facts first. |

## Custom styles

A custom style is a Markdown file with frontmatter, the same format as Claude Code:

```markdown
---
name: Terse
description: Shortest replies that keep every needed fact
---

# Terse

Keep your responses as short as possible...
```

If `name` is missing, the file name is the style name. Other keys, such as `keep-coding-instructions`, are accepted and ignored. Pi's default prompt has no long coding section to remove.

Pi looks for styles in these directories. When two files have the same name (case does not matter), the later directory wins, and a custom style can replace a preset:

1. `~/.claude/output-styles/`
2. `~/.pi/agent/output-styles/`
3. `.claude/output-styles/` in the project, only after you trust the project
4. `.pi/output-styles/` in the project, only after you trust the project

Your existing Claude Code styles work with no copy. Pi reads the files again on each prompt, so edits apply without `/reload`.

## How it works

The style text goes into the system prompt as an `output_style` section. Each of your messages also gets a short, hidden reminder of the active style, so the model keeps the style in long sessions. The reminder is added to the request only and is not saved in the session.

The style applies in every mode where the extension loads. Subagent workers do not load it.

If an earlier extension replaces the whole system prompt, the style text is added to the end of that prompt, so load order does not matter.

## License

MIT
