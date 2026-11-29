import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export interface Style { name: string; description: string; prompt: string }
export interface Loaded { styles: Style[]; broken: string[] }

export const DEFAULT = "Default";
export const PRESETS = fileURLToPath(new URL("./presets/", import.meta.url));

export const isDefault = (name: string) => name.toLowerCase() === DEFAULT.toLowerCase();

export function styleDirs(agentDir: string, home: string, cwd: string, trusted: boolean): string[] {
  return [
    PRESETS,
    join(home, ".claude", "output-styles"),
    join(agentDir, "output-styles"),
    ...(trusted ? [join(cwd, ".claude", "output-styles"), join(cwd, ".pi", "output-styles")] : []),
  ];
}

async function readStyle(path: string): Promise<Style> {
  const { frontmatter, body } = parseFrontmatter(await readFile(path, "utf8"));
  const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : basename(path, ".md");
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  return { name, description, prompt: body };
}

export async function loadStyles(dirs: string[]): Promise<Loaded> {
  const byName = new Map<string, Style>();
  const broken: string[] = [];
  for (const dir of dirs) {
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files.filter(file => file.endsWith(".md")).sort()) {
      try {
        const style = await readStyle(join(dir, file));
        if (!isDefault(style.name)) byName.set(style.name.toLowerCase(), style);
      } catch (error) {
        broken.push(`${join(dir, file)} (${(error as Error).message.split("\n")[0]})`);
      }
    }
  }
  return { styles: [...byName.values()], broken };
}

export const findStyle = (styles: Style[], name: string) => styles.find(style => style.name.toLowerCase() === name.toLowerCase());

export const section = (style: Style) =>
  `The user selected the "${style.name}" output style. Apply it to every reply. Where it conflicts with other guidance on how to write replies, the output style wins.\n\n${style.prompt}`;

export const REMINDER = "<system-reminder>An output style is active. Follow its guidelines in this reply.</system-reminder>";

export async function readChoice(path: string): Promise<string> {
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  const style = typeof value === "object" && value !== null && "style" in value ? value.style : undefined;
  if (typeof style !== "string") throw new Error(`${path} needs a string "style" field`);
  return style;
}

export async function saveChoice(path: string, style: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ style }, null, 2)}\n`);
}
