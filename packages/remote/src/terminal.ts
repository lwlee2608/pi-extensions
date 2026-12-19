import { lstatSync, mkdirSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { challenge, secret } from "./auth.ts";

const directory = join(homedir(), ".pi-remote");
const path = join(directory, "helper.sock");
mkdirSync(directory, { recursive: true, mode: 0o700 });
const info = lstatSync(directory);
if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || Buffer.byteLength(path) > 100) {
  throw new Error("Pi Remote requires a private ~/.pi-remote directory and a short Unix socket path");
}

function login() {
  const relay = new URL(process.env.PI_REMOTE_RELAY ?? "http://127.0.0.1:8787");
  const local = relay.protocol === "http:" && relay.hostname === "127.0.0.1";
  if ((!local && relay.protocol !== "https:") || relay.href !== `${relay.origin}/`) throw new Error("Expected HTTPS relay origin");
  const verifier = secret();
  let socket: WebSocket | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let input: ReturnType<typeof createInterface> | undefined;
  const ipc = createServer(client => {
    client.on("error", () => client.destroy());
    client.setTimeout(2000, () => client.destroy());
    let command = "";
    client.on("data", data => {
      command += data;
      if (!"logout\n".startsWith(command)) return client.destroy();
      if (command !== "logout\n") return;
      stop();
      client.end("ok\n");
    });
  });
  function stop(error?: string) {
    if (!ipc.listening) return;
    ipc.close();
    clearTimeout(deadline);
    input?.close();
    process.stdin.destroy();
    socket?.terminate();
    if (error) {
      process.exitCode = 1;
      console.error(error);
    } else console.log("Signed out.");
  }
  ipc.on("error", () => {
    process.exitCode = 1;
    console.error(`Cannot start helper. Already running? If it crashed, remove the stale socket: ${path}`);
  });
  ipc.listen(path, () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop());
    console.log(`Sign in on this computer:\n${relay.origin}/login?terminal=${challenge(verifier)}`);
    input = createInterface({ input: process.stdin, output: process.stdout });
    input.on("SIGINT", () => stop());
    input.on("close", () => { if (!socket) stop(); });
    input.question("Paste the sign-in code: ", code => {
      if (!/^[\w-]{43}$/.test(code)) return stop("Invalid code. Start login again.");
      relay.protocol = local ? "ws:" : "wss:";
      socket = new WebSocket(`${relay.origin}/v1/computer`, {
        headers: { Authorization: `Bearer ${code}.${verifier}` }, handshakeTimeout: 10000,
        maxPayload: 1024, perMessageDeflate: false,
      });
      input?.close();
      deadline = setTimeout(() => stop("Relay timed out. Start login again."), 35000);
      socket.on("ping", () => deadline?.refresh());
      socket.on("error", () => stop("Sign-in failed. Start login again."));
      socket.on("close", () => stop("Disconnected. Start login again."));
      socket.once("message", data => {
        try {
          const { account, id } = JSON.parse(data.toString());
          if (typeof account.login !== "string" || !/^[\w-]{1,100}$/.test(account.login) || typeof id !== "string" || !/^[\w-]{43}$/.test(id)) throw new Error();
          console.log(`Signed in as @${account.login}. Computer ${id.slice(0, 8)} is online. Press Ctrl+C to sign out.`);
        } catch { stop("Invalid relay response."); }
      });
    });
  });
}

if (process.argv[2] === "login") login();
else if (process.argv[2] === "logout") {
  const client = createConnection(path, () => client.write("logout\n"));
  let reply = "";
  client.setTimeout(3000, () => client.destroy());
  client.on("data", data => { reply += data; });
  client.on("error", () => client.destroy());
  client.on("close", () => {
    if (reply === "ok\n") console.log("Signed out.");
    else { console.error("No response from local helper."); process.exitCode = 1; }
  });
}
