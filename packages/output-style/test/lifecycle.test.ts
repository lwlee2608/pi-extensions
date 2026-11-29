import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExtensionRunner, createExtensionRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "output-style-"));
  const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(async () => {
    Object.assign(process.env, env);
    if (env.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const commands = new Map<string, any>();
  extension({
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (name: string, options: any) => commands.set(name, options),
  } as unknown as ExtensionAPI);
  const notes: string[] = [];
  let pick: (options: string[]) => string | undefined = () => undefined;
  const ctx = {
    cwd: join(root, "repo"), hasUI: true, trusted: false,
    isProjectTrusted: () => ctx.trusted,
    ui: { notify: (text: string) => notes.push(text), select: async (_title: string, options: string[]) => pick(options) },
  };
  const command = commands.get("output-style");
  let forced: string | undefined;
  return {
    root, notes, ctx, command,
    choose: (fn: typeof pick) => { pick = fn; },
    run: (args: string) => command.handler(args, ctx),
    async prompt(forceSystemPrompt?: string) {
      const event = { systemPromptOptions: { sections: {} as Record<string, string>, forceSystemPrompt } };
      await handlers.get("before_agent_start")!(event, ctx as unknown as ExtensionContext);
      forced = event.systemPromptOptions.forceSystemPrompt;
      return event.systemPromptOptions.sections.output_style;
    },
    forced: () => forced,
    context(messages: any[]) {
      const copy = structuredClone(messages);
      assert.equal(handlers.get("context")!({ messages: copy }, ctx as unknown as ExtensionContext), undefined);
      return copy;
    },
    start: () => handlers.get("session_start")!({}, ctx as unknown as ExtensionContext),
    runner: () => new (ExtensionRunner as any)([{ path: "output-style", handlers: new Map([["context", [handlers.get("context")]]]) }],
      createExtensionRuntime(), ctx.cwd, undefined, undefined) as { emitContext(messages: unknown[]): Promise<any[]> },
  };
}

test("Default adds nothing; a chosen preset adds a section and the same reminder on every user message, whatever the style", async t => {
  const pi = await setup(t);
  assert.equal(await pi.prompt(), undefined);
  assert.deepEqual(pi.context([{ role: "user", content: "hi" }]), [{ role: "user", content: "hi" }]);

  await pi.run("concise");
  assert.deepEqual(JSON.parse(await readFile(join(pi.root, "agent", "pi-output-style", "config.json"), "utf8")), { style: "Concise" });
  assert.match(pi.notes.at(-1)!, /Output style: Concise/);
  assert.match(await pi.prompt() ?? "", /^The user selected the "Concise" output style[^]*\n\n# Concise\n/);

  const messages = [
    { role: "user", content: "one" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "two" }] },
  ];
  const first = pi.context(messages);
  assert.match(first[0].content, /^one\n\n<system-reminder>An output style is active/);
  assert.deepEqual(first[1], messages[1]);
  assert.equal(first[2].content.length, 2);
  assert.match(first[2].content[1].text, /^<system-reminder>/);
  await pi.run("explanatory");
  await pi.prompt();
  assert.deepEqual(pi.context(messages), first);

  const transcript = [{ role: "system", sections: { preamble: "p" } }, messages[0], { role: "system", sections: { output_style: "s" } }, messages[2]];
  const sent = await pi.runner().emitContext(transcript);
  assert.deepEqual(sent.map(message => message.role), ["system", "user", "system", "user"]);
  assert.match(sent[1].content, /<system-reminder>/);
  assert.equal(transcript[1], messages[0]);
  assert.equal(messages[0].content, "one");

  assert.equal(pi.forced(), undefined);
  const style = await pi.prompt("forced by an earlier extension");
  assert.equal(pi.forced(), `forced by an earlier extension\n\n<output_style>\n${style}\n</output_style>`);

  await pi.run("default");
  assert.equal(await pi.prompt("forced"), undefined);
  assert.equal(pi.forced(), "forced");
  assert.deepEqual(pi.context(messages), messages);
});

test("the picker marks the current style and saves the choice", async t => {
  const pi = await setup(t);
  let shown: string[] = [];
  pi.choose(options => { shown = options; return options.find(option => option.startsWith("Explanatory")); });
  await pi.run("");
  assert.match(shown[0], /^Default \(current\) — /);
  assert.match(await pi.prompt() ?? "", /# Explanatory/);
  pi.choose(() => undefined);
  await pi.run("");
  assert.match(await pi.prompt() ?? "", /# Explanatory/);
  pi.ctx.hasUI = false;
  await pi.run("");
  assert.match(pi.notes.at(-1)!, /^Usage: \/output-style <name>\. Styles: Default, /);
});

test("custom styles load from Claude and Pi dirs; project dirs need trust", async t => {
  const pi = await setup(t);
  const write = async (dir: string, body: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "terse.md"), `---\nname: Terse\ndescription: d\n---\n${body}`);
  };
  await write(join(pi.root, "home", ".claude", "output-styles"), "claude body");
  await pi.start();
  const names = pi.command.getArgumentCompletions("te").map((item: { value: string }) => item.value);
  assert.deepEqual(names, ["Terse"]);
  await pi.run("Terse");
  assert.match(await pi.prompt() ?? "", /claude body$/);
  await write(join(pi.root, "agent", "output-styles"), "pi body");
  assert.match(await pi.prompt() ?? "", /pi body$/);
  await write(join(pi.ctx.cwd, ".pi", "output-styles"), "project body");
  assert.match(await pi.prompt() ?? "", /pi body$/);
  pi.ctx.trusted = true;
  assert.match(await pi.prompt() ?? "", /project body$/);
});

test("a missing or unreadable saved style falls back to Default and warns once", async t => {
  const pi = await setup(t);
  await pi.run("nope");
  assert.match(pi.notes.at(-1)!, /No output style named "nope"/);
  const config = join(pi.root, "agent", "pi-output-style", "config.json");
  await mkdir(join(pi.root, "agent", "pi-output-style"), { recursive: true });
  await writeFile(config, JSON.stringify({ style: "Gone" }));
  const count = pi.notes.length;
  assert.equal(await pi.prompt(), undefined);
  assert.equal(await pi.prompt(), undefined);
  assert.deepEqual(pi.context([{ role: "user", content: "hi" }]), [{ role: "user", content: "hi" }]);
  assert.deepEqual(pi.notes.slice(count), ['Output style "Gone" not found. Using Default. Run /output-style to choose another.']);
  const styles = join(pi.root, "agent", "output-styles");
  await mkdir(styles, { recursive: true });
  await writeFile(join(styles, "gone.md"), "---\nname: Gone\ndescription: Short: direct\n---\nbody");
  await pi.prompt();
  assert.match(pi.notes.at(-1)!, /^Output style "Gone" not found\. Cannot read: .*gone\.md \(.+\)\. Using Default\./);
  await writeFile(config, "{");
  assert.equal(await pi.prompt(), undefined);
  assert.match(pi.notes.at(-1)!, /^Output style: .+\. Using Default\.$/);
});

test("subagent workers load nothing, so delegated tasks keep the default voice", t => {
  process.env.PI_SUBAGENT_TOKEN = "token";
  t.after(() => { delete process.env.PI_SUBAGENT_TOKEN; });
  const registered: string[] = [];
  extension({
    on: (name: string) => registered.push(name),
    registerCommand: (name: string) => registered.push(name),
  } as unknown as ExtensionAPI);
  assert.deepEqual(registered, []);
});
