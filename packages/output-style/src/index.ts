import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT, findStyle, isDefault, loadStyles, readChoice, REMINDER, saveChoice, section, styleDirs, type Style } from "./styles.ts";

const BASE = { name: DEFAULT, description: "Pi's standard replies" };

export default function (pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_TOKEN) return;
  const configPath = join(getAgentDir(), "pi-output-style", "config.json");
  let known: Omit<Style, "prompt">[] = [BASE];
  let active: Style | undefined;
  let warned: string | undefined;

  async function load(ctx: ExtensionContext) {
    const loaded = await loadStyles(styleDirs(getAgentDir(), homedir(), ctx.cwd, ctx.isProjectTrusted()));
    known = [BASE, ...loaded.styles];
    return loaded;
  }

  function warn(ctx: ExtensionContext, text: string): void {
    if (text !== warned) ctx.ui.notify(text, "warning");
    warned = text;
  }

  pi.on("session_start", async (_event, ctx) => {
    active = undefined;
    await load(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    active = undefined;
    try {
      const name = await readChoice(configPath);
      if (isDefault(name)) return;
      const { styles, broken } = await load(ctx);
      active = findStyle(styles, name);
      if (!active) {
        const unreadable = broken.length > 0 ? ` Cannot read: ${broken.join("; ")}.` : "";
        return warn(ctx, `Output style "${name}" not found.${unreadable} Using ${DEFAULT}. Run /output-style to choose another.`);
      }
    } catch (error) {
      return warn(ctx, `Output style: ${(error as Error).message}. Using ${DEFAULT}.`);
    }
    warned = undefined;
    const options = event.systemPromptOptions;
    options.sections.output_style = section(active);
    // An earlier handler that forced the full prompt hides sections, so the style goes in its text too.
    if (options.forceSystemPrompt !== undefined) {
      options.forceSystemPrompt += `\n\n<output_style>\n${options.sections.output_style}\n</output_style>`;
    }
  });

  pi.on("context", event => {
    if (!active) return;
    // Pi passes a clone. Editing it in place keeps Pi's system messages where they are, so the prompt cache holds.
    for (const message of event.messages) {
      if (message.role !== "user") continue;
      if (typeof message.content === "string") message.content += `\n\n${REMINDER}`;
      else message.content.push({ type: "text", text: REMINDER });
    }
  });

  pi.registerCommand("output-style", {
    description: "Choose how the agent writes its replies",
    getArgumentCompletions: prefix => {
      const items = known
        .filter(style => style.name.toLowerCase().startsWith(prefix.trim().toLowerCase()))
        .map(style => ({ value: style.name, label: style.name, description: style.description }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const { styles, broken } = await load(ctx);
      for (const file of broken) ctx.ui.notify(`Cannot read output style ${file}.`, "warning");
      let name = args.trim();
      if (!name) {
        if (!ctx.hasUI) {
          ctx.ui.notify(`Usage: /output-style <name>. Styles: ${known.map(style => style.name).join(", ")}.`, "warning");
          return;
        }
        const current = await readChoice(configPath).catch(() => DEFAULT);
        const options = known.map(style => ({
          name: style.name,
          label: [
            style.name.toLowerCase() === current.toLowerCase() ? `${style.name} (current)` : style.name,
            style.description,
          ].filter(Boolean).join(" — "),
        }));
        const picked = await ctx.ui.select("Output style", options.map(option => option.label));
        name = options.find(option => option.label === picked)?.name ?? "";
        if (!name) return;
      }
      const style = isDefault(name) ? DEFAULT : findStyle(styles, name)?.name;
      if (!style) {
        ctx.ui.notify(`No output style named "${name}". Styles: ${known.map(style => style.name).join(", ")}.`, "warning");
        return;
      }
      try {
        await saveChoice(configPath, style);
      } catch (error) {
        ctx.ui.notify(`Cannot save the output style: ${(error as Error).message}`, "error");
        return;
      }
      warned = undefined;
      ctx.ui.notify(`Output style: ${style}. It applies from the next prompt.`, "info");
    },
  });
}
