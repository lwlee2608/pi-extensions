import assert from "node:assert/strict";
import test from "node:test";
import { PaneCursor } from "../src/cursor.ts";
import { ImageTransport, wrap } from "../src/transport.ts";

const pane = { left: 12, top: 3, width: 80, height: 24, x: 0, y: 0 };

test("places an image at the logical cursor plus pane offset, across every write boundary", () => {
  const image = "\x1b_Ga=T,f=100,C=1;AA==\x1b\\";
  const prefix = "\x1b[?2026h\x1b[18;1H\x1b[2Klabel\x1b[19;1H\x1b[2K";
  const suffix = "\x1b[24;1H\x1b[?2026l";
  const source = prefix + image + suffix;
  const expected = prefix + wrap(`\x1b7\x1b[22;13H${image}\x1b8`) + suffix;
  for (let split = 0; split <= source.length; split++) {
    const cursor = new PaneCursor(pane);
    const transport = new ImageTransport(command => wrap(`\x1b7${cursor.position}${command}\x1b8`), text => cursor.feed(text));
    assert.equal(transport.write(source.slice(0, split)) + transport.write(source.slice(split)), expected);
    assert.equal(cursor.position, "\x1b[27;13H");
  }
});

test("tracks relative moves, Unicode widths, wrap, CRLF, and ignores colors and control strings", () => {
  const cursor = new PaneCursor(pane);
  cursor.feed("\x1b[10;5H\x1b[31m你好😀\x1b[0m\x1b]0;title\x07");
  assert.equal(cursor.position, "\x1b[13;23H");
  cursor.feed("\r\n\x1b[2C\x1b[3A");
  assert.equal(cursor.position, "\x1b[11;15H");
  cursor.feed("\x1b[24;80HXY");
  assert.equal(cursor.position, "\x1b[27;14H");
  cursor.feed("\x1b[?7l\x1b[24;80HXYZ");
  assert.equal(cursor.position, "\x1b[27;92H");
  cursor.resize({ ...pane, left: 0, top: 0, width: 40, height: 10 });
  assert.equal(cursor.position, "\x1b[10;40H");
});
