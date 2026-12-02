// Database access: always a temp snapshot of Storage.sqlite, never the live file.
import { copyFileSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// node:sqlite prints an ExperimentalWarning on load. It would only go to
// stderr, but it confuses people reading MCP logs, so drop just that one.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
  if (type === "ExperimentalWarning" && String(warning).includes("SQLite")) return;
  return emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = await import("node:sqlite");

const APP_PACKAGE_PREFIX = "SAMSUNGELECTRONICSCoLtd.SamsungNotes_";

/** The Samsung Notes LocalState folder (or $SAMSUNG_NOTES_DIR if set). */
export function localStateDir() {
  if (process.env.SAMSUNG_NOTES_DIR) return process.env.SAMSUNG_NOTES_DIR;
  const packages = join(process.env.LOCALAPPDATA ?? "", "Packages");
  let matches = [];
  try {
    matches = readdirSync(packages).filter((n) => n.startsWith(APP_PACKAGE_PREFIX)).sort();
  } catch {
    // no Packages folder: not Windows, or no Store apps
  }
  if (!matches.length) {
    throw new Error(
      "Samsung Notes for Windows not found under %LOCALAPPDATA%\\Packages. " +
        "Install it from the Microsoft Store and sign in with your Samsung account.",
    );
  }
  return join(packages, matches[0], "LocalState");
}

// Per-process snapshot: Claude Desktop, Claude Code and the HTTP server may
// run this server simultaneously; sharing one snapshot file would let one
// process overwrite it mid-read in another.
const SNAPSHOT_PREFIX = "samsung_notes_mcp_snapshot_";
const SNAPSHOT = join(tmpdir(), `${SNAPSHOT_PREFIX}${process.pid}.sqlite`);
let snapshotStamp = -1;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Delete snapshots left behind by processes that are no longer running. */
function cleanupStaleSnapshots() {
  let names = [];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const name of names) {
    const m = name.match(/^samsung_notes_mcp_snapshot_(\d+)\.sqlite/);
    if (!m || Number(m[1]) === process.pid || pidAlive(Number(m[1]))) continue;
    try {
      unlinkSync(join(tmpdir(), name));
    } catch {
      // in use or already gone
    }
  }
}
cleanupStaleSnapshots();

/**
 * Open a connection to a temp snapshot of Storage.sqlite.
 *
 * The live DB (plus its -wal/-shm journals) is copied first, so the Samsung
 * Notes app never sees a lock from us. The copy is refreshed only when the
 * source has changed. Callers must close() the returned connection.
 */
export function connect() {
  const src = join(localStateDir(), "Storage.sqlite");
  if (!existsSync(src)) throw new Error(`Database not found: ${src}`);

  let stamp = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      stamp = Math.max(stamp, statSync(src + suffix).mtimeMs);
    } catch {
      // journal not present
    }
  }
  if (stamp !== snapshotStamp || !existsSync(SNAPSHOT)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(src + suffix)) copyFileSync(src + suffix, SNAPSHOT + suffix);
      else if (existsSync(SNAPSHOT + suffix)) unlinkSync(SNAPSHOT + suffix);
    }
    snapshotStamp = stamp;
  }
  return new DatabaseSync(SNAPSHOT);
}

/** Run fn(con) on a fresh snapshot connection and always close it. */
export function withDb(fn) {
  const con = connect();
  try {
    return fn(con);
  } finally {
    con.close();
  }
}
