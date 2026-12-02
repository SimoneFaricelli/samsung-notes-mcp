// Helpers over NoteDB rows and a note's wdoc folder. Nothing here writes.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { localStateDir } from "./db.mjs";

export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"]);
export const AUDIO_EXTS = new Set([".m4a", ".3ga", ".amr", ".aac", ".mp3", ".wav", ".ogg"]);
const TEXT_LIMIT = 20_000; // chars per field; imported-PDF text can reach megabytes

/** Quote a user value the way the original Python error messages did. */
export const q = (s) => `'${String(s)}'`;

/** Strip zero-width characters Samsung Notes embeds in names. */
export function clean(s) {
  return (s ?? "").replace(/[​‌‍⁠﻿]/g, "").trim();
}

/** Escape SQL LIKE wildcards in user input (use with ESCAPE '\'). */
export function like(s) {
  return s.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** Epoch milliseconds -> "YYYY-MM-DD HH:MM" in local time. */
export function date(ms) {
  if (!ms) return "";
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const title = (r) => clean(r.Title) || "(untitled)";

export const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Map folder UUID -> full path like "Parent/Child". */
export function folderNames(con) {
  const rows = con
    .prepare("select UUID, ParentUUID, DisplayName from CategoryTreeDB where IsDeleted=0")
    .all();
  const byUuid = new Map(rows.map((r) => [r.UUID, [r.ParentUUID, clean(r.DisplayName) || "(unnamed)"]]));

  const path = (uuid, depth = 0) => {
    if (!byUuid.has(uuid) || depth > 10) return "";
    const [parent, name] = byUuid.get(uuid);
    const parentPath = byUuid.has(parent) ? path(parent, depth + 1) : "";
    return parentPath ? `${parentPath}/${name}` : name;
  };

  return Object.fromEntries([...byUuid.keys()].map((u) => [u, path(u)]));
}

/** Find a note by UUID, or by unique title substring as a fallback. */
export function resolveNote(con, noteId) {
  const row = con.prepare("select * from NoteDB where UUID=? and DeletedStatus=0").get(noteId);
  if (row) return row;
  const rows = con
    .prepare(
      "select * from NoteDB where DeletedStatus=0 and Title like ? escape '\\' order by LastModifiedAt desc",
    )
    .all(`%${like(noteId)}%`);
  if (rows.length === 1) return rows[0];
  if (!rows.length) throw new Error(`No note found with UUID or title matching ${q(noteId)}.`);
  const titles = rows.slice(0, 10).map((r) => `${r.Title} (id=${r.UUID})`);
  throw new Error(
    `Title ${q(noteId)} matches ${rows.length} notes — pass the UUID instead:\n${titles.join("\n")}`,
  );
}

/** Files at the top of a note folder plus those in its media/ subfolder. */
function noteFiles(noteDir) {
  if (!noteDir || !isDir(noteDir)) return [];
  const list = (d) => readdirSync(d).map((n) => join(d, n));
  const media = join(noteDir, "media");
  return [...list(noteDir), ...(isDir(media) ? list(media) : [])];
}

/** Sort by the '<index>@' page-order prefix, then by name. */
function byPageOrder(paths) {
  const key = (p) => {
    const m = basename(p).match(/^(\d+)@/);
    return m ? Number(m[1]) : 1e9;
  };
  return paths.sort((a, b) => key(a) - key(b) || (basename(a) < basename(b) ? -1 : basename(a) > basename(b) ? 1 : 0));
}

/**
 * Page/media images inside a note's wdoc folder, in page order. Files are
 * named '<index>@files_<timestamp>.jpg'. Older notes keep media at the top
 * level, newer ones in a 'media' subfolder.
 */
export function noteImages(noteDir) {
  return byPageOrder(noteFiles(noteDir).filter((p) => IMAGE_EXTS.has(extname(p).toLowerCase())));
}

/** Original PDF files imported into a note. */
export function notePdfs(noteDir) {
  return noteFiles(noteDir)
    .filter((p) => extname(p).toLowerCase() === ".pdf")
    .sort();
}

/** Voice recordings attached to a note, with the same '<index>@' order prefix. */
export function noteRecordings(noteDir) {
  return byPageOrder(noteFiles(noteDir).filter((p) => AUDIO_EXTS.has(extname(p).toLowerCase())));
}

/**
 * Page UUIDs of a note in true page order.
 *
 * PageDB.documentUUID groups a note's pages; ascending _id matches Samsung's
 * own page order (the `index` column is always 0). Some installs leave PageDB
 * empty (notes written on a phone/tablet and never opened on the PC); then the
 * order comes from pageIdInfo.dat, which stores each page UUID as a
 * '$'-prefixed UTF-16LE string.
 */
export function orderedPageUuids(con, documentUuid) {
  const pages = con
    .prepare("select UUID from PageDB where documentUUID=? and isDeleted=0 order by _id")
    .all(documentUuid)
    .map((r) => r.UUID);
  if (pages.length) return pages;
  const info = join(localStateDir(), "wdoc", documentUuid, "pageIdInfo.dat");
  if (!isFile(info)) return [];
  const raw = readFileSync(info).toString("latin1");
  return [...raw.matchAll(/\$\x00((?:[0-9a-f-]\x00){36})/g)].map((m) => m[1].replaceAll("\x00", ""));
}

/**
 * The app-rendered image (handwriting included) for one page, if cached:
 * Thumbnail\<note-uuid>\<n>\<page-uuid>.jpeg. Pages never viewed on this PC
 * have no such file; when several tiers exist the largest one wins.
 */
export function pageRenderPath(noteUuid, pageUuid) {
  const base = join(localStateDir(), "Thumbnail", noteUuid);
  if (!isDir(base)) return null;
  const hits = [];
  for (const entry of readdirSync(base)) {
    const sub = join(base, entry, `${pageUuid}.jpeg`);
    if (isFile(sub)) hits.push(sub);
  }
  const top = join(base, `${pageUuid}.jpeg`);
  if (isFile(top)) hits.push(top);
  if (!hits.length) return null;
  return hits.reduce((a, b) => (statSync(b).size > statSync(a).size ? b : a));
}

export const hasThumb = (r) => Boolean(r.ThumbnailPath && existsSync(r.ThumbnailPath));

/**
 * Cached handwriting image for 0-based `page`, or null if the app has not
 * rendered it. Page 0 falls back to the first-page thumbnail. Throws if
 * `page` is out of range.
 */
export function resolvePageRender(con, r, page) {
  const pages = orderedPageUuids(con, r.UUID);
  if (!pages.length) {
    // Older single-page notes have no PageDB rows; treat as one page.
    if (page === 0) return hasThumb(r) ? r.ThumbnailPath : null;
    throw new Error(`Note ${q(r.Title)} has 1 page (page must be 0).`);
  }
  if (!(page >= 0 && page < pages.length)) {
    throw new Error(`page must be 0..${pages.length - 1} (note has ${pages.length} pages).`);
  }
  const rendered = pageRenderPath(r.UUID, pages[page]);
  if (rendered) return rendered;
  if (page === 0 && hasThumb(r)) return r.ThumbnailPath;
  return null;
}

/** All readable text a note carries, by source (truncated if huge). */
export function texts(row) {
  const out = {};
  for (const [key, col] of [
    ["typed_text", "StrippedContent"],
    ["pdf_text", "PDFTextContents"],
    ["textbox_text", "InsertedTextboxContents"],
    ["handwriting_text", "StrokeTextContents"],
  ]) {
    let v = String(row[col] ?? "").trim();
    if (!v.replace(/^[/ \n\r\t]+|[/ \n\r\t]+$/g, "")) continue;
    if (v.length > TEXT_LIMIT) {
      v = `${v.slice(0, TEXT_LIMIT)}\n…[truncated — ${v.length.toLocaleString("en-US")} chars total]`;
    }
    out[key] = v;
  }
  return out;
}
