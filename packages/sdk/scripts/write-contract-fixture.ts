/**
 * Writes fixtures/contract/canonical.json, the vectors the Python SDK must
 * reproduce. Run after changing serialize.ts or canonical.ts:
 *   npm run contract:fixture -w @agenttrace/sdk
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { contractFixtureText } from "../test/helpers/contract-fixture";

const target = fileURLToPath(new URL("../../../fixtures/contract/canonical.json", import.meta.url));
writeFileSync(target, contractFixtureText(), "utf8");
console.log(`wrote ${target}`);
