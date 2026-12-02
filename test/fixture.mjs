// Builds a fake Samsung Notes LocalState folder for the tests.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unzipSync } from "fflate";
import sharp from "sharp";
import { fileURLToPath } from "node:url";

const ASSETS = fileURLToPath(new URL("assets", import.meta.url));

export const IDS = {
  school: "cat-school",
  physics: "cat-physics",
  work: "cat-work",
  hand: "11111111-1111-1111-1111-111111111111",
  text: "22222222-2222-2222-2222-222222222222",
  cache: "33333333-3333-3333-3333-333333333333",
  pageinfo: "44444444-4444-4444-4444-444444444444",
  locked: "55555555-5555-5555-5555-555555555555",
  dupA: "66666666-6666-6666-6666-666666666666",
  dupB: "77777777-7777-7777-7777-777777777777",
  deleted: "88888888-8888-8888-8888-888888888888",
  cachePage0: "aaaaaaaa-0000-0000-0000-000000000000",
  cachePage1: "aaaaaaaa-1111-1111-1111-111111111111",
  cachePage2: "aaaaaaaa-2222-2222-2222-222222222222",
  infoPage0: "bbbbbbbb-0000-0000-0000-000000000000",
  infoPage1: "bbbbbbbb-1111-1111-1111-111111111111",
};

const jpeg = (w, h, color = "#cc8844") =>
  sharp({ create: { width: w, height: h, channels: 3, background: color } }).jpeg().toBuffer();
const png = (w, h) =>
  sharp({ create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } })
    .png()
    .toBuffer();

/** A mono 16-bit PCM WAV of the given length. */
function wav(seconds, rate = 8000) {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** pageIdInfo.dat as Samsung writes it: '$' + UTF-16LE UUID, with some noise around. */
function pageIdInfo(uuids) {
  const parts = [Buffer.from([0, 1, 2, 3])];
  for (const u of uuids) parts.push(Buffer.from(`$${u}`, "utf16le"), Buffer.from([9, 9]));
  return Buffer.concat(parts);
}

function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export async function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), "sn-fixture-"));
  const wdoc = (id) => join(root, "wdoc", id);

  // Handwritten note: a real .sdocx unzipped into its wdoc folder.
  for (const [name, bytes] of Object.entries(unzipSync(readFileSync(join(ASSETS, "sample.sdocx"))))) {
    if (!name.endsWith("/")) put(join(wdoc(IDS.hand), name), bytes);
  }
  put(join(root, "thumbs", `${IDS.hand}.jpg`), await jpeg(400, 560));

  // Typed note with images, a PDF and a recording.
  put(join(wdoc(IDS.text), "media", "1@files_2.png"), await png(300, 200));
  put(join(wdoc(IDS.text), "media", "0@files_1.jpg"), await jpeg(3000, 1500));
  put(join(wdoc(IDS.text), "media", "doc.pdf"), "%PDF-1.4\n%%EOF\n");
  put(join(wdoc(IDS.text), "media", "0@voice.wav"), wav(1.5));
  put(join(wdoc(IDS.text), "note.note"), "not a real note");

  // Note whose stroke data can't be parsed: falls back to the app's cache.
  put(join(wdoc(IDS.cache), "garbage.bin"), "xx");
  put(join(root, "Thumbnail", IDS.cache, "0", `${IDS.cachePage1}.jpeg`), await jpeg(286, 400, "#112233"));
  put(join(root, "thumbs", `${IDS.cache}.jpg`), await jpeg(286, 400));

  // Phone note: no PageDB rows, page order from pageIdInfo.dat.
  put(join(wdoc(IDS.pageinfo), "garbage.bin"), "xx");
  put(join(wdoc(IDS.pageinfo), "pageIdInfo.dat"), pageIdInfo([IDS.infoPage0, IDS.infoPage1]));
  put(join(root, "Thumbnail", IDS.pageinfo, "0", `${IDS.infoPage1}.jpeg`), await jpeg(286, 400));

  const db = new DatabaseSync(join(root, "Storage.sqlite"));
  db.exec(`
    pragma journal_mode=wal;
    create table CategoryTreeDB (UUID text, ParentUUID text, DisplayName text, IsDeleted int);
    create table NoteDB (UUID text, Title text, CategoryUUID text, CreatedAt int, LastModifiedAt int,
      IsFavorite int, IsLocked int, DeletedStatus int, FilePath text, ThumbnailPath text,
      StrippedContent text, PDFTextContents text, InsertedTextboxContents text, StrokeTextContents text,
      VoiceName text);
    create table PageDB (_id integer primary key, UUID text, documentUUID text, isDeleted int, "index" int);
  `);
  const cat = db.prepare("insert into CategoryTreeDB values (?,?,?,0)");
  cat.run(IDS.school, null, "School​");
  cat.run(IDS.physics, IDS.school, "Physics");
  cat.run(IDS.work, null, "Work");
  db.prepare("insert into CategoryTreeDB values ('cat-gone', null, 'Gone', 1)").run();

  const note = db.prepare("insert into NoteDB values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const t0 = Date.UTC(2026, 0, 1);
  // UUID, Title, Category, Created, Modified, Fav, Locked, Deleted, FilePath, Thumb, typed, pdf, textbox, stroke, voice
  note.run(IDS.hand, "Physics lecture", IDS.physics, t0, t0 + 6e6, 1, 0, 0, wdoc(IDS.hand),
    join(root, "thumbs", `${IDS.hand}.jpg`), null, null, null, null, null);
  note.run(IDS.text, "Meeting 100% done_x", IDS.work, t0, t0 + 5e6, 0, 0, 0, wdoc(IDS.text), null,
    "Agenda: photosynthesis and\nbudget", "PDF body text", "  /  ", "", "Voice 001");
  note.run(IDS.cache, "Cached pages", IDS.school, t0, t0 + 4e6, 0, 0, 0, wdoc(IDS.cache),
    join(root, "thumbs", `${IDS.cache}.jpg`), "x".repeat(25_000), null, null, null, null);
  note.run(IDS.pageinfo, "Phone note", IDS.school, t0, t0 + 3e6, 0, 0, 0, wdoc(IDS.pageinfo), null,
    null, null, null, null, null);
  note.run(IDS.locked, "Secret diary", IDS.work, t0, t0 + 2e6, 0, 1, 0, null, null, null, null, null, null, null);
  note.run(IDS.dupA, "Duplicate A", IDS.work, t0, t0 + 1e6, 0, 0, 0, null, null, null, null, null, null, null);
  note.run(IDS.dupB, "Duplicate B", IDS.work, t0, t0 + 1e6, 0, 0, 0, null, null, null, null, null, null, null);
  note.run(IDS.deleted, "Deleted photosynthesis", IDS.work, t0, t0 + 9e6, 0, 0, 1, null, null,
    "photosynthesis", null, null, null, null);

  const page = db.prepare("insert into PageDB (UUID, documentUUID, isDeleted, \"index\") values (?,?,?,0)");
  page.run(IDS.cachePage0, IDS.cache, 0);
  page.run("deleted-page", IDS.cache, 1);
  page.run(IDS.cachePage1, IDS.cache, 0);
  page.run(IDS.cachePage2, IDS.cache, 0);
  db.close();
  return root;
}
