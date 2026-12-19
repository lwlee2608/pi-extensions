import { visibleWidth } from "@earendil-works/pi-tui";

export interface Pane { left: number; top: number; width: number; height: number; x: number; y: number }

// Track tmux's logical cursor, not the outer terminal's cursor during a deferred redraw.
export class PaneCursor {
  private x: number;
  private y: number;
  private saved: [number, number];
  private mode: "text" | "escape" | "csi" | "string" = "text";
  private sequence = "";
  private escaped = false;
  private osc = false;
  private wrap = true;
  private marginTop = 0;
  private marginBottom: number;
  private readonly segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  private pane: Pane;

  constructor(pane: Pane) {
    this.pane = pane;
    this.x = pane.x;
    this.y = pane.y;
    this.saved = [this.x, this.y];
    this.marginBottom = pane.height - 1;
  }

  resize(pane: Pane): void {
    if (pane.height !== this.pane.height) { this.marginTop = 0; this.marginBottom = pane.height - 1; }
    this.pane = pane;
    this.x = Math.min(this.x, pane.width - 1);
    this.y = Math.min(this.y, pane.height - 1);
  }

  get position(): string {
    return `\x1b[${this.pane.top + this.y + 1};${this.pane.left + Math.min(this.x, this.pane.width - 1) + 1}H`;
  }

  private down(): void {
    if (this.y !== this.marginBottom) this.y = Math.min(this.pane.height - 1, this.y + 1);
  }

  feed(data: string): void {
    for (let i = 0; i < data.length; i++) {
      const char = data[i];
      if (this.mode === "string") {
        if ((this.escaped && char === "\\") || (this.osc && char === "\x07")) this.mode = "text";
        this.escaped = !this.escaped && char === "\x1b";
      } else if (this.mode === "escape") {
        this.mode = "text";
        if (char === "[") { this.mode = "csi"; this.sequence = ""; }
        else if (["P", "_", "]", "^", "X"].includes(char)) {
          this.mode = "string"; this.osc = char === "]"; this.escaped = false;
        } else if (char === "7") this.saved = [this.x, this.y];
        else if (char === "8") [this.x, this.y] = this.saved;
        else if (char === "D") this.down();
        else if (char === "E") { this.x = 0; this.down(); }
        else if (char === "M") this.y = Math.max(this.marginTop, this.y - 1);
      } else if (this.mode === "csi") {
        if (char >= "@" && char <= "~") { this.csi(char); this.mode = "text"; }
        else if (this.sequence.length < 128) this.sequence += char;
        else this.mode = "text";
      } else if (char === "\x1b") this.mode = "escape";
      else if (char === "\r") this.x = 0;
      else if (char === "\n" || char === "\v" || char === "\f") this.down();
      else if (char === "\b") this.x = Math.max(0, this.x - 1);
      else if (char === "\t") this.x = Math.min(this.pane.width - 1, (Math.floor(this.x / 8) + 1) * 8);
      else if (char >= " " && char !== "\x7f") {
        let end = i + 1;
        while (end < data.length && data[end] >= " " && data[end] !== "\x7f") end++;
        for (const { segment } of this.segments.segment(data.slice(i, end))) {
          const width = visibleWidth(segment);
          if (width && this.wrap && this.x + width > this.pane.width) { this.x = 0; this.down(); }
          this.x = Math.min(this.pane.width - (this.wrap ? 0 : 1), this.x + width);
        }
        i = end - 1;
      }
    }
  }

  private csi(final: string): void {
    const privateMode = this.sequence.startsWith("?");
    const values = this.sequence.replace(/^\?/, "").split(";").map(value => Number(value) || 0);
    const n = values[0] || 1;
    if (privateMode) {
      if (values.includes(7) && (final === "h" || final === "l")) this.wrap = final === "h";
      if (values.includes(1049)) {
        if (final === "h") { this.saved = [this.x, this.y]; this.x = this.y = 0; }
        else if (final === "l") [this.x, this.y] = this.saved;
      }
      return;
    }
    if (final === "H" || final === "f") { this.y = n - 1; this.x = (values[1] || 1) - 1; }
    else if (final === "A") this.y -= n;
    else if (final === "B" || final === "e") this.y += n;
    else if (final === "C" || final === "a") this.x += n;
    else if (final === "D") this.x -= n;
    else if (final === "E") { this.y += n; this.x = 0; }
    else if (final === "F") { this.y -= n; this.x = 0; }
    else if (final === "G" || final === "`") this.x = n - 1;
    else if (final === "d") this.y = n - 1;
    else if (final === "s") this.saved = [this.x, this.y];
    else if (final === "u") [this.x, this.y] = this.saved;
    else if (final === "r") {
      this.marginTop = n - 1;
      this.marginBottom = (values[1] || this.pane.height) - 1;
      this.x = this.y = 0;
    } else return;
    this.x = Math.max(0, Math.min(this.pane.width - 1, this.x));
    this.y = Math.max(0, Math.min(this.pane.height - 1, this.y));
  }
}
