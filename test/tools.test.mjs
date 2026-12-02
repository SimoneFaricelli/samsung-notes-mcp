import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { buildFixture, IDS } from "./fixture.mjs";

let client;
let server;

before(async () => {
  process.env.SAMSUNG_NOTES_DIR = await buildFixture();
  const { createMcpServer } = await import("../server.mjs");
  server = createMcpServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});
after(() => client?.close());

const call = (name, args = {}) => client.callTool({ name, arguments: args });
async function data(name, args) {
  const res = await call(name, args);
  assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
  return JSON.parse(res.content[0].text);
}
async function error(name, args) {
  const res = await call(name, args);
  assert.equal(res.isError, true, `${name} should fail`);
  return res.content[0].text;
}
async function img(name, args) {
  const res = await call(name, args);
  assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
  const [block] = res.content;
  assert.equal(block.type, "image");
  assert.equal(block.mimeType, "image/jpeg");
  return sharp(Buffer.from(block.data, "base64")).metadata();
}

test("lists all 11 tools, read-only", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "samsung_notes_get_page",
    "samsung_notes_get_page_image",
    "samsung_notes_get_thumbnail",
    "samsung_notes_list_folders",
    "samsung_notes_list_note_images",
    "samsung_notes_list_notes",
    "samsung_notes_list_pages",
    "samsung_notes_list_recordings",
    "samsung_notes_read_note",
    "samsung_notes_recent",
    "samsung_notes_search",
  ]);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true, t.name);
});

test("list_folders: nested paths, counts, zero-width chars stripped, deleted folders hidden", async () => {
  const d = await data("samsung_notes_list_folders");
  assert.equal(d.folder_count, 3);
  assert.deepEqual(
    d.folders.map((f) => [f.folder, f.notes]),
    [["School", 2], ["School/Physics", 1], ["Work", 4]],
  );
});

