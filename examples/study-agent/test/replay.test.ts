import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { createReincarn8, type Cassette } from "@reincarn8/sdk";

import { runQuiz } from "../src/agent";
import type { StudyFolders } from "../src/tools";
import { scriptedStudyModel } from "./scripted-model";

const scratch = mkdtempSync(path.join(tmpdir(), "study-agent-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function folders(name: string): StudyFolders {
  return { notesDir: path.resolve("notes"), outDir: path.join(scratch, name, "out") };
}

const OTHER_CARDS = [{ question: "What is a wait-for graph?", answer: "Processes as nodes, an edge for each wait." }];

async function recordQuiz(): Promise<Cassette> {
  const r8 = createReincarn8({ enabled: false });
  const recorded = await r8.record(() => runQuiz(r8, scriptedStudyModel(), "deadlocks", folders("recorded")));
  assert.equal(recorded.outcome.ok, true);
  return recorded.cassette;
}

function spanId(cassette: Cassette, name: string): string {
  const span = cassette.spans.find((candidate) => candidate.name === name);
  assert.ok(span, `no recorded ${name}`);
  return span.spanId;
}

test("after the replay point, save_flashcards with new cards is blocked unless it is in liveTools", async () => {
  const cassette = await recordQuiz();
  const fromSpanId = spanId(cassette, "read_note");

  // From read_note on, the model writes other cards: a new side effect.
  const r8 = createReincarn8({ enabled: false });
  const blocked = await r8.replay({ cassette, fromSpanId }, () =>
    runQuiz(r8, scriptedStudyModel(OTHER_CARDS), "deadlocks", folders("blocked")),
  );
  assert.deepEqual(
    blocked.steps.filter((step) => step.kind === "tool").map((step) => [step.name, step.mode]),
    [
      ["search_notes", "cached"],
      ["read_note", "live"],
      ["save_flashcards", "blocked"],
    ],
  );
  assert.equal(existsSync(folders("blocked").outDir), false);

  const allowed = await r8.replay({ cassette, fromSpanId, liveTools: ["save_flashcards"] }, () =>
    runQuiz(r8, scriptedStudyModel(OTHER_CARDS), "deadlocks", folders("allowed")),
  );
  assert.equal(allowed.steps.find((step) => step.name === "save_flashcards")?.mode, "live");
  assert.equal(existsSync(path.join(folders("allowed").outDir, "flashcards-deadlocks.md")), true);
});
