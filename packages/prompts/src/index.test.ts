/**
 * Tests for the built-in prompt templates (plan §43 Step 7, §44-§48).
 *
 * Covers: template count/shape, verbatim markers (including the
 * `{{USER_REQUIREMENT}}` / `{{PROBLEM}}` placeholders), unique ids, `getTemplate`
 * lookup, `renderTemplate` substitution (known placeholders replaced, unknown
 * placeholders left intact), and agreement between the `.ts` single source and
 * the generated `templates/*.md` documentation copies.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PROMPT_TEMPLATES,
  SETUP_TEST_PROMPT,
  getTemplate,
  renderTemplate,
} from "./index.js";

/** Directory holding the generated markdown documentation copies. */
const templatesDir = fileURLToPath(new URL("../templates/", import.meta.url));

const EXPECTED_IDS = [
  "repository-analysis",
  "refactor-plan",
  "feature-plan",
  "debug-plan",
  "code-review",
  "setup-test",
] as const;

describe("built-in prompt templates", () => {
  it("ships the five built-in templates plus the setup-test prompt, ids unique", () => {
    expect(BUILTIN_PROMPT_TEMPLATES.map((t) => t.id)).toEqual([...EXPECTED_IDS]);
    expect(new Set(BUILTIN_PROMPT_TEMPLATES.map((t) => t.id)).size).toBe(
      BUILTIN_PROMPT_TEMPLATES.length,
    );
  });

  it("exposes every template as a non-empty, well-shaped string", () => {
    for (const t of BUILTIN_PROMPT_TEMPLATES) {
      expect(t.id.length).toBeGreaterThan(0);
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.template.length).toBeGreaterThan(0);
      expect(typeof t.template).toBe("string");
    }
  });

  it("keeps the plan's expected markers and placeholders verbatim", () => {
    const byId = new Map(BUILTIN_PROMPT_TEMPLATES.map((t) => [t.id, t.template]));
    expect(byId.get("repository-analysis")).toContain("Use RepoBridge to analyse the current repository");
    expect(byId.get("repository-analysis")).toContain("prioritised architecture summary");
    expect(byId.get("refactor-plan")).toContain("refactoring plan");
    expect(byId.get("refactor-plan")).toContain("Do not modify any source files.");
    expect(byId.get("feature-plan")).toContain("{{USER_REQUIREMENT}}");
    expect(byId.get("debug-plan")).toContain("{{PROBLEM}}");
    expect(byId.get("code-review")).toContain("review");
    expect(byId.get("setup-test")).toContain("Do not use web browsing.");
  });

  it("exposes SETUP_TEST_PROMPT equal to the setup-test template text", () => {
    const setup = getTemplate("setup-test");
    expect(setup?.template).toBe(SETUP_TEST_PROMPT);
    expect(SETUP_TEST_PROMPT).toContain("Use RepoBridge only.");
  });

  it("getTemplate returns the matching template and undefined for unknown ids", () => {
    expect(getTemplate("feature-plan")?.id).toBe("feature-plan");
    expect(getTemplate("feature-plan")?.template).toBe(
      BUILTIN_PROMPT_TEMPLATES.find((t) => t.id === "feature-plan")?.template,
    );
    expect(getTemplate("does-not-exist")).toBeUndefined();
  });
});

describe("renderTemplate", () => {
  it("substitutes a known {{USER_REQUIREMENT}} placeholder", () => {
    const rendered = renderTemplate("feature-plan", { USER_REQUIREMENT: "add OAuth login" });
    expect(rendered).toContain("determine how to implement:");
    expect(rendered).toContain("add OAuth login");
    expect(rendered).not.toContain("{{USER_REQUIREMENT}}");
  });

  it("substitutes a known {{PROBLEM}} placeholder", () => {
    const rendered = renderTemplate("debug-plan", { PROBLEM: "the app crashes on startup" });
    expect(rendered).toContain("Use RepoBridge to investigate:");
    expect(rendered).toContain("the app crashes on startup");
    expect(rendered).not.toContain("{{PROBLEM}}");
  });

  it("leaves unknown placeholders intact instead of corrupting the template", () => {
    // No var for {{PROBLEM}} — the placeholder survives verbatim.
    const rendered = renderTemplate("debug-plan", {});
    expect(rendered).toContain("{{PROBLEM}}");
    // A template with no placeholders is returned unchanged.
    const plain = renderTemplate("repository-analysis", { USER_REQUIREMENT: "x" });
    expect(plain).toBe(getTemplate("repository-analysis")?.template);
  });

  it("substitutes multiple occurrences independently", () => {
    const rendered = renderTemplate("debug-plan", { PROBLEM: "missing import" });
    expect(rendered).toBe(getTemplate("debug-plan")?.template.replace("{{PROBLEM}}", "missing import"));
  });

  it("returns undefined for an unknown template id", () => {
    expect(renderTemplate("does-not-exist", {})).toBeUndefined();
  });
});

describe("markdown documentation copies (templates/*.md)", () => {
  it("agree exactly with the .ts single source of truth", () => {
    for (const t of BUILTIN_PROMPT_TEMPLATES) {
      const md = readFileSync(join(templatesDir, `${t.id}.md`), "utf8");
      expect(md, `${t.id}.md should equal the .ts template + trailing newline`).toBe(
        `${t.template}\n`,
      );
    }
  });
});
