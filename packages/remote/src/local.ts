import { lstatSync, mkdirSync } from "node:fs";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export function validLabel(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && /^[\p{L}\p{N} ._'-]{1,32}$/u.test(value);
}

export function local(home = homedir()) {
  const directory = join(home, ".pi-remote");
  const path = join(directory, "helper.sock");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || Buffer.byteLength(path) > 100) {
    throw new Error("Pi Remote requires a private ~/.pi-remote directory and a short Unix socket path");
  }
  return { directory, path };
}

export function send(socket: Socket, message: unknown) {
  if (!socket.destroyed && !socket.write(JSON.stringify(message) + "\n")) socket.destroy();
}

export function receive(socket: Socket, handle: (message: any) => void) {
  let buffer = "";
  socket.on("error", () => socket.destroy());
  socket.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0 && !socket.destroyed) {
      if (end > 16384) return socket.destroy();
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try { handle(JSON.parse(line)); } catch { return socket.destroy(); }
    }
    if (buffer.length > 16384) socket.destroy();
  });
}
