import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { insideFolder, PathError, readNote, saveFlashcards, searchNotes, type StudyFolders } from "../src/tools";

const scratch = mkdtempSync(path.join(tmpdir(), "study-agent-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const folders: StudyFolders = { notesDir: path.resolve("notes"), outDir: path.join(scratch, "out") };

test("read_note reads a note, and nothing outside notes/", async () => {
  assert.match(await readNote(folders, "os-deadlock.md"), /Coffman/);
  const outside = [
    "../package.json",
    "../../.env",
    "notes/../../package.json",
    "..\\package.json",
    path.resolve("package.json"),
    process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/passwd",
    "",
    ".",
  ];
  for (const file of outside) {
    await assert.rejects(readNote(folders, file), PathError, `read_note(${JSON.stringify(file)})`);
  }
  // Inside notes/ but not a note.
  await assert.rejects(readNote(folders, "../notes/../tsconfig.json"), PathError);
});

test("insideFolder keeps a path inside its folder", () => {
  assert.equal(insideFolder("notes", "a/b.md"), path.resolve("notes", "a", "b.md"));
  assert.throws(() => insideFolder("notes", "a/../../b.md"), PathError);
  assert.throws(() => insideFolder("notes", "..notes-sibling/../../x.md"), PathError);
});

test("search_notes finds the lines that mention the query", async () => {
  const results = await searchNotes(folders, "keyset OFFSET");
  assert.deepEqual(
    results.map((result) => result.file),
    ["dbms-pagination.md"],
  );
  assert.ok(results[0]?.lines.some((line) => /Keyset/.test(line)));
});

test("save_flashcards writes only into out/, whatever the topic says", async () => {
  const saved = await saveFlashcards(folders, "../../escape/../../deadlocks", [{ question: "Q?", answer: "A." }]);
  assert.deepEqual(saved, { file: "out/flashcards-escape-deadlocks.md", cards: 1 });
  assert.deepEqual(readdirSync(folders.outDir), ["flashcards-escape-deadlocks.md"]);
  assert.match(readFileSync(path.join(folders.outDir, "flashcards-escape-deadlocks.md"), "utf8"), /## 1\. Q\?/);
  assert.equal(existsSync(path.join(scratch, "escape")), false);
});