describe("list_notes / recent", () => {
  test("newest first, flags, deleted excluded", async () => {
    const d = await data("samsung_notes_list_notes");
    assert.equal(d.note_count, 7);
    assert.equal(d.notes[0].id, IDS.hand);
    assert.equal(d.notes[0].favorite, true);
    assert.equal(d.notes[0].folder, "School/Physics");
    assert.match(d.notes[0].modified, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    assert.equal(d.notes.find((n) => n.id === IDS.locked).locked, true);
    assert.ok(!d.notes.some((n) => n.id === IDS.deleted));
  });
  test("folder filter by name substring matches subfolders", async () => {
    const d = await data("samsung_notes_list_notes", { folder: "school" });
    assert.deepEqual(d.notes.map((n) => n.id).sort(), [IDS.hand, IDS.cache, IDS.pageinfo].sort());
  });
  test("folder filter by UUID", async () => {
    const d = await data("samsung_notes_list_notes", { folder: IDS.physics });
    assert.deepEqual(d.notes.map((n) => n.id), [IDS.hand]);
  });
  test("unknown folder lists available ones", async () => {
    const d = await data("samsung_notes_list_notes", { folder: "nope" });
    assert.equal(d.error, "No folder matching 'nope'");
    assert.deepEqual(d.available, ["School", "School/Physics", "Work"]);
  });
  test("top is clamped", async () => {
    assert.equal((await data("samsung_notes_list_notes", { top: 0 })).note_count, 1);
    assert.equal((await data("samsung_notes_recent", { top: 2 })).note_count, 2);
    assert.equal((await data("samsung_notes_recent", { top: 500 })).note_count, 7);
  });
});

describe("read_note", () => {
  test("by UUID: texts, images, recordings", async () => {
    const d = await data("samsung_notes_read_note", { note_id: IDS.text });
    assert.equal(d.title, "Meeting 100% done_x");
    assert.equal(d.folder, "Work");
    assert.equal(d.typed_text, "Agenda: photosynthesis and\nbudget");
    assert.equal(d.pdf_text, "PDF body text");
    assert.ok(!("textbox_text" in d), "slash-only text is skipped");
    assert.ok(!("handwriting_text" in d));
    assert.equal(d.page_image_count, 2);
    assert.equal(d.recording_count, 1);
    assert.match(d.hint, /samsung_notes_list_recordings/);
  });
  test("by title substring, huge text truncated", async () => {
    const d = await data("samsung_notes_read_note", { note_id: "cached" });
    assert.equal(d.id, IDS.cache);
    assert.ok(d.typed_text.startsWith("x".repeat(20_000)));
    assert.match(d.typed_text, /…\[truncated — 25,000 chars total\]$/);
  });
  test("ambiguous title lists candidates", async () => {
    const msg = await error("samsung_notes_read_note", { note_id: "Duplicate" });
    assert.match(msg, /Title 'Duplicate' matches 2 notes — pass the UUID instead/);
    assert.match(msg, new RegExp(IDS.dupA));
  });
  test("LIKE wildcards in user input are literal", async () => {
    assert.equal((await data("samsung_notes_read_note", { note_id: "100%" })).id, IDS.text);
    assert.equal((await data("samsung_notes_read_note", { note_id: "done_x" })).id, IDS.text);
    await error("samsung_notes_read_note", { note_id: "Meeting_100" });
  });
  test("unknown and deleted notes are not found", async () => {
    assert.match(await error("samsung_notes_read_note", { note_id: "zzz" }), /No note found/);
    await error("samsung_notes_read_note", { note_id: IDS.deleted });
  });
  test("locked note is flagged", async () => {
    assert.equal((await data("samsung_notes_read_note", { note_id: IDS.locked })).locked, true);
  });
});

test("search: title and body, snippet, deleted notes excluded", async () => {
  const d = await data("samsung_notes_search", { query: "PHOTOSYNTHESIS" });
  assert.equal(d.result_count, 1);
  assert.equal(d.results[0].id, IDS.text);
  assert.equal(d.results[0].match, "…Agenda: photosynthesis and budget PDF body text   /  …");
  assert.equal((await data("samsung_notes_search", { query: "lecture" })).results[0].id, IDS.hand);
  assert.equal((await data("samsung_notes_search", { query: "%" })).result_count, 1);
});

describe("imported images", () => {
  test("list_note_images in page order with PDFs", async () => {
    const d = await data("samsung_notes_list_note_images", { note_id: IDS.text });
    assert.equal(d.image_count, 2);
    assert.match(d.images[0].file, /0@files_1\.jpg$/);
    assert.match(d.images[1].file, /1@files_2\.png$/);
    assert.equal(d.imported_pdfs.length, 1);
  });
  test("get_page_image downscales and converts to JPEG", async () => {
    const m = await img("samsung_notes_get_page_image", { note_id: IDS.text, page: 0, max_width: 500 });
    assert.equal(m.width, 500);
    assert.equal(m.height, 250);
    const png = await img("samsung_notes_get_page_image", { note_id: IDS.text, page: 1 });
    assert.equal(png.width, 300, "never upscaled");
    assert.equal((await img("samsung_notes_get_page_image", { note_id: IDS.text, max_width: 99999 })).width, 2048);
  });
  test("get_page_image errors", async () => {
    assert.match(await error("samsung_notes_get_page_image", { note_id: IDS.text, page: 2 }), /page must be 0\.\.1/);
    assert.match(await error("samsung_notes_get_page_image", { note_id: IDS.locked }), /has no page images/);
  });
  test("get_thumbnail", async () => {
    assert.equal((await img("samsung_notes_get_thumbnail", { note_id: IDS.hand })).width, 400);
    assert.match(await error("samsung_notes_get_thumbnail", { note_id: IDS.text }), /no rendered thumbnail/);
  });
});

describe("handwritten pages", () => {
  test("list_pages via sdocx", async () => {
    const d = await data("samsung_notes_list_pages", { note_id: IDS.hand });
    assert.equal(d.page_count, 1);
    assert.equal(d.handwriting_images_available, 1);
    assert.equal(d.folder, "School/Physics");
  });
  test("get_page renders strokes at max_width", async () => {
    const m = await img("samsung_notes_get_page", { note_id: IDS.hand, page: 0, max_width: 800 });
    assert.equal(m.width, 800);
    assert.equal(m.height, Math.round((800 * 2613) / 1848));
  });
  test("get_page out of range", async () => {
    assert.match(
      await error("samsung_notes_get_page", { note_id: IDS.hand, page: 1 }),
      /page must be 0\.\.0 \(note has 1 non-blank pages\)/,
    );
    await error("samsung_notes_get_page", { note_id: IDS.hand, page: -1 });
  });
  test("unparseable stroke data falls back to the app cache (PageDB order)", async () => {
    const d = await data("samsung_notes_list_pages", { note_id: IDS.cache });
    assert.deepEqual(d.pages, [
      { page: 0, available: true }, // first-page thumbnail
      { page: 1, available: true }, // Thumbnail cache
      { page: 2, available: false },
    ]);
    assert.match(d.hint, /1 page\(s\) are not rendered yet/);
    assert.equal((await img("samsung_notes_get_page", { note_id: IDS.cache, page: 1 })).width, 286);
    assert.match(await error("samsung_notes_get_page", { note_id: IDS.cache, page: 2 }), /has not been rendered yet/);
    assert.match(await error("samsung_notes_get_page", { note_id: IDS.cache, page: 3 }), /page must be 0\.\.2/);
  });
  test("page order from pageIdInfo.dat when PageDB is empty", async () => {
    const d = await data("samsung_notes_list_pages", { note_id: IDS.pageinfo });
    assert.deepEqual(d.pages, [
      { page: 0, available: false },
      { page: 1, available: true },
    ]);
  });
  test("locked note: no rendering attempted", async () => {
    const d = await data("samsung_notes_list_pages", { note_id: IDS.locked });
    assert.deepEqual(d.pages, [{ page: 0, available: false }]);
  });
});

test("list_recordings with duration", async () => {
  const d = await data("samsung_notes_list_recordings", { note_id: IDS.text });
  assert.equal(d.recording_count, 1);
  assert.equal(d.recordings[0].file, "0@voice.wav");
  assert.equal(d.recordings[0].duration_seconds, 1.5);
  assert.equal(d.recordings[0].size_mb, 0);
  assert.equal((await data("samsung_notes_list_recordings", { note_id: IDS.locked })).recording_count, 0);
});
