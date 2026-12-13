import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { createAgentTrace, type Cassette } from "@agenttrace/sdk";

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
  const at = createAgentTrace({ enabled: false });
  const recorded = await at.record(() => runQuiz(at, scriptedStudyModel(), "deadlocks", folders("recorded")));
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
  const at = createAgentTrace({ enabled: false });
  const blocked = await at.replay({ cassette, fromSpanId }, () =>
    runQuiz(at, scriptedStudyModel(OTHER_CARDS), "deadlocks", folders("blocked")),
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

  const allowed = await at.replay({ cassette, fromSpanId, liveTools: ["save_flashcards"] }, () =>
    runQuiz(at, scriptedStudyModel(OTHER_CARDS), "deadlocks", folders("allowed")),
  );
  assert.equal(allowed.steps.find((step) => step.name === "save_flashcards")?.mode, "live");
  assert.equal(existsSync(path.join(folders("allowed").outDir, "flashcards-deadlocks.md")), true);
});
