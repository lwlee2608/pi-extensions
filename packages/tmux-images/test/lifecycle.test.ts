import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, ProcessTerminal, resetCapabilitiesCache, setCapabilities, type Component } from "@earendil-works/pi-tui";
import extension from "../src/index.ts";

test("only patches Kitty TUI sessions in tmux; demo uses Pi's real Image and shutdown restores", async t => {
  t.mock.method(childProcess, "execFileSync", () => "0|0|80|24|0|0|bottom|on||");
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const tmux = process.env.TMUX;
  const pane = process.env.TMUX_PANE;
  process.env.TMUX_PANE = "%1";
  const original = ProcessTerminal.prototype.write;
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  let command: any;
  const notices: string[] = [];
  let widget: Component | undefined;
  const ctx = { mode: "rpc", ui: {
    notify: (text: string) => notices.push(text),
    setWidget: (_name: string, factory: any) => { widget = factory?.({}, { fg: (_color: string, text: string) => text }); },
  } };
  extension({ on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (_name: string, definition: any) => { command = definition.handler; },
  } as unknown as ExtensionAPI);
  const emit = (name: string) => handlers.get(name)?.({}, ctx as unknown as ExtensionContext);
  try {
    process.env.TMUX = "test";
    setCapabilities({ ...getCapabilities(), images: "kitty" });
    emit("session_start");
    assert.equal(ProcessTerminal.prototype.write, original);
    ctx.mode = "tui";
    delete process.env.TMUX;
    emit("session_start");
    assert.equal(ProcessTerminal.prototype.write, original);
    process.env.TMUX = "test";
    setCapabilities({ ...getCapabilities(), images: null });
    emit("session_start");
    assert.equal(ProcessTerminal.prototype.write, original);
    assert.match(notices.pop()!, /PI_IMAGE_PROTOCOL=kitty/);
    setCapabilities({ ...getCapabilities(), images: "kitty" });
    emit("session_start");
    emit("session_start");
    assert.notEqual(ProcessTerminal.prototype.write, original);
    await command("", ctx);
    assert.match(widget!.render(80).join("\n"), /\x1b_G/);
    await command("clear", ctx);
    assert.equal(widget, undefined);
    emit("session_shutdown");
    emit("session_shutdown");
    assert.equal(ProcessTerminal.prototype.write, original);
    assert.deepEqual(notices, []);
  } finally {
    emit("session_shutdown");
    if (tmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = tmux;
    if (pane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = pane;
    resetCapabilitiesCache();
  }
});
