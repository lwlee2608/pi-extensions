const ESC = "\x1b";
const MAX_COMMAND = 64 * 1024;

export const wrap = (command: string) => `${ESC}Ptmux;${command.replaceAll(ESC, ESC + ESC)}${ESC}\\`;

// Terminal writes can split an escape sequence anywhere, even inside its prefix or terminator.
export class ImageTransport {
  private mode: "text" | "escape" | "apc" | "string" = "text";
  private pending = "";
  private escaped = false;
  private osc = false;

  private readonly image: (command: string) => string;
  private readonly text: (data: string) => void;

  constructor(image: (command: string) => string = wrap, text: (data: string) => void = () => {}) {
    this.image = image;
    this.text = text;
  }

  write(data: string): string {
    const out: string[] = [];
    const emit = (value: string) => { out.push(value); this.text(value); };
    for (let i = 0; i < data.length; i++) {
      const char = data[i];
      if (this.mode === "text") {
        const end = data.indexOf(ESC, i);
        if (end === -1) { emit(data.slice(i)); break; }
        emit(data.slice(i, end));
        this.mode = "escape";
        this.pending = ESC;
        i = end;
      } else if (this.mode === "escape") {
        this.pending += char;
        if (char === "_") this.mode = "apc";
        else {
          emit(this.pending);
          this.pending = "";
          this.mode = ["P", "]", "^", "X"].includes(char) ? "string" : "text";
          this.osc = char === "]";
          this.escaped = false;
        }
      } else if (this.mode === "apc") {
        if (char === "G") {
          this.pending += char;
          this.mode = "string";
          this.osc = false;
          this.escaped = false;
        } else {
          emit(this.pending);
          this.pending = "";
          this.mode = "string";
          this.osc = false;
          this.escaped = false;
          i--;
        }
      } else {
        const ended = (this.escaped && char === "\\") || (this.osc && char === "\x07");
        this.escaped = !this.escaped && char === ESC;
        if (this.pending) {
          this.pending += char;
          if (ended) { out.push(this.image(this.pending)); this.pending = ""; }
          else if (this.pending.length > MAX_COMMAND) {
            // Unexpectedly large commands pass through unchanged, without unbounded buffering.
            emit(this.pending);
            this.pending = "";
          }
        } else emit(char);
        if (ended) { this.mode = "text"; this.escaped = false; }
      }
    }
    return out.join("");
  }

  flush(): string {
    const pending = this.pending;
    this.pending = "";
    this.mode = "text";
    this.escaped = false;
    this.osc = false;
    return pending;
  }
}
