import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../chrome/", import.meta.url));

export async function zipExtension(dir = fileURLToPath(new URL("../dist/", import.meta.url))): Promise<string> {
  const { key, ...manifest } = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
  const out = resolve(dir, `pi-browser-${manifest.version}.zip`);
  const staging = await mkdtemp(join(tmpdir(), "pi-browser-zip-"));
  try {
    await cp(source, staging, { recursive: true, filter: path => !path.endsWith(".DS_Store") });
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await mkdir(dirname(out), { recursive: true });
    await rm(out, { force: true });
    execFileSync("zip", ["-q", "-r", "-X", out, "."], { cwd: staging });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await zipExtension(process.argv[2]));
