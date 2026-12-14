// Run by test/exit.test.ts in a child process: traces CHILD_SPANS spans to
// CHILD_BASE_URL, then lets the process end on its own, without flush().
import { createAgentTrace } from "../../src/index";

async function main(): Promise<void> {
  const at = createAgentTrace({ apiKey: "at_child_key", baseUrl: process.env.CHILD_BASE_URL });
  const count = Number(process.env.CHILD_SPANS ?? "10");
  const total = await at.trace("child", async () => {
    let sum = 0;
    for (let index = 0; index < count; index += 1) {
      sum += await at.span(`step ${index}`, { kind: "tool" }, async () => index);
    }
    return sum;
  });
  console.log(`result ${total}`);
}

void main();
