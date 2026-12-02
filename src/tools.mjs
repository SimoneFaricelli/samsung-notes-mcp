// The 11 MCP tools. Names, parameters, defaults and output shapes match the
// original Python server, so existing client setups keep working.
import { statSync } from "node:fs";
import { basename } from "node:path";
import { parseFile } from "music-metadata";
import { z } from "zod";
import { withDb } from "./db.mjs";
import {
  date,
  folderNames,
  hasThumb,
  like,
  noteImages,
  notePdfs,
  noteRecordings,
  orderedPageUuids,
  pageRenderPath,
  q,
  resolveNote,
  resolvePageRender,
  texts,
  title,
} from "./notes.mjs";
import { pageCount, renderPageSvg, scaledJpeg, svgToImage } from "./render.mjs";

const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));
const json = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const image = (block) => ({ content: [block] });
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const noteId = z.string().describe("note UUID (from list/search tools) or a unique title substring");
const maxWidth = z.number().int().default(1024).describe("image width in px (default 1024, max 2048)");

/** Duration in seconds from the container header, or null. */
async function audioSeconds(path) {
  try {
    const { format } = await parseFile(path, { duration: true, skipCovers: true });
    return format.duration ? Math.round(format.duration * 10) / 10 : null;
  } catch {
    return null;
  }
}

export function listNotes(folder = "", top = 50) {
  top = clamp(top, 1, 200);
  return withDb((con) => {
    const names = folderNames(con);
    let where = "DeletedStatus=0";
    const params = [];
    if (folder) {
      const f = folder.toLowerCase();
      const matches = Object.entries(names)
        .filter(([u, p]) => folder === u || p.toLowerCase().includes(f))
        .map(([u]) => u);
      if (!matches.length) {
        return { error: `No folder matching ${q(folder)}`, available: Object.values(names).sort() };
      }
      where += ` and CategoryUUID in (${matches.map(() => "?").join(",")})`;
      params.push(...matches);
    }
    const rows = con
      .prepare(
        `select UUID, Title, CategoryUUID, CreatedAt, LastModifiedAt, IsFavorite, IsLocked
         from NoteDB where ${where} order by LastModifiedAt desc limit ?`,
      )
      .all(...params, top);
    const notes = rows.map((r) => ({
      id: r.UUID,
      title: title(r),
      folder: names[r.CategoryUUID] ?? "",
      modified: date(r.LastModifiedAt),
      ...(r.IsFavorite ? { favorite: true } : {}),
      ...(r.IsLocked ? { locked: true } : {}),
    }));
    return { note_count: notes.length, notes };
  });
}

