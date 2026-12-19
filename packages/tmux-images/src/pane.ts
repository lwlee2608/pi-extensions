import { execFileSync } from "node:child_process";
import type { Pane } from "./cursor.ts";

export function readPane(): Pane {
  const target = process.env.TMUX_PANE;
  if (!target) throw new Error("TMUX_PANE is missing; cannot locate the image.");
  const format = "#{pane_left}|#{pane_top}|#{pane_width}|#{pane_height}|#{cursor_x}|#{cursor_y}|#{status-position}|#{status}|#{window_offset_x}|#{window_offset_y}";
  const fields = execFileSync("tmux", ["display-message", "-p", "-t", target, format], {
    encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
  }).trim().split("|");
  const [left, top, width, height, x, y] = fields.slice(0, 6).map(Number);
  if (fields.length !== 10 || ![left, top, width, height, x, y].every(Number.isFinite) || width < 1 || height < 1) {
    throw new Error("Cannot read tmux pane coordinates.");
  }
  const status = fields[7] === "on" ? 1 : Number(fields[7]) || 0;
  return { left: left - (Number(fields[8]) || 0), top: top - (Number(fields[9]) || 0) + (fields[6] === "top" ? status : 0), width, height, x, y };
}
