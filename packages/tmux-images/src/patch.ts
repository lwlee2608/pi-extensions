import { encodeKitty, ProcessTerminal } from "@earendil-works/pi-tui";
import { PaneCursor, type Pane } from "./cursor.ts";
import { readPane } from "./pane.ts";
import { ImageTransport, wrap } from "./transport.ts";

const owner = Symbol.for("@lwlee2608/pi-tmux-images/patch");
type Writer = (this: ProcessTerminal, data: string) => void;

export function installPatch(pane: () => Pane = readPane): () => void {
  const prototype = ProcessTerminal.prototype as { write: Writer & { [owner]?: () => boolean } };
  const original = prototype.write;
  if (typeof original !== "function" || original[owner]?.()) {
    throw new Error("Terminal writer is unavailable or already patched.");
  }
  if (!encodeKitty("AA==").startsWith("\x1b_G")) {
    throw new Error("Kitty encoder is incompatible; terminal output is unchanged.");
  }
  let geometry = pane();
  let refreshed = Date.now();
  const streams = new Map<ProcessTerminal, { transport: ImageTransport; cursor: PaneCursor }>();
  let active = true;
  const patched: Writer & { [owner]?: () => boolean } = function (data) {
    if (!active) return original.call(this, data);
    let stream = streams.get(this);
    if (!stream) {
      const cursor = new PaneCursor(geometry);
      const transport = new ImageTransport(command => {
        // Save/restore stays inside passthrough: tmux must not apply these cursor moves.
        return wrap(`\x1b7${cursor.position}${command}\x1b8`);
      }, text => cursor.feed(text));
      stream = { transport, cursor };
      streams.set(this, stream);
    }
    // Refresh offsets at image writes and resize; retain our logical cursor across frames.
    if (Date.now() - refreshed > 250 && (data.includes("\x1b_G") || this.columns !== geometry.width || this.rows !== geometry.height)) {
      refreshed = Date.now();
      try { geometry = pane(); } catch { /* Keep the last known pane geometry. */ }
    }
    stream.cursor.resize(geometry);
    const output = stream.transport.write(data);
    if (output) original.call(this, output);
  };
  patched[owner] = () => active;
  prototype.write = patched;
  return () => {
    if (!active) return;
    active = false;
    if (prototype.write === patched) prototype.write = original;
    for (const [terminal, stream] of streams) {
      const pending = stream.transport.flush();
      if (pending) original.call(terminal, pending);
    }
    streams.clear();
  };
}
