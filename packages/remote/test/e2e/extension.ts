import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import remote from "../../src/index.ts";

// Simulate disabling the extension before reloading a live Pi process.
export default function extension(pi: ExtensionAPI) {
  if (!existsSync(`${homedir()}/disable-remote`)) remote(pi);
}
