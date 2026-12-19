import { createConnection, type Socket } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import QRCode from "qrcode";
import { conversation } from "./conversation.ts";
import { local, receive, send, validLabel } from "./local.ts";

export default function remote(pi: ExtensionAPI) {
  let share: Socket | undefined;
  let alive = true;
  const sockets = new Set<Socket>();
  let timer: NodeJS.Timeout | undefined;
  let previous: string | undefined;
  const snapshot = conversation(pi, ctx => {
    if (!share || timer) return;
    // Streaming hooks never wait for the helper, read history or enqueue tokens.
    timer = setTimeout(() => {
      timer = undefined;
      if (share) publish(share, "update", ctx);
    }, 200);
  });
  function publish(socket: Socket, type: "share" | "update", ctx: ExtensionContext) {
    try {
      const name = (pi.getSessionName() || "Untitled").slice(0, 128);
      const state = { name, busy: !ctx.isIdle(), conversation: snapshot(ctx) };
      const serialized = JSON.stringify(state);
      if (type === "update" && serialized === previous) return;
      previous = serialized;
      send(socket, { type, ...state });
    } catch { socket.destroy(); }
  }
  pi.on("session_shutdown", (_, ctx) => {
    alive = false;
    clearTimeout(timer);
    previous = undefined;
    share = undefined;
    for (const socket of sockets) socket.destroy();
    ctx.ui.setWidget("remote", undefined);
    ctx.ui.setWidget("remote-pair", undefined);
  });

  pi.registerCommand("remote", {
    description: "Share or unshare this terminal, pair a phone or revoke access",
    async handler(args, ctx) {
      if (ctx.mode !== "tui" || !alive) return;
      const action = args.trim() || await ctx.ui.select("Pi Remote", [share ? "unshare" : "share", "pair", "revoke"]);
      if (!action || !alive) return;
      const ui = ctx.ui;
      if (action === "unshare") {
        previous = undefined;
        share?.destroy();
        share = undefined;
        ui.setWidget("remote", undefined);
        return;
      }
      if (action === "share" && share) return ui.notify("Already sharing this terminal.", "info");
      if (!["share", "pair", "revoke"].includes(action)) return ui.notify("Use /remote share, unshare, pair or revoke.", "warning");
      let phoneLabel: string | undefined;
      if (action === "pair") {
        phoneLabel = (await ui.input("Local phone label (1–32 letters, digits, spaces or . _ ' -)"))?.trim();
        if (!alive || phoneLabel === undefined) return;
        if (!validLabel(phoneLabel)) return ui.notify("Invalid phone label. Try /remote pair again.", "warning");
      }
      const socket = createConnection(local().path);
      sockets.add(socket);
      const controller = new AbortController();
      const signal = controller.signal;
      let done = false;
      socket.setTimeout(3000, () => socket.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        controller.abort();
        if (!alive) return;
        if (share === socket) {
          previous = undefined;
          share = undefined;
          ui.setWidget("remote", undefined);
          ui.notify("Sharing stopped. Check the local helper.", "warning");
        } else if (!done && action !== "share") ui.notify("Request failed or expired. Check the local helper and retry.", "warning");
      });
      if (action === "share") {
        share = socket;
        publish(socket, "share", ctx);
      } else send(socket, { type: action === "pair" ? "invite" : "devices" });

      async function reply(msg: any) {
        if (!alive || signal.aborted) return;
        if (msg.type === "shared" && share === socket) {
          socket.setTimeout(0);
          ui.setWidget("remote", [`● Shared with paired phones · @${msg.login} · /remote unshare`]);
        } else if (msg.type === "invitation") {
          socket.setTimeout(0);
          const qr = await QRCode.toString(`PIREMOTE:${msg.code}`, { type: "terminal", small: true });
          if (!alive || signal.aborted) return;
          const label = `@${msg.login} · Computer ${msg.computer} · 2 min`;
          const code = `Or enter: ${msg.code.match(/.{4}/g).join("-")}`;
          // Pi truncates string-array widgets to ten rows, cutting off the QR.
          ui.setWidget("remote-pair", () => ({
            render(width) {
              const lines = width >= 32 ? qr.trimEnd().split("\n") : [];
              return [...lines, ...label.match(new RegExp(`.{1,${width}}`, "g"))!, ...code.match(new RegExp(`.{1,${width}}`, "g"))!];
            },
            invalidate() {},
          }));
          const pin = await ui.input("Pair this phone for read access? Enter the 8 digits shown on it", undefined, { signal });
          if (!alive) return;
          ui.setWidget("remote-pair", undefined);
          if (!pin) { done = true; socket.destroy(); }
          else send(socket, { type: "approve", pin: pin.trim(), label: phoneLabel });
        } else if (msg.type === "paired" || msg.type === "revoked") {
          done = true;
          ui.notify(msg.type === "paired" ? `Paired ${phoneLabel} · ${msg.id}.` : msg.all ? "All phones revoked." : "Phone revoked.", "info");
        } else if (msg.type === "devices") {
          socket.setTimeout(0);
          const phones: { id: string; label?: string; pairedAt?: string }[] = msg.phones;
          const options = phones.map(p => `${p.label ?? "Unlabelled"} · ${p.pairedAt?.slice(0, 10) ?? "Unknown date"} · ${p.id}`);
          const all = "Revoke all phones";
          if (!phones.length) ui.notify("No paired phones.", "info");
          const choice = phones.length && await ui.select(`Revoke a phone for @${msg.login}`, [...options, all], { signal });
          const target = choice === all ? `all phones for @${msg.login} on this computer` : choice;
          if (alive && choice && await ui.confirm("Revoke access?", `Disconnect ${target} and require new pairing?`, { signal })) {
            send(socket, { type: "revoke", id: choice === all ? "all" : phones[options.indexOf(choice)].id });
          } else {
            done = true;
            socket.destroy();
          }
        }
      }
      receive(socket, msg => { void reply(msg).catch(() => socket.destroy()); });
    },
  });
}
