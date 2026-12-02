// Adds/updates the "samsung-notes" entry in Claude Desktop's config.
// Used by setup.ps1:  node scripts/register-desktop.mjs
// Backs the existing config up to claude_desktop_config.json.bak first.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const server = join(dirname(dirname(fileURLToPath(import.meta.url))), "server.mjs");
const cfgPath = join(process.env.APPDATA ?? "", "Claude", "claude_desktop_config.json");

let cfg = {};
if (existsSync(cfgPath)) {
  copyFileSync(cfgPath, `${cfgPath}.bak`);
  const text = readFileSync(cfgPath, "utf8").replace(/^﻿/, "");
  cfg = text.trim() ? JSON.parse(text) : {};
}
cfg.mcpServers ??= {};
cfg.mcpServers["samsung-notes"] = { command: process.execPath, args: [server] };
mkdirSync(dirname(cfgPath), { recursive: true });
writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
console.log(cfgPath);
