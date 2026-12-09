/**
 * What would go out for a character when it is published: prints the public
 * version (personality only, no specialty, no private detail) without publishing.
 *
 *   npx tsx src/scripts/probe-public.ts saul
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { publicVersion } from "../publish.js";

const name = process.argv[2] ?? "saul";
console.log(await publicVersion(readFileSync(join(homedir(), ".claude", "agents", `${name}.md`), "utf8")));
