# CLAUDE.md — Samsung Notes MCP Server

## Project overview
- One line: read-only MCP server that lets Claude read Samsung Notes (typed text,
  PDFs, handwritten pages, voice-recording metadata) from the local Samsung Notes
  for Windows database. Many users are not developers — when helping one, explain
  things step by step and run commands for them.
- Language/runtime: Node.js >= 22.13, plain ESM JavaScript, no build step. `server.mjs` (entry,
  stdio/HTTP) + `src/` (`db.mjs`, `notes.mjs`, `render.mjs`, `tools.mjs`). Deps: `@modelcontextprotocol/sdk` 1.x,
  `zod`, `@twango/sdocx` (WASM, in-process), `sharp`, `music-metadata`, `fflate`; SQLite is the built-in `node:sqlite`.
  Rewritten from the original Python server (v1); tool names/params/JSON shapes are unchanged.
- License: GPL-3.0-or-later (sdocx is GPL and loaded in-process); original MIT notice in `NOTICE-MIT`.
- Tests: `npm test` (node:test; `test/fixture.mjs` builds a fake LocalState incl. a real sample .sdocx).
  This dev host may be Linux: run them in Docker `node:22`.
- Docs: `README.md` (user guide + technical notes). Installer: `install.bat` → `setup.ps1`

## Architecture
```
Galaxy Tab/phone → Samsung Cloud → Samsung Notes Windows app
  → %LOCALAPPDATA%\Packages\SAMSUNGELECTRONICSCoLtd.SamsungNotes_*\LocalState
      Storage.sqlite (note metadata + text)  +  wdoc\<uuid>\ (page JPGs, PDFs)
  → server.mjs
      stdio mode  → Claude Code (user scope) + Claude Desktop on this PC
      --http mode → 127.0.0.1:8788, secret URL path → Tailscale Funnel
                    → https://<device>.<tailnet>.ts.net/<secret>/mcp
                    → claude.ai custom connector (web + Galaxy Tab Claude app)
```

## Moving parts (where to look when debugging)
| Part | Location |
|---|---|
| Server | `server.mjs` + `src/tools.mjs` here; 11 tools, all read-only |
| Secret URL token | `http_secret.txt` here (gitignored; rotate = delete + restart task + re-add connector) |
| HTTP server log | `server.log` here (written in --http mode, also mirrored to stderr) |
| Auto-start (optional, remote setups only) | e.g. a Scheduled Task running `node server.mjs --http` at logon (`SamsungNotesMCP` in the commands below) |
| Tunnel | `& "C:\Program Files\Tailscale\tailscale.exe" funnel status` (`--bg 8788`, persists) |
| Claude Code registration | `claude mcp list` → `samsung-notes` (user scope, stdio) |
| Claude Desktop registration | `%APPDATA%\Claude\claude_desktop_config.json` → `mcpServers.samsung-notes` |
| Source DB (never write!) | `Storage.sqlite` under the Samsung Notes package LocalState |

## Debug commands
```powershell
# Is the HTTP server up?
Get-NetTCPConnection -LocalPort 8788 -State Listen
# Restart it
Stop-ScheduledTask -TaskName SamsungNotesMCP; Start-ScheduledTask -TaskName SamsungNotesMCP
# End-to-end public test (expects HTTP 200 + server name)
#   POST {"jsonrpc":"2.0","id":1,"method":"initialize",...} with
#   Accept: application/json, text/event-stream
#   to https://<funnel hostname from `tailscale funnel status`>/<secret from http_secret.txt>/mcp
# Quick check against the real notes (prints the folder count):
node server.mjs --self-test
# Point the server at another LocalState copy (tests use this):
$env:SAMSUNG_NOTES_DIR = "C:\path\to\LocalState"; node server.mjs --self-test
```

## Key decisions / hard-won gotchas (do not rediscover these)
- **OneNote/Graph API route is DEAD** for Samsung Notes (Microsoft retired the
  OneNote feed; Samsung notes never reach Graph-visible notebooks). Never suggest it.
- **Read-only is a hard rule**: DB is snapshot-copied to %TEMP% before reads
  (never lock the live DB); wdoc format is undocumented — writing risks corrupting sync.
- **421 from funnel**: server.mjs checks the Host header itself (localhost, 127.0.0.1 and
  the Tailscale DNSName from `tailscale status --json`); looked up in the background at
  startup (10 tries, 3 s apart) and again, throttled to once a minute, on any rejected request.
- **Encoding trap**: on non-UTF-8 Windows locales (e.g. Korean cp949) child-process output
  must be decoded as UTF-8 explicitly (`execFile(..., { encoding: "utf8" })`).
- **stdout is the MCP channel in stdio mode**: never `console.log` there; log to stderr.
  `--self-test`/`--help` are the only stdout writers.
- **node:sqlite ExperimentalWarning** is filtered in `src/db.mjs` (only that one warning);
  `node:sqlite` is imported dynamically after the filter is installed — keep it that way.
- **Handwriting**: pen strokes live in undocumented `.page`/`note.note` binaries.
  A note's `wdoc\<uuid>\` folder is an unzipped `.sdocx`; `src/render.mjs` zips it in
  memory (fflate, stored) → `DocumentSession` (`@twango/sdocx` WASM) → SVG → `sharp` JPEG.
  Parsed sessions are LRU-cached (3 notes, keyed by file paths+sizes+mtimes). sdocx clips
  to the note's page size (often 1080 px) but tablet strokes can use a 1600 px canvas —
  `growSvgToContent` grows the SVG viewport to the page's `content_bbox`; don't remove that.
  sdocx >= 1.2 moved per-object bboxes deeper in `inspection()`; use
  `inspection().layout.pages[i].page.content_bbox` (indexed by VISIBLE page). sdocx skips blank pages.
  Page order: `PageDB` by `_id`, else UUIDs parsed from `pageIdInfo.dat` ('$' +
  UTF-16LE). Fallback when sdocx fails: app cache `Thumbnail\<note-uuid>\<n>\<page-uuid>.jpeg`
  (~286 px; recent app versions may never write it — verified empty on one PC even
  after opening/scrolling). Page JPGs in `wdoc\<uuid>\` / `media\` (`N@` prefix =
  page order) are imported PDF/photo backgrounds WITHOUT strokes.
- **Voice recordings**: `.m4a` in `wdoc\<uuid>\media\` (`N@` prefix = order);
  NoteDB.VoiceName labels them; durations via `music-metadata`. Listed only — local
  transcription (faster-whisper) was tried in v1 and dropped as too slow.
- **Locked notes** are listed but content is encrypted; **freshness** depends on
  the Samsung Notes Windows app having synced (open the app to force it).

## Common failure modes
1. Tab/web can't connect → PC off, server task not running, or funnel off (check in that order)
2. New notes missing → Samsung Notes Windows app hasn't synced; open it once
3. 421 on public URL → funnel hostname changed (re-check `tailscale status --json` DNSName)
4. Everything broken after Samsung Notes app update → package folder name or DB
   schema changed; re-verify the glob and table columns (NoteDB, CategoryTreeDB, TextSearchDB)

## Don'ts
- Never write to Storage.sqlite or anything under the Samsung Notes package folder
- Never commit or print `http_secret.txt` contents into docs/chat logs
- Don't break stdio mode when changing HTTP mode (Claude Code/Desktop use stdio daily)
