/**
 * Regenerates the markdown documentation copies under `templates/*.md` from the
 * .ts single source of truth (`src/templates.ts`).
 *
 * Usage: `pnpm sync` (from packages/prompts). Each file's content is the
 * template text verbatim plus one trailing newline; `src/index.test.ts` asserts
 * the checked-in `.md` files agree with the `.ts` strings, so run this script
 * whenever a template changes and commit both.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_PROMPT_TEMPLATES } from "../src/templates.js";

const templatesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
mkdirSync(templatesDir, { recursive: true });

for (const t of BUILTIN_PROMPT_TEMPLATES) {
  writeFileSync(join(templatesDir, `${t.id}.md`), `${t.template}\n`, "utf8");
}

console.log(`wrote ${BUILTIN_PROMPT_TEMPLATES.length} template files to ${templatesDir}`);
