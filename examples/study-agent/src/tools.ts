import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { jsonSchema, tool } from "ai";

/** Where the tools may read (notes) and write (out). Nowhere else. */
export interface StudyFolders {
  notesDir: string;
  outDir: string;
}

export interface Flashcard {
  question: string;
  answer: string;
}

/** A path outside the folder a tool may use. */
export class PathError extends Error {
  override readonly name = "PathError";
}

const NOTE_EXTENSIONS = new Set([".md", ".txt"]);

/**
 * `file` resolved inside `dir`, or a PathError: a path that climbs out
 * ("../x"), an absolute path, or one on another drive never resolves.
 */
export function insideFolder(dir: string, file: string): string {
  const root = path.resolve(dir);
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new PathError(`${JSON.stringify(file)} is not a file in ${path.basename(root)}/`);
  }
  return resolved;
}

/** "Deadlocks & OS!" -> "deadlocks-os": a file name part with nothing that could leave the folder. */
export function topicSlug(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug === "" ? "notes" : slug;
}

async function noteFiles(notesDir: string): Promise<string[]> {
  const entries = await readdir(notesDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && NOTE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .sort();
}

/** The lines of each note that contain a word of the query (3 letters or more), at most 5 per note. */
export async function searchNotes(folders: StudyFolders, query: string) {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3);
  const results: Array<{ file: string; lines: string[] }> = [];
  for (const file of await noteFiles(folders.notesDir)) {
    const text = await readFile(insideFolder(folders.notesDir, file), "utf8");
    const lines = text
      .split(/\r?\n/)
      .filter((line) => words.some((word) => line.toLowerCase().includes(word)))
      .slice(0, 5);
    if (lines.length > 0) {
      results.push({ file, lines });
    }
  }
  return results;
}

export async function readNote(folders: StudyFolders, file: string): Promise<string> {
  const resolved = insideFolder(folders.notesDir, file);
  if (!NOTE_EXTENSIONS.has(path.extname(resolved).toLowerCase())) {
    throw new PathError(`${JSON.stringify(file)} is not a .md or .txt note`);
  }
  return readFile(resolved, "utf8");
}

/** Writes out/flashcards-<topic>.md; returns its path relative to the example. */
export async function saveFlashcards(folders: StudyFolders, topic: string, cards: readonly Flashcard[]) {
  const name = `flashcards-${topicSlug(topic)}.md`;
  const file = insideFolder(folders.outDir, name);
  const text = [`# Flashcards: ${topic}`, "", ...cards.flatMap((card, index) => [`## ${index + 1}. ${card.question}`, "", card.answer, ""])].join("\n");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
  return { file: `${path.basename(folders.outDir)}/${name}`, cards: cards.length };
}

/** The agent's tools: two that only read the notes, one that writes flashcards. */
export function createStudyTools(folders: StudyFolders) {
  return {
    search_notes: tool({
      description: "Search the study notes. Returns, for each note that matches, the lines that contain the query's words.",
      inputSchema: jsonSchema<{ query: string }>({
        type: "object",
        properties: { query: { type: "string", description: "Words to look for" } },
        required: ["query"],
      }),
      execute: ({ query }: { query: string }) => searchNotes(folders, query),
    }),
    read_note: tool({
      description: "Read one study note in full, by the file name search_notes returned.",
      inputSchema: jsonSchema<{ file: string }>({
        type: "object",
        properties: { file: { type: "string", description: "The note's file name, such as os-deadlock.md" } },
        required: ["file"],
      }),
      execute: ({ file }: { file: string }) => readNote(folders, file),
    }),
    save_flashcards: tool({
      description: "Save quiz questions and their answers as a flashcards file. This writes a file.",
      inputSchema: jsonSchema<{ topic: string; cards: Flashcard[] }>({
        type: "object",
        properties: {
          topic: { type: "string" },
          cards: {
            type: "array",
            items: {
              type: "object",
              properties: { question: { type: "string" }, answer: { type: "string" } },
              required: ["question", "answer"],
            },
          },
        },
        required: ["topic", "cards"],
      }),
      execute: ({ topic, cards }: { topic: string; cards: Flashcard[] }) => saveFlashcards(folders, topic, cards),
    }),
  };
}
