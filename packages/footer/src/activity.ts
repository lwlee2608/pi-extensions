import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { changesPullRequest } from "./pull-request.ts";

export function onActivity(ctx: ExtensionContext, tui: TUI, focus: () => void) {
  // Fullscreen Pi consumes focus reports before extension input handlers.
  const fullscreen = tui.mode === "fullscreen";
  const onData = (data: string | Buffer) => { if (data.toString() === "\x1b[I") focus(); };
  if (fullscreen) process.stdin.on("data", onData);
  else tui.terminal.write("\x1b[?1004h");
  const unlisten = ctx.ui.onTerminalInput(data => {
    if (data === "\x1b[I" || data === "\x1b[O") {
      if (data === "\x1b[I") focus();
      return { consume: true };
    }
    if (!data.startsWith("\x1b]")) focus();
  });
  return () => {
    unlisten();
    if (fullscreen) process.stdin.off("data", onData);
    else tui.terminal.write("\x1b[?1004l");
  };
}

// Pi has no completion event for ! commands. Observe the local result without replacing the shell.
export function userCommands(ctx: ExtensionContext, update: (force: boolean) => void) {
  const session = ctx.sessionManager;
  let pending: ReturnType<typeof setInterval> | undefined;
  const stop = () => clearInterval(pending);
  function watch(command: string) {
    const force = changesPullRequest(command);
    if (!force && !changesTarget(command)) return;
    stop();
    let last = session.getLeafId();
    const deadline = Date.now() + 5 * 60_000;
    pending = setInterval(() => {
      if (Date.now() >= deadline) return stop();
      let entry = session.getLeafEntry();
      const previous = last;
      last = entry?.id ?? null;
      while (entry && entry.id !== previous) {
        if (entry.type === "message" && entry.message.role === "bashExecution" && entry.message.command === command) {
          stop();
          if (entry.message.exitCode === 0 && !entry.message.cancelled) update(force);
          return;
        }
        entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
      }
    }, 250);
    pending.unref();
  }
  return { watch, stop };
}

export function changesTarget(command: string) {
  return /\bgit\s+(?:remote|config|switch|checkout)\b/.test(command);
}
