import { callExa, type Deps } from "./exa.ts";

const perResult = 1500;
const separator = /\n---\n+(?=Title:)/;

export interface SearchResult { text: string; count: number }

export async function search(query: string, numResults: number, deps: Deps): Promise<SearchResult> {
  const text = await callExa("web_search_exa", { query, objective: query, numResults }, deps);
  return compact(text, numResults);
}

export function compact(text: string, numResults: number): SearchResult {
  const results = text.split(separator).map(part => part.replace(/^(Published|Author): N\/A\n/gm, "").trim()).filter(Boolean);
  if (results.length === 0) return { text: "No results.", count: 0 };
  if (results.length === 1 && !/^Title:/m.test(results[0])) return { text: cut(results[0], perResult * numResults), count: 1 };
  return { text: results.map(part => cut(part, perResult)).join("\n\n---\n\n"), count: results.length };
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()} …` : text;
}
