import { createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { challenge, secret } from "./auth.ts";
import { local, receive, send } from "./local.ts";
import { helper } from "./helper.ts";
import { maxHelperFrame } from "./protocol.ts";

const { directory, path } = local();

function login() {
  const relay = new URL(process.env.PI_REMOTE_RELAY ?? "http://127.0.0.1:8787");
  const local = relay.protocol === "http:" && relay.hostname === "127.0.0.1";
  if ((!local && relay.protocol !== "https:") || relay.href !== `${relay.origin}/`) throw new Error("Expected HTTPS relay origin");
  const verifier = secret();
  let socket: WebSocket | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let input: ReturnType<typeof createInterface> | undefined;
  const clients = new Set<Socket>();
  let host: Awaited<ReturnType<typeof helper>> | undefined;
  const ipc = createServer(client => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.setTimeout(2000, () => client.destroy());
    receive(client, command => {
      if (command.type === "logout") {
        clients.delete(client);
        client.end("ok\n");
        stop();
      } else if (host && ipc.listening) host.local(client, command);
      else client.destroy();
    });
  });
  function stop(error?: string) {
    if (!ipc.listening) return;
    ipc.close();
    host?.stop();
    for (const client of clients) client.destroy();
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
      const origin = relay.origin;
      relay.protocol = local ? "ws:" : "wss:";
      const ws = socket = new WebSocket(`${relay.origin}/v1/computer`, {
        headers: { Authorization: `Bearer ${code}.${verifier}` }, handshakeTimeout: 10000,
        maxPayload: maxHelperFrame, perMessageDeflate: false,
      });
      input?.close();
      deadline = setTimeout(() => stop("Relay timed out. Start login again."), 35000);
      socket.on("ping", () => deadline?.refresh());
      socket.on("error", () => stop("Sign-in failed. Start login again."));
      socket.on("close", () => stop("Disconnected. Start login again."));
      socket.once("message", async data => {
        try {
          const { account, id } = JSON.parse(data.toString());
          if (!Number.isSafeInteger(account.id) || typeof account.login !== "string" || !/^[\w-]{1,100}$/.test(account.login) || typeof id !== "string" || !/^[\w-]{43}$/.test(id)) throw new Error();
          host = await helper(directory, origin, account, id, frame => {
            if (ws.bufferedAmount > 131072) return ws.terminate();
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
          });
          if (!ipc.listening) return host.stop();
          ws.on("message", frame => {
            try { host?.remote(JSON.parse(frame.toString())); } catch { ws.terminate(); }
          });
          console.log(`Signed in as @${account.login}. Computer ${id.slice(0, 8)} is online. Press Ctrl+C to sign out.`);
        } catch { stop("Invalid relay response."); }
      });
    });
  });
}

if (process.argv[2] === "login") login();
else if (process.argv[2] === "logout") {
  const client = createConnection(path, () => send(client, { type: "logout" }));
  let reply = "";
  client.setTimeout(3000, () => client.destroy());
  client.on("data", data => { reply += data; });
  client.on("error", () => client.destroy());
  client.on("close", () => {
    if (reply === "ok\n") console.log("Signed out.");
    else { console.error("No response from local helper."); process.exitCode = 1; }
  });
}
