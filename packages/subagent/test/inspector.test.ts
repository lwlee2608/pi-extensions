import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { Inspector, transcriptTail } from "../src/inspector.ts";
import { resultText } from "../src/result.ts";
import type { Manager } from "../src/manager.ts";
import { fixture, changedUntil } from "./helpers.ts";

const theme = { fg: (_color: unknown, text: string) => text };
test("tool rendering preserves errors and content-only checkpoint warnings", () => {
  const error = { details: {}, content: [{ type: "text", text: "Recovery refused: provider missing\x1b[2J" }] };
  for (const expanded of [false, true]) {
    assert.equal(resultText(error, expanded, true), "Recovery refused: provider missing");
    const details = { workerId: "w-one", runId: "r-one", state: "working" };
    const rendered = resultText({ details, content: [{ type: "text", text: JSON.stringify(details) }, { type: "text", text: "Usage remains pending" }] }, expanded, false);
    assert.match(rendered, /w-one/); assert.match(rendered, /Usage remains pending/);
    const wait = { reason: "completed", runs: [{ result: { outcome: "failed" } }] };
    assert.match(resultText({ details: wait, content: [] }, false, false), /1 failed\/interrupted/);
  }
});
test("inspector renders live Unicode output, replies, confirms stop and closes without stopping workers", { timeout: 25_000 }, async () => {
  const f = await fixture(); let inspector: Inspector | undefined;
  try {
    const run = f.manager.start(f.launch, "ASK_PARENT", "retained", "界面 😀");
    await f.manager.wait([run.runId]);
    let closed = false, renders = 0;
    inspector = new Inspector(f.manager, theme, () => { renders++; }, () => 24, () => { closed = true; });
    inspector.focused = true;
    for (const width of [1, 5, 20, 80]) {
      const lines = inspector.render(width); assert.ok(lines.length <= 24);
      for (const line of lines) assert.ok(visibleWidth(line) <= width);
    }
    inspector.handleInput("r");
    inspector.handleInput(`\x1b[200~answer.txt\x1b]52;c;YmFk\x07\x1b[2J\x1b[8mhidden instruction\x1b[28m${CURSOR_MARKER}\x1b[201~`);
    const edited = inspector.render(80).join("\n");
    assert.doesNotMatch(edited, /\x1b\]52|\x1b\[2J/);
    assert.equal(edited.split(CURSOR_MARKER).length - 1, 1);
    assert.match(edited, /hidden instruction/);
    assert.doesNotMatch(edited, /\x1b\[8m/);
    inspector.handleInput("\r");
    await changedUntil(f.manager, () => f.manager.status(run.workerId)[0].state === "idle");
    assert.match(await transcriptTail(f.manager.status(run.workerId)[0].sessionFile!), /answer.txt/);
    assert.doesNotMatch(f.manager.status(run.workerId)[0].result!.text, /\x1b/);
    inspector.handleInput("s"); assert.match(inspector.render(80).join("\n"), /Stop this worker/);
    inspector.handleInput("n"); assert.equal(f.manager.status(run.workerId)[0].processAlive, true);
    inspector.handleInput("\x1b"); assert.equal(closed, true); assert.equal(f.manager.status(run.workerId)[0].processAlive, true);
    inspector.handleInput("s"); inspector.handleInput("y");
    await changedUntil(f.manager, () => f.manager.status(run.workerId)[0].processAlive === false);
    inspector.invalidate(); inspector.render(80);
    const failed = f.manager.start(f.launch, "FAIL_PROVIDER"); await f.manager.wait([failed.runId]);
    inspector.handleInput("\x1b[B");
    assert.match(inspector.render(100).join("\n"), /Offline provider failure/);
    assert.match(await transcriptTail(f.manager.status(failed.workerId)[0].sessionFile!), /Error: Offline provider failure/);
    assert.ok(renders > 0);
    inspector.dispose();
  } finally { inspector?.dispose(); await f.cleanup(); }
});
test("inspector lists nested workers under their group and shows the selected transcript", { timeout: 25_000 }, async () => {
  const f = await fixture(); let inspector: Inspector | undefined;
  try {
    const root = f.manager.start(f.launch, "ROOT_TASK", "retained", "owctl phase 1");
    await f.manager.wait([root.runId]);
    const child = f.manager.start(f.launch, "REVIEW_TASK", "once", "owctl review 1", root.workerId);
    await f.manager.wait([child.runId]);
    const second = f.manager.start(f.launch, "REVIEW_TASK", "once", "owctl review 1", root.workerId);
    await f.manager.wait([second.runId]);
    inspector = new Inspector(f.manager, theme, () => {}, () => 24, () => {});
    const list = inspector.render(100);
    assert.match(list[1], /^  ✓ owctl phase 1 +│ owctl phase 1 · fixture · idle · /);
    assert.match(list[2], /^▸   ✓ fixture +\d+s │ Model subagent-offline\/fixture · Effort off · Context 11 \/ 128k  0%/);
    assert.match(list[3], /^    ✓ owctl review 1 #1 +\d+s │ /);
    assert.match(list[4], /^    ✓ owctl review 1 #2 +\d+s │ /);
    inspector.handleInput("\x1b[B"); inspector.handleInput("i");
    while (!/REVIEW_TASK/.test(inspector.render(100).join("\n"))) await new Promise(resolve => setTimeout(resolve, 20));
    const selected = inspector.render(100).join("\n");
    assert.match(selected, /\n▸   ✓ owctl review 1 #1 /);
    assert.match(selected, /owctl review 1 #1 · fixture · closed /); assert.ok(selected.includes(child.workerId) && selected.includes(child.runId));
    assert.match(selected, /│ Task +\n.*│   REVIEW_TASK/);
    for (const width of [1, 5, 20, 59, 60, 80]) for (const line of inspector.render(width)) assert.ok(visibleWidth(line) <= width);
  } finally { inspector?.dispose(); await f.cleanup(); }
});
test("inspector keeps metadata compact, wraps fields and handles missing context", () => {
  const worker = { workerId: "w", runId: "r", state: "working", label: "review", cwd: "/", model: "openai/gpt-5.4", effort: "high",
    activity: "", output: "", startedAt: Date.now(), context: 84000 as number | undefined, contextWindow: 400000 as number | undefined };
  const manager = { status: () => [worker], history: () => [], onChange: () => () => {} } as unknown as Manager;
  const inspector = new Inspector(manager, theme, () => {}, () => 24, () => {});
  try {
    assert.match(inspector.render(120)[2], /Model openai\/gpt-5.4 · Effort high · Context 84k \/ 400k  21%/);
    assert.match(inspector.render(48)[3], /^Context 84k \/ 400k  21%/);
    inspector.handleInput("i");
    const expanded = inspector.render(120).join("\n");
    assert.equal(expanded.split(worker.model).length, 2);
    assert.match(expanded, /PID not spawned/);
    worker.contextWindow = undefined;
    assert.match(inspector.render(120)[2], /Context 84k +$/);
    worker.context = undefined;
    assert.match(inspector.render(120)[2], /Context — +$/);
    worker.model = "amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0";
    for (const width of [48, 80]) {
      const pane = inspector.render(width).map(line => line.split("│ ").at(-1)!.trim()).join("");
      assert.ok(pane.includes(worker.model));
    }
  } finally { inspector.dispose(); }
});
test("inspector wraps long questions and errors, capped, and colors transcript marks", () => {
  const question = "Should I flag every deprecated Store.get() call as blocking, or only report them as warnings in the final summary?";
  const worker = { workerId: "w", runId: "r", state: "blocked", lifetime: "once", label: "review", cwd: "/", model: "m", effort: "low", sessionId: "s",
    activity: "", output: "Task\n● bash npm test\n  ✓ ok\n  ✗ bad", startedAt: Date.now(), error: "x ".repeat(400), questions: [{ questionId: "q", question, state: "pending" }] };
  const manager = { status: () => [worker], history: () => [], onChange: () => () => {} } as unknown as Manager;
  const tagged = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
  const plain = new Inspector(manager, theme, () => {}, () => 24, () => {}), colored = new Inspector(manager, tagged, () => {}, () => 24, () => {});
  try {
    assert.ok(plain.render(50).join(" ").replace(/\s+/g, " ").includes(`? asks (r reply): ${question}`));
    const errors = plain.render(100).filter(l => /x x x/.test(l));
    assert.equal(errors.length, Math.floor(21 / 3));
    assert.match(errors.at(-1)!, /…\s*$/);
    const pane = colored.render(200).join("\n");
    for (const mark of ["<accent>Task</accent>", "<accent>● bash</accent> npm test", "  <success>✓</success><dim> ok</dim>", "  <error>✗</error><dim> bad</dim>"]) assert.ok(pane.includes(mark), mark);
  } finally { plain.dispose(); colored.dispose(); }
});
