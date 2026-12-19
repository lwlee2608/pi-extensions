import assert from "node:assert/strict";
import test from "node:test";
import { deleteKittyImage, encodeKitty } from "@earendil-works/pi-tui";
import { ImageTransport } from "../src/transport.ts";

const wrap = (command: string) => `\x1bPtmux;${command.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;

test("wraps real upload chunks and deletion, preserving text, colors, and cursor commands", () => {
  const upload = encodeKitty("A".repeat(9000), { imageId: 42, columns: 12, rows: 4 });
  const remove = deleteKittyImage(42);
  const before = "hello 😀\x1b[31m\x1b[4;2H";
  const after = "\x1b[0mbye";
  const expected = upload.replace(/\x1b_G[^\x1b]*\x1b\\/g, wrap) + wrap(remove);
  assert.equal(new ImageTransport().write(before + upload + remove + after), before + expected + after);
});

test("handles every write boundary, including existing passthrough and other control strings", () => {
  const image = encodeKitty("AA==");
  const alreadyWrapped = wrap(image);
  const other = "\x1b]0;title\x07\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\x1b_not-graphics\x1b\\";
  const source = `before${alreadyWrapped}${other}${image}after`;
  const expected = `before${alreadyWrapped}${other}${wrap(image)}after`;
  for (let i = 0; i <= source.length; i++) {
    const transport = new ImageTransport();
    assert.equal(transport.write(source.slice(0, i)) + transport.write(source.slice(i)) + transport.flush(), expected, `split ${i}`);
  }
  const transport = new ImageTransport();
  assert.equal([...source].map(char => transport.write(char)).join("") + transport.flush(), expected);
});

test("flushes incomplete commands and bounds malformed input without losing text", () => {
  const transport = new ImageTransport();
  assert.equal(transport.write("text\x1b_Ga=T;partial"), "text");
  assert.equal(transport.flush(), "\x1b_Ga=T;partial");
  assert.equal(transport.flush(), "");
  const tooLarge = `\x1b_G${"A".repeat(100_000)}\x1b\\`;
  assert.equal(transport.write(tooLarge), tooLarge);
  assert.equal(transport.write(encodeKitty("AA==")), wrap(encodeKitty("AA==")));
});
