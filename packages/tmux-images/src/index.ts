import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Image, Text } from "@earendil-works/pi-tui";
import { installPatch } from "./patch.ts";
import { SAMPLE } from "./sample.ts";

const WIDGET = "tmux-image-test";

export default function (pi: ExtensionAPI): void {
  let dispose: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    dispose?.();
    dispose = undefined;
    if (ctx.mode !== "tui" || !process.env.TMUX) return;
    if (getCapabilities().images !== "kitty") {
      ctx.ui.notify("Tmux images: start Pi with PI_IMAGE_PROTOCOL=kitty. No patch applied.", "warning");
      return;
    }
    try { dispose = installPatch(); }
    catch (error) {
      ctx.ui.notify(`Tmux images: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET, undefined);
    dispose?.();
    dispose = undefined;
  });
  pi.registerCommand("tmux-image-test", {
    description: "Show red/green/blue image bars without a model call; use clear to remove",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (args.trim() === "clear") { ctx.ui.setWidget(WIDGET, undefined); return; }
      if (!dispose) {
        ctx.ui.notify("Tmux images is inactive. Start Pi inside tmux with PI_IMAGE_PROTOCOL=kitty and this extension.", "warning");
        return;
      }
      ctx.ui.setWidget(WIDGET, (_tui, theme) => {
        const box = new Container();
        box.addChild(new Text("Expected: red, green, blue bars. /tmux-image-test clear removes them.", 0, 0));
        box.addChild(new Image(SAMPLE, "image/png", { fallbackColor: text => theme.fg("dim", text) }, { maxWidthCells: 24, maxHeightCells: 6 }));
        return box;
      });
    },
  });
}
