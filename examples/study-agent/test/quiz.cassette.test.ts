import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { createAgentTrace } from "@agenttrace/sdk";
import { cassetteTest } from "@agenttrace/sdk/testing";

import { runQuiz } from "../src/agent";
import { scriptedStudyModel } from "./scripted-model";

// The quiz as a test. Its cassette was recorded from the scripted model in
// scripted-model.ts; record it again with: npm run record -w examples/study-agent

const scratch = mkdtempSync(path.join(tmpdir(), "study-agent-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("the study agent still quizzes from its notes as it recorded", async () => {
  const at = createAgentTrace({ enabled: false });
  const { value, recorded, replay } = await cassetteTest({
    agentTrace: at,
    cassette: "test/cassettes/quiz.cassette.json",
    run: () =>
      runQuiz(at, scriptedStudyModel(), "deadlocks", {
        notesDir: path.resolve("notes"),
        outDir: path.join(scratch, "out"),
      }),
  });

  assert.match(value.quiz, /Coffman/);
  if (!recorded) {
    // Four model calls and three tools, all from the cassette; the agent ran.
    assert.deepEqual(replay?.calls, { cached: 7, live: 1, blocked: 0 });
  }
});
