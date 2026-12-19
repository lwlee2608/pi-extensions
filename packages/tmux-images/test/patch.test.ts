import assert from "node:assert/strict";
import test from "node:test";
import { encodeKitty, ProcessTerminal } from "@earendil-works/pi-tui";
import { installPatch as install } from "../src/patch.ts";

const installPatch = () => install(() => ({ left: 0, top: 0, width: 80, height: 24, x: 0, y: 0 }));

// Capture the real writer's stdout synchronously, without intercepting the test runner.
function capture(run: () => void): string {
  const write = process.stdout.write;
  const chunks: string[] = [];
  process.stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof write;
  try { run(); } finally { process.stdout.write = write; }
  return chunks.join("");
}

test("patches existing terminals, isolates partial writes, and restores on disposal", () => {
  const original = ProcessTerminal.prototype.write;
  const a = new ProcessTerminal();
  const b = new ProcessTerminal();
  const dispose = installPatch();
  try {
    assert.throws(installPatch, /already patched/);
    const image = encodeKitty("AA==");
    const output = capture(() => { a.write(image.slice(0, 3)); b.write("other"); a.write(image.slice(3)); });
    assert.equal(output, `other\x1bPtmux;${(`\x1b7\x1b[1;1H${image}\x1b8`).replaceAll("\x1b", "\x1b\x1b")}\x1b\\`);
    assert.equal(capture(() => a.write("\x1b_Gpartial")), "");
    assert.equal(capture(dispose), "\x1b_Gpartial");
    dispose();
    assert.equal(ProcessTerminal.prototype.write, original);
    assert.equal(capture(() => a.write(image)), image);
  } finally { dispose(); }
});

test("disposal preserves later wrappers and makes retained patches inert", () => {
  const original = ProcessTerminal.prototype.write;
  const dispose = installPatch();
  const patched = ProcessTerminal.prototype.write;
  const later = function (this: ProcessTerminal, data: string) { patched.call(this, data); };
  ProcessTerminal.prototype.write = later;
  try {
    dispose();
    assert.equal(ProcessTerminal.prototype.write, later);
    assert.equal(capture(() => new ProcessTerminal().write(encodeKitty("AA=="))), encodeKitty("AA=="));
    const restore = installPatch();
    restore();
    assert.equal(ProcessTerminal.prototype.write, later);
  } finally { dispose(); ProcessTerminal.prototype.write = original; }
});