/** Register every tool on an McpServer. */
export function registerTools(server) {
  server.registerTool(
    "samsung_notes_list_folders",
    {
      description: "List all Samsung Notes folders with their note counts.",
      annotations: READ_ONLY,
    },
    () =>
      withDb((con) => {
        const names = folderNames(con);
        const counts = Object.fromEntries(
          con
            .prepare("select CategoryUUID as u, count(*) as n from NoteDB where DeletedStatus=0 group by CategoryUUID")
            .all()
            .map((r) => [r.u, r.n]),
        );
        const folders = Object.entries(names)
          .map(([uuid, path]) => ({ folder: path, uuid, notes: counts[uuid] ?? 0 }))
          .sort((a, b) => (a.folder.toLowerCase() < b.folder.toLowerCase() ? -1 : a.folder.toLowerCase() > b.folder.toLowerCase() ? 1 : 0));
        return json({ folder_count: folders.length, folders });
      }),
  );

  server.registerTool(
    "samsung_notes_list_notes",
    {
      description: "List notes, newest first.",
      inputSchema: {
        folder: z.string().default("").describe('folder name (e.g. "Math") or folder UUID; empty = all folders'),
        top: z.number().int().default(50).describe("max results (default 50, max 200)"),
      },
      annotations: READ_ONLY,
    },
    ({ folder, top }) => json(listNotes(folder, top)),
  );

  server.registerTool(
    "samsung_notes_recent",
    {
      description: "List the most recently modified notes.",
      inputSchema: { top: z.number().int().default(10).describe("max results (default 10, max 50)") },
      annotations: READ_ONLY,
    },
    ({ top }) => json(listNotes("", clamp(top, 1, 50))),
  );

  server.registerTool(
    "samsung_notes_read_note",
    {
      description:
        "Read a note: metadata plus all extractable text (typed text, text of imported PDFs, " +
        "text boxes). For handwritten pages use samsung_notes_list_pages / samsung_notes_get_page.",
      inputSchema: { note_id: noteId },
      annotations: READ_ONLY,
    },
    ({ note_id }) =>
      withDb((con) => {
        const r = resolveNote(con, note_id);
        const names = folderNames(con);
        const images = noteImages(r.FilePath);
        const recs = noteRecordings(r.FilePath);
        const result = {
          id: r.UUID,
          title: title(r),
          folder: names[r.CategoryUUID] ?? "",
          created: date(r.CreatedAt),
          modified: date(r.LastModifiedAt),
          page_image_count: images.length,
          ...texts(r),
        };
        if (recs.length) result.recording_count = recs.length;
        if (r.IsLocked) result.locked = true;
        result.hint =
          "For handwritten pages use samsung_notes_list_pages / samsung_notes_get_page " +
          "(rendered WITH pen strokes, all pages). samsung_notes_get_page_image / " +
          "samsung_notes_list_note_images return only imported PDF/photo backgrounds without strokes." +
          (recs.length ? " Voice recordings: samsung_notes_list_recordings." : "");
        return json(result);
      }),
  );

  server.registerTool(
    "samsung_notes_search",
    {
      description: "Search all notes by keyword across titles, typed text, PDF text and text boxes.",
      inputSchema: {
        query: z.string().describe('keyword to search for (e.g. "polynomial", "meeting minutes")'),
        top: z.number().int().default(20).describe("max results (default 20, max 50)"),
      },
      annotations: READ_ONLY,
    },
    ({ query, top }) =>
      withDb((con) => {
        top = clamp(top, 1, 50);
        const names = folderNames(con);
        const pattern = `%${like(query)}%`;
        const rows = con
          .prepare(
            `select UUID, Title, CategoryUUID, LastModifiedAt,
                    (coalesce(StrippedContent,'') || ' ' || coalesce(PDFTextContents,'')
                     || ' ' || coalesce(InsertedTextboxContents,'')) as alltext
             from NoteDB
             where DeletedStatus=0 and (Title like ? escape '\\' or StrippedContent like ? escape '\\'
                   or PDFTextContents like ? escape '\\' or InsertedTextboxContents like ? escape '\\')
             order by LastModifiedAt desc limit ?`,
          )
          .all(pattern, pattern, pattern, pattern, top);
        const results = rows.map((r) => {
          const item = {
            id: r.UUID,
            title: title(r),
            folder: names[r.CategoryUUID] ?? "",
            modified: date(r.LastModifiedAt),
          };
          const text = r.alltext;
          const pos = text.toLowerCase().indexOf(query.toLowerCase());
          if (pos >= 0) item.match = `…${text.slice(Math.max(0, pos - 40), pos + 60).replaceAll("\n", " ")}…`;
          return item;
        });
        return json({ query, result_count: results.length, results });
      }),
  );

  server.registerTool(
    "samsung_notes_list_note_images",
    {
      description: "List a note's page/media image files (paths on disk, page order).",
      inputSchema: { note_id: noteId },
      annotations: READ_ONLY,
    },
    ({ note_id }) =>
      withDb((con) => {
        const r = resolveNote(con, note_id);
        const images = noteImages(r.FilePath);
        return json({
          id: r.UUID,
          title: title(r),
          image_count: images.length,
          images: images.map((p, i) => ({ page: i, file: p, size_kb: Math.round(statSync(p).size / 1024) })),
          imported_pdfs: notePdfs(r.FilePath),
          note:
            "These are imported PDF/photo backgrounds; pen strokes are not rendered into them. " +
            "For handwritten pages (all pages, with strokes) use samsung_notes_list_pages / samsung_notes_get_page.",
        });
      }),
  );

  server.registerTool(
    "samsung_notes_get_page_image",
    {
      description: "Return one page/media image of a note, downscaled for viewing.",
      inputSchema: {
        note_id: noteId,
        page: z.number().int().default(0).describe("0-based page index (see samsung_notes_list_note_images)"),
        max_width: maxWidth,
      },
      annotations: READ_ONLY,
    },
    async ({ note_id, page, max_width }) => {
      const r = withDb((con) => resolveNote(con, note_id));
      const images = noteImages(r.FilePath);
      if (!images.length) throw new Error(`Note ${q(r.Title)} has no page images.`);
      if (!(page >= 0 && page < images.length)) {
        throw new Error(`page must be 0..${images.length - 1} (note has ${images.length} images).`);
      }
      return image(await scaledJpeg(images[page], clamp(max_width, 64, 2048)));
    },
  );

  server.registerTool(
    "samsung_notes_get_thumbnail",
    {
      description:
        "Return the note's first-page thumbnail as rendered by the app — this includes pen strokes / handwriting.",
      inputSchema: { note_id: noteId, max_width: maxWidth },
      annotations: READ_ONLY,
    },
    async ({ note_id, max_width }) => {
      const r = withDb((con) => resolveNote(con, note_id));
      if (!hasThumb(r)) throw new Error(`Note ${q(r.Title)} has no rendered thumbnail.`);
      return image(await scaledJpeg(r.ThumbnailPath, clamp(max_width, 64, 2048)));
    },
  );

  server.registerTool(
    "samsung_notes_list_pages",
    {
      description:
        "List a note's pages in order and whether each one's handwriting image is available right now.\n\n" +
        "Unlike the imported backgrounds from samsung_notes_list_note_images, these pages include your " +
        "pen strokes. Every non-blank page is drawn from the note's stroke data; if that fails, only pages " +
        "the Samsung Notes Windows app has cached (opened and scrolled past on this PC) are available.\n\n" +
        "Use samsung_notes_get_page(note_id, page) to fetch an available page.",
      inputSchema: { note_id: noteId },
      annotations: READ_ONLY,
    },
    async ({ note_id }) => {
      const { r, folder, pageUuids } = withDb((con) => {
        const r = resolveNote(con, note_id);
        return { r, folder: folderNames(con)[r.CategoryUUID] ?? "", pageUuids: orderedPageUuids(con, r.UUID) };
      });
      const head = { id: r.UUID, title: title(r), folder };
      if (r.FilePath && !r.IsLocked) {
        try {
          const count = await pageCount(r.FilePath);
          return json({
            ...head,
            page_count: count,
            handwriting_images_available: count,
            pages: Array.from({ length: count }, (_, i) => ({ page: i, available: true })),
            hint: "Blank pages are skipped. Use samsung_notes_get_page(note_id, page) to view any page.",
          });
        } catch {
          // fall back to the app's render cache below
        }
      }
      let pages;
      if (!pageUuids.length) {
        // Single-page note with no PageDB rows: the first-page thumbnail is it.
        pages = [{ page: 0, available: hasThumb(r) }];
      } else {
        pages = pageUuids.map((pu, i) => ({ page: i, available: pageRenderPath(r.UUID, pu) !== null }));
        // Page 0 always falls back to the high-res first-page thumbnail.
        if (!pages[0].available && hasThumb(r)) pages[0].available = true;
      }
      const available = pages.filter((p) => p.available).length;
      return json({
        ...head,
        page_count: pages.length,
        handwriting_images_available: available,
        pages,
        hint:
          available < pages.length
            ? `${pages.length - available} page(s) are not rendered yet. Open this note in Samsung Notes ` +
              "on Windows and scroll through every page once, then they become available. Then use " +
              "samsung_notes_get_page(note_id, page)."
            : "Use samsung_notes_get_page(note_id, page) to view any page.",
      });
    },
  );

  server.registerTool(
    "samsung_notes_get_page",
    {
      description:
        "Return one page of a note INCLUDING handwriting / pen strokes — the way to read handwritten pages.\n\n" +
        "Page order matches samsung_notes_list_pages. Any page is drawn straight from the note's stroke " +
        "data at max_width. If that fails, this falls back to the Samsung Notes app's own cache: low " +
        "resolution (~286 px) and only for pages opened/scrolled in the Windows app; page 0 falls back " +
        "to the first-page thumbnail.",
      inputSchema: {
        note_id: noteId,
        page: z.number().int().default(0).describe("0-based page index (see samsung_notes_list_pages)"),
        max_width: maxWidth,
      },
      annotations: READ_ONLY,
    },
    async ({ note_id, page, max_width }) => {
      const width = clamp(max_width, 64, 2048);
      const r = withDb((con) => resolveNote(con, note_id));
      if (r.FilePath && !r.IsLocked) {
        let rendered = null;
        try {
          rendered = await renderPageSvg(r.FilePath, page);
        } catch {
          // fall back to the app's render cache below
        }
        if (rendered) {
          if (rendered.svg === null) {
            throw new Error(
              rendered.count
                ? `page must be 0..${rendered.count - 1} (note has ${rendered.count} non-blank pages).`
                : `Note ${q(r.Title)} has no non-blank pages.`,
            );
          }
          return image(await svgToImage(rendered.svg, width));
        }
      }
      const path = withDb((con) => resolvePageRender(con, r, page));
      if (path === null) {
        throw new Error(
          `Page ${page} of ${q(r.Title)} has not been rendered yet. Open this note in Samsung Notes ` +
            "on Windows and scroll through to that page once, then try again. " +
            "(samsung_notes_list_pages shows which pages are ready.)",
        );
      }
      return image(await scaledJpeg(path, width));
    },
  );

  server.registerTool(
    "samsung_notes_list_recordings",
    {
      description:
        "List a note's voice recordings (audio attached in Samsung Notes), in order, with durations " +
        "and the audio file path on this PC.",
      inputSchema: { note_id: noteId },
      annotations: READ_ONLY,
    },
    async ({ note_id }) => {
      const r = withDb((con) => resolveNote(con, note_id));
      const recs = noteRecordings(r.FilePath);
      const recordings = [];
      for (const [i, p] of recs.entries()) {
        recordings.push({
          recording: i,
          file: basename(p),
          path: p,
          size_mb: Math.round(statSync(p).size / 104_857.6) / 10,
          duration_seconds: await audioSeconds(p),
        });
      }
      return json({ id: r.UUID, title: title(r), recording_count: recs.length, recordings });
    },
  );
}

