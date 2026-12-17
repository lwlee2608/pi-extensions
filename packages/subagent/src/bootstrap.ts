import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";
import { isMcpTool } from "./mcp.ts";

// Child-only: the IPC descriptor exists only on a process started by our parent.
export default function (pi: ExtensionAPI): void {
  const token = process.env.PI_SUBAGENT_TOKEN;
  if (!token || !process.send) throw new Error("Subagent bootstrap requires its owning parent's IPC channel");
  const tools = JSON.parse(process.env.PI_SUBAGENT_TOOLS ?? "[]") as string[];
  // Pi treats unhandled registrations as errors. Accept them without connecting for non-MCP profiles.
  if (!tools.some(isMcpTool)) pi.on("mcp_servers_change", () => {});
  pi.on("session_start", async (_event, ctx) => {
    try {
      const provider = ctx.model?.provider;
      if (!provider) throw new Error("Child has no selected provider");
      const refreshed = await ctx.modelRegistry.refresh({ providers: [provider], allowNetwork: false, signal: AbortSignal.timeout(10_000) });
      if (refreshed.aborted || refreshed.errors.size) throw new Error(`Child provider initialization failed: ${[...refreshed.errors.values()].map(error => error.message).join("; ") || "timed out"}`);
    } catch (error) {
      process.send?.({ type: "subagent_ready", token, error: String(error) });
      return;
    }
    // Built-ins run after this session_start handler. Let MCP start before we wait for its tools.
    void finishStartup(ctx.sessionManager.getSessionId(), ctx.modelRegistry.getRegisteredProviderIds()).catch(error => {
      process.send?.({ type: "subagent_ready", token, error: String(error) });
    });
  });
  async function finishStartup(sessionId: string, registeredProviders: readonly string[]) {
    const missingTools = () => {
      const available = new Set(pi.getAllTools().map(t => t.name));
      return tools.filter(t => !available.has(t));
    };
    const deadline = performance.now() + 8_000;
    let missing = missingTools();
    while (missing.length && missing.every(isMcpTool) && performance.now() < deadline) {
      await delay(50);
      missing = missingTools();
    }
    const nested = pi.getAllTools().filter(t => /subagent|delegate/i.test(t.name));
    if (missing.length || nested.length) {
      process.send?.({ type: "subagent_ready", token, error: `Child tool setup failed: missing [${missing}], nested [${nested.map(t => t.name)}]` });
      return;
    }
    pi.setActiveTools(tools);
    process.send?.({ type: "subagent_ready", token, tools: pi.getActiveTools(), sessionId, registeredProviders });
  }
  pi.on("before_agent_start", () => { pi.setActiveTools(tools); });
  pi.on("tool_call", event => {
    if (!tools.includes(event.toolName)) return { block: true, reason: "Tool is outside the child launch contract" };
  });
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
  process.once("disconnect", () => { process.kill(process.pid, "SIGTERM"); });
}
