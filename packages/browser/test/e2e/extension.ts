import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../chrome/", import.meta.url));

function set(text: string, name: string, value: number): string {
  const line = new RegExp(`^const ${name} = [\\d._]+;$`, "m");
  if (!line.test(text)) throw new Error(`chrome/background.js no longer declares ${name} as a plain constant.`);
  return text.replace(line, `const ${name} = ${value};`);
}

export async function copyExtension(dir: string, settings: { RECONNECT_MS: number; RECONNECT_MAX_MS: number; NAVIGATE_WAIT_MS: number; MIN_PROTOCOL?: number; PROTOCOL?: number }, from = source): Promise<string> {
  await cp(from, dir, { recursive: true });
  const path = join(dir, "background.js");
  await writeFile(path, Object.entries(settings).reduce((text, [name, value]) => set(text, name, value), await readFile(path, "utf8")));
  return dir;
}

export async function released(tag: string, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: source, encoding: "utf8" }).trim();
  execFileSync("tar", ["-x", "-f", "-", "-C", dir], { input: execFileSync("git", ["archive", "--format=tar", `${tag}:packages/browser`], { cwd: root }) });
  return dir;
}
