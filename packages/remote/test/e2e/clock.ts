import { existsSync } from "node:fs";
import { homedir } from "node:os";

// Loaded only by the disposable Pi and helper processes (never the relay).
const now = Date.now;
const flag = `${homedir()}/advance-clock`;
Date.now = () => now() + (existsSync(flag) ? 13 * 3600000 : 0);
