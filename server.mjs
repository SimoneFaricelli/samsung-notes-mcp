#!/usr/bin/env node
/**
 * Samsung Notes MCP Server — local, read-only.
 *
 * Reads the Samsung Notes for Windows data directly:
 *   %LOCALAPPDATA%\Packages\SAMSUNGELECTRONICSCoLtd.SamsungNotes_*\LocalState
 *
 * Notes written on a Galaxy phone/tablet arrive there via Samsung Cloud sync,
 * so this server sees those too. No cloud API, no auth.
 *
 * Strictly read-only: Storage.sqlite is snapshotted to a temp copy before
 * every read, so the live database is never opened or locked, and note files
 * are never modified.
 *
 *   node server.mjs                 stdio (Claude Desktop / Claude Code)
 *   node server.mjs --http [--port N]   streamable HTTP on 127.0.0.1 (remote access)
 *   node server.mjs --self-test     print the folder count and exit
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { withDb } from "./src/db.mjs";
import { folderNames } from "./src/notes.mjs";
import { registerTools } from "./src/tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Where http_secret.txt and server.log live (overridable for tests).
const DATA_DIR = process.env.SAMSUNG_NOTES_MCP_HOME || HERE;
const VERSION = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version;

export function createMcpServer() {
  const server = new McpServer({ name: "samsung_notes", version: VERSION });
  registerTools(server);
  return server;
}

// ──────────────────────────────────────────────
// HTTP mode
// ──────────────────────────────────────────────

let logToFile = false;
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  process.stderr.write(line);
  if (logToFile) {
    try {
      appendFileSync(join(DATA_DIR, "server.log"), line, "utf8");
    } catch {
      // logging must never take the server down
    }
  }
}

/** The long random URL path segment that guards remote access. */
function httpSecret() {
  const file = join(DATA_DIR, "http_secret.txt");
  if (!existsSync(file)) writeFileSync(file, randomBytes(48).toString("base64url"), "ascii");
  return readFileSync(file, "ascii").trim();
}

function tailscaleBinary() {
  const win = "C:\\Program Files\\Tailscale\\tailscale.exe";
  return existsSync(win) ? win : "tailscale";
}

/** This PC's Tailscale DNS name (e.g. mypc.tail1234.ts.net), or null. */
function tailscaleDnsName() {
  return new Promise((resolve) => {
    execFile(
      tailscaleBinary(),
      ["status", "--json"],
      // explicit utf-8: Korean Windows would otherwise decode as cp949
      { encoding: "utf8", timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          log(`warning: Tailscale status failed (${err.message.split("\n")[0]})`);
          return resolve(null);
        }
        try {
          resolve(JSON.parse(stdout)?.Self?.DNSName?.replace(/\.$/, "") || null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function serveHttp(port) {
  logToFile = true;
  const secret = httpSecret();
  const mcpPath = `/${secret}/mcp`;

  // DNS-rebinding protection: only answer for localhost and this PC's
  // Tailscale Funnel hostname; anything else gets 421.
  const allowedHosts = new Set(["127.0.0.1", "localhost"]);
  let lastLookup = 0;
  const addTailscaleHost = async () => {
    lastLookup = Date.now();
    const name = await tailscaleDnsName();
    if (name && !allowedHosts.has(name.toLowerCase())) {
      allowedHosts.add(name.toLowerCase());
      log(`Tailscale DNS name allowed: ${name}`);
    }
    return Boolean(name);
  };
  // At logon Tailscale is often not ready yet: keep trying for ~30 s in the
  // background instead of blocking startup.
  (async () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      if (await addTailscaleHost()) return;
      log(`Tailscale not ready (attempt ${attempt}/10); retrying in 3s...`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    log("warning: gave up waiting for Tailscale DNS name; it will be looked up again on the next rejected request");
  })();

  const http = createServer(async (req, res) => {
    const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!allowedHosts.has(host)) {
      // The Funnel hostname may have appeared or changed since startup.
      if (Date.now() - lastLookup > 60_000) await addTailscaleHost();
      if (!allowedHosts.has(host)) {
        log(`rejected request for host ${host || "(none)"} (421)`);
        res.writeHead(421, { "content-type": "text/plain" }).end("Misdirected Request");
        return;
      }
    }
    const path = (req.url ?? "").split("?")[0];
    if (path !== mcpPath && path !== `${mcpPath}/`) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
      return;
    }
    // Stateless: a fresh server + transport per request.
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      log(`request failed: ${e?.stack ?? e}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end("Internal Server Error");
    }
  });

  await new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", resolve); // only the tunnel can reach it
  });
  log(`Serving on http://127.0.0.1:${port}/<secret from http_secret.txt>/mcp`);
}

// ──────────────────────────────────────────────
// Entry point
// ──────────────────────────────────────────────

async function main() {
  const { values } = parseArgs({
    options: {
      http: { type: "boolean", default: false },
      port: { type: "string", default: "8788" },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(
      "Usage: node server.mjs [--http [--port 8788]] [--self-test]\n" +
        "  (no flags)   serve over stdio for Claude Desktop / Claude Code\n" +
        "  --http       serve over streamable HTTP on 127.0.0.1 for remote access\n" +
        "  --self-test  print how many Samsung Notes folders are visible, then exit\n",
    );
    return;
  }
  if (values["self-test"]) {
    const count = withDb((con) => Object.keys(folderNames(con)).length);
    process.stdout.write(`${count}\n`);
    return;
  }
  if (values.http) {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid --port ${values.port}`);
    await serveHttp(port);
    return;
  }
  await createMcpServer().connect(new StdioServerTransport());
}

// Run only when started directly (tests import createMcpServer).
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((e) => {
    log(`fatal: ${e?.stack ?? e}`);
    process.exit(1);
  });
}
