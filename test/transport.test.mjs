import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { growSvgToContent } from "../src/render.mjs";
import { buildFixture } from "./fixture.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
let fixture;
before(async () => {
  fixture = await buildFixture();
});

describe("growSvgToContent", () => {
  const svg =
    '<svg height="1527" viewBox="0.0 0.0 1080.0 1527.0" width="1080" xmlns="http://www.w3.org/2000/svg">' +
    '<rect fill="#fcfcfc" height="1527" width="1080" x="0" y="0"/>' +
    '<defs><clipPath id="c"><rect height="1527" width="1080" x="0" y="0"/></clipPath></defs>' +
    '<rect height="1527" width="50" x="0" y="0"/></svg>';

  test("unchanged when strokes fit the page", () => {
    const page = { width: 1080, height: 1527, content_bbox: { x_max: 900, y_max: 1200 } };
    assert.equal(growSvgToContent(svg, page), svg);
  });
  test("grows to strokes beyond the page, keeping aspect ratio", () => {
    const page = { width: 1080, height: 1527, content_bbox: { x_max: 1584, y_max: 400 } };
    const out = growSvgToContent(svg, page);
    // w = 1584 + 16 = 1600, h = 1527 * 1600 / 1080 = 2262.2 -> 2263
    assert.match(out, /^<svg height="2263" viewBox="0 0 1600 2263" width="1600"/);
    assert.equal(out.match(/<rect[^>]*height="2263" width="1600"/g).length, 2, "background + clip rect");
    assert.match(out, /<rect height="1527" width="50"/, "unrelated rects untouched");
  });
  test("grows to strokes below the page", () => {
    const page = { width: 1080, height: 1527, content_bbox: { x_max: 100, y_max: 2000 } };
    assert.match(growSvgToContent(svg, page), /viewBox="0 0 1080 2016"/);
  });
});

test("stdio: initialize, list tools, call one", async () => {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, SAMSUNG_NOTES_DIR: fixture },
      stderr: "pipe",
    }),
  );
  assert.equal(client.getServerVersion().name, "samsung_notes");
  assert.equal((await client.listTools()).tools.length, 11);
  const res = await client.callTool({ name: "samsung_notes_list_folders", arguments: {} });
  assert.equal(JSON.parse(res.content[0].text).folder_count, 3);
  await client.close();
});

describe("http", () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const home = mkdtempSync(join(tmpdir(), "sn-home-"));
  let proc;
  let secret;

  before(async () => {
    proc = spawn(process.execPath, [SERVER, "--http", "--port", String(port)], {
      env: { ...process.env, SAMSUNG_NOTES_DIR: fixture, SAMSUNG_NOTES_MCP_HOME: home, PATH: "/nonexistent" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    await new Promise((resolve, reject) => {
      let buf = "";
      proc.stderr.on("data", (d) => {
        buf += d;
        if (buf.includes("Serving on")) resolve();
      });
      proc.once("exit", (code) => reject(new Error(`server exited ${code}: ${buf}`)));
    });
    secret = readFileSync(join(home, "http_secret.txt"), "ascii").trim();
  });
  after(() => proc?.kill());

  const post = (path, host, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          port,
          path,
          method: "POST",
          headers: {
            host,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
        },
        (res) => {
          let text = "";
          res.on("data", (d) => (text += d));
          res.on("end", () => resolve({ status: res.statusCode, text }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const init = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "curl", version: "0" } },
  };

  test("secret is long and URL-safe", () => {
    assert.match(secret, /^[A-Za-z0-9_-]{64}$/);
  });
  test("initialize on the secret path -> 200", async () => {
    const res = await post(`/${secret}/mcp`, `localhost:${port}`, init);
    assert.equal(res.status, 200);
    assert.match(res.text, /"name":"samsung_notes"/);
  });
  test("stateless: tools/call works without a session", async () => {
    const res = await post(`/${secret}/mcp`, `127.0.0.1:${port}`, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "samsung_notes_recent", arguments: { top: 1 } },
    });
    assert.equal(res.status, 200);
    assert.match(res.text, /note_count/);
  });
  test("wrong path -> 404", async () => {
    assert.equal((await post("/mcp", `localhost:${port}`, init)).status, 404);
    assert.equal((await post(`/${secret}x/mcp`, `localhost:${port}`, init)).status, 404);
  });
  test("foreign Host -> 421", async () => {
    assert.equal((await post(`/${secret}/mcp`, "evil.example.com", init)).status, 421);
  });
  test("server.log is written", () => {
    assert.match(readFileSync(join(home, "server.log"), "utf8"), /Serving on/);
  });
});
