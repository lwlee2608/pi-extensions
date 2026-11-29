export interface Deps {
  fetch: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
}

const endpoint = "https://mcp.exa.ai/mcp";
const keyHint = "Set EXA_API_KEY for higher limits.";
export const timeoutMs = 30_000;

export async function timed<T>(what: string, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try { return await run(signal ? AbortSignal.any([signal, timeout]) : timeout); } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new Error(`${what} did not answer within ${timeoutMs / 1000} s`);
    throw error;
  }
}

export async function callExa(tool: string, args: Record<string, unknown>, deps: Deps): Promise<string> {
  const { status, ok, body } = await timed("Exa", deps.signal, async signal => {
    const response = await deps.fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(deps.apiKey ? { "x-api-key": deps.apiKey } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal,
    });
    return { status: response.status, ok: response.ok, body: await response.text() };
  });
  if (status === 429) throw new Error(`Exa rate limit reached. ${keyHint}`);
  if (!ok) throw new Error(`Exa returned HTTP ${status}: ${body.slice(0, 200)}`);
  return parseReply(body);
}

export function parseReply(body: string): string {
  const data = body.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).at(-1) ?? body;
  let message: { error?: { message?: string }; result?: { isError?: boolean; content?: { type: string; text?: string }[] } };
  try { message = JSON.parse(data); } catch { throw new Error(`Exa sent an unreadable reply: ${body.slice(0, 200)}`); }
  if (message.error) throw new Error(`Exa error: ${message.error.message ?? "unknown"}`);
  if (!message.result) throw new Error(`Exa sent no result: ${body.slice(0, 200)}`);
  const text = (message.result.content ?? []).flatMap(item => item.type === "text" && item.text ? [item.text] : []).join("\n");
  if (message.result.isError) throw new Error(/\b429\b|rate.?limit/i.test(text) ? `${text}\n${keyHint}` : text || "Exa returned an error.");
  return text;
}
