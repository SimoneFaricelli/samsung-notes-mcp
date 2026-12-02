// Images: handwriting pages drawn from stroke data with sdocx (WASM, in
// process), and plain JPEG downscaling for cached/imported images.
//
// A note's wdoc\<uuid>\ folder holds the same files as an exported .sdocx
// (which is a zip of them), so zipping it in memory lets the reverse-
// engineered sdocx renderer draw every page's pen strokes.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import sharp from "sharp";

let sdocx = null;

/** Load the sdocx WASM module on first use. */
async function loadSdocx() {
  if (!sdocx) {
    const mod = await import("@twango/sdocx");
    const wasm = new URL("sdocx_bg.wasm", import.meta.resolve("@twango/sdocx"));
    mod.initSync({ module: readFileSync(fileURLToPath(wasm)) });
    sdocx = mod;
  }
  return sdocx;
}

/** Every file under dir, with stats. */
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (entry.isFile()) out.push({ path: p, stat: statSync(p) });
  }
  return out;
}

// Parsing a big note takes seconds, and list_pages is usually followed by
// several get_page calls on the same note, so keep a few parsed sessions.
const CACHE_SIZE = 3;
const cache = new Map(); // noteDir -> { key, session }

/** A parsed sdocx DocumentSession for a note folder (cached while unchanged). */
export async function openNote(noteDir) {
  const files = walk(noteDir);
  const key = files.map((f) => `${f.path}:${f.stat.size}:${f.stat.mtimeMs}`).join("|");
  const hit = cache.get(noteDir);
  if (hit && hit.key === key) {
    cache.delete(noteDir); // refresh LRU position
    cache.set(noteDir, hit);
    return hit.session;
  }
  const { DocumentSession } = await loadSdocx();
  const entries = {};
  for (const f of files) {
    entries[relative(noteDir, f.path).split(sep).join("/")] = [readFileSync(f.path), { level: 0 }];
  }
  const session = new DocumentSession(zipSync(entries));
  if (hit) disposeQuietly(hit.session);
  cache.delete(noteDir);
  cache.set(noteDir, { key, session });
  while (cache.size > CACHE_SIZE) {
    const [oldest, { session: old }] = cache.entries().next().value;
    cache.delete(oldest);
    disposeQuietly(old);
  }
  return session;
}

function disposeQuietly(session) {
  try {
    session.free();
  } catch {
    // already freed
  }
}

/** Number of visible (non-blank) pages sdocx can draw for a note. */
export async function pageCount(noteDir) {
  return (await openNote(noteDir)).page_count;
}

/**
 * Grow an SVG page to cover every stroke. Pages written on a tablet can use a
 * wider canvas (e.g. 1600 px) than the note's page size (1080 px); sdocx clips
 * to the page size and would lose the right/bottom of the writing.
 *
 * page: { width, height, content_bbox?: {x_max, y_max}, background?: {width} }
 */
export function growSvgToContent(svg, page) {
  if (!page?.width || !page?.height) return svg;
  const pw = page.width;
  const ph = page.height;
  const box = page.content_bbox;
  const maxX = box ? box.x_max + 16 : 0;
  const maxY = box ? box.y_max + 16 : 0;
  const w = Math.ceil(Math.max(pw, page.background?.width ?? 0, maxX));
  const h = Math.ceil(Math.max(ph, (ph * w) / pw, maxY));
  if (w <= pw && h <= ph) return svg;

  // Resize the root <svg> and the full-page rects (background, clip path).
  const resize = (tag) =>
    tag
      .replace(/\bwidth="[^"]*"/, `width="${w}"`)
      .replace(/\bheight="[^"]*"/, `height="${h}"`);
  const num = (s) => Number(s);
  return svg
    .replace(/<svg\b[^>]*>/, (tag) => resize(tag).replace(/viewBox="[^"]*"/, `viewBox="0 0 ${w} ${h}"`))
    .replace(/<rect\b[^>]*>/g, (tag) => {
      const tw = tag.match(/\bwidth="([^"]*)"/)?.[1];
      const th = tag.match(/\bheight="([^"]*)"/)?.[1];
      return num(tw) === pw && num(th) === ph ? resize(tag) : tag;
    });
}

/** Geometry of visible page i: the layout entry, else the raw document page. */
function visiblePage(session, i) {
  const ins = session.inspection();
  return ins?.layout?.pages?.[i]?.page ?? ins?.document?.pages?.[i] ?? null;
}

/**
 * Draw visible page `page` (0-based) of a note as an SVG string, or return
 * null if it is out of range. Also returns the visible page count.
 */
export async function renderPageSvg(noteDir, page) {
  const session = await openNote(noteDir);
  const count = session.page_count;
  if (!(page >= 0 && page < count)) return { count, svg: null };
  const svg = growSvgToContent(session.render_svg(page, "light"), visiblePage(session, page));
  return { count, svg };
}

const jpeg = (buf) => ({ type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" });

/** Rasterize an SVG page to a JPEG MCP image content block, maxWidth px wide. */
export async function svgToImage(svg, maxWidth) {
  const svgWidth = Number(svg.match(/<svg\b[^>]*?\bwidth="([\d.]+)"/)?.[1]) || maxWidth;
  const density = Math.min(100000, Math.max(1, (72 * maxWidth) / svgWidth));
  const buf = await sharp(Buffer.from(svg), { density, unlimited: true })
    .resize({ width: maxWidth })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 80 })
    .toBuffer();
  return jpeg(buf);
}

/** Downscale an image file to at most maxWidth px wide, as a JPEG image block. */
export async function scaledJpeg(path, maxWidth) {
  const buf = await sharp(path)
    .rotate()
    .resize({ width: maxWidth, withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 80 })
    .toBuffer();
  return jpeg(buf);
}
