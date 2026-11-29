import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { display } from "./display.ts";
import type { Deps } from "./exa.ts";
import { read, type ReadResult } from "./read.ts";
import { fetchDescription, fetchParameters, searchDescription, searchParameters } from "./schema.ts";
import { search } from "./search.ts";

const annotations = { readOnlyHint: true, openWorldHint: true };

function deps(signal: AbortSignal | undefined): Deps {
  return { fetch: globalThis.fetch, apiKey: process.env.EXA_API_KEY || undefined, signal };
}

function text(result: AgentToolResult<unknown>): string {
  return display(result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n"));
}

function body(result: AgentToolResult<unknown>, expanded: boolean, theme: Theme): string {
  return expanded ? `\n${theme.fg("dim", text(result))}` : "";
}

function failure(result: AgentToolResult<unknown>, theme: Theme): Text {
  return new Text(theme.fg("error", text(result) || "Failed"), 0, 0);
}

export default function (pi: ExtensionAPI): void {
  const rawUrls = new Map<string, number>();
  pi.on("session_start", () => rawUrls.clear());
  pi.registerTool<typeof searchParameters, { count: number }>({
    name: "web_search", label: "Web search", description: searchDescription, parameters: searchParameters, annotations,
    async execute(_id, params, signal) {
      const result = await search(params.query, params.numResults ?? 5, deps(signal));
      return { content: [{ type: "text", text: result.text }], details: { count: result.count } };
    },
    renderCall(args, theme) {
      return new Text(`${theme.fg("toolTitle", theme.bold("Web search "))}${theme.fg("accent", display(args.query ?? ""))}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("muted", "Searching…"), 0, 0);
      if (context?.isError || !result.details) return failure(result, theme);
      const count = result.details.count;
      return new Text(theme.fg("success", `${count} result${count === 1 ? "" : "s"}`) + body(result, expanded, theme), 0, 0);
    },
  });

  pi.registerTool<typeof fetchParameters, Omit<ReadResult, "text">>({
    name: "web_fetch", label: "Web fetch", description: fetchDescription, parameters: fetchParameters, annotations,
    async execute(_id, params, signal) {
      const { text: output, ...details } = await read(params.url, params.offset ?? 0, { ...deps(signal), rawUrls });
      return { content: [{ type: "text", text: output }], details };
    },
    renderCall(args, theme) {
      const offset = args.offset ? theme.fg("muted", ` @${args.offset}`) : "";
      return new Text(`${theme.fg("toolTitle", theme.bold("Web fetch "))}${theme.fg("accent", display(args.url ?? ""))}${offset}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("muted", "Reading…"), 0, 0);
      if (context?.isError || !result.details) return failure(result, theme);
      const via = result.details.source === "direct" ? "raw" : "via Exa";
      const more = result.details.more ? theme.fg("muted", " · more") : "";
      return new Text(theme.fg("success", `${text(result).length.toLocaleString()} chars ${via}`) + more + body(result, expanded, theme), 0, 0);
    },
  });
}
