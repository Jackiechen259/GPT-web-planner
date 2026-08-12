/**
 * RepoBridge built-in prompt templates — the SINGLE source of truth for the
 * template texts (plan §43 Step 7, §45-§48, §44).
 *
 * The five built-in templates + the setup-test prompt are pure strings: no
 * framework, no runtime dependencies, nothing that must be fetched or compiled
 * at import time. Consumers (the daemon's `GET /api/templates`, and later the
 * desktop UI's Templates page) read them as typed, copyable, editable strings.
 *
 * The markdown copies under `templates/*.md` are generated documentation — run
 * `pnpm sync` after changing anything here, and `src/index.test.ts` asserts the
 * `.md` files agree with this module so the two can never drift.
 *
 * Four of the five built-in texts (repository-analysis, refactor-plan,
 * feature-plan, debug-plan) and the setup-test prompt are VERBATIM from the
 * plan, including the `{{USER_REQUIREMENT}}` / `{{PROBLEM}}` placeholders.
 * The plan names a `code-review.md` (§4) and a "Git-aware review" (Phase 10)
 * but contains no verbatim code-review text, so that template is authored here
 * in the same voice as the others and flagged for review.
 */

/** A built-in prompt template the UI can copy and edit. */
export interface PromptTemplate {
  /** Stable identifier, also the `.md` filename stem (e.g. "feature-plan"). */
  id: string;
  /** Human-readable title shown in the Templates page. */
  name: string;
  /** One-line description of what the template produces. */
  description: string;
  /** The verbatim prompt text; `{{KEY}}` placeholders render via {@link renderTemplate}. */
  template: string;
}

/** Repository architecture analysis prompt — plan §45 (verbatim). */
export const REPOSITORY_ANALYSIS_PROMPT = `Use RepoBridge to analyse the current repository.

First inspect the repository structure.

Then inspect the actual implementation of the relevant modules.
Do not infer behaviour from filenames alone.

Analyse:

- frontend architecture
- backend architecture
- database architecture
- authentication
- authorization / RBAC
- API architecture
- state management
- shared components
- configuration
- error handling
- logging
- testing
- deployment

Identify:

- high coupling
- duplicated implementations
- oversized files
- unclear responsibility boundaries
- legacy code
- inconsistent patterns
- unsafe patterns
- performance bottlenecks
- missing abstractions

For every important finding provide:

- file path
- relevant line range
- observed behaviour
- why it is a problem
- recommended direction

Clearly distinguish observed facts from assumptions.

Finish with a prioritised architecture summary.`;

/** Refactor plan prompt — plan §46 (verbatim). */
export const REFACTOR_PLAN_PROMPT = `Use RepoBridge to inspect this repository and create an executable
refactoring plan.

Do not write the plan until you have inspected enough implementation
code to understand the relevant architecture.

For each phase include:

- objective
- affected modules
- exact important file paths
- files likely to be added
- files likely to be removed
- dependency changes
- database changes
- API changes
- migration strategy
- tests required
- acceptance criteria
- risks
- rollback considerations

Order the work so that the repository remains buildable after each phase.

Avoid large-bang rewrites unless technically necessary.

Do not modify any source files.
Return only the implementation plan.`;

/** Feature implementation plan prompt — plan §47 (verbatim, `{{USER_REQUIREMENT}}`). */
export const FEATURE_PLAN_PROMPT = `Use RepoBridge to inspect the repository and determine how to implement:

{{USER_REQUIREMENT}}

Trace the existing implementation and relevant dependencies before
creating the plan.

Identify:

- existing architecture involved
- reusable components
- interfaces that must change
- new components required
- database changes
- API changes
- frontend changes
- security considerations
- compatibility risks
- tests

Then write a step-by-step coding-agent plan with exact relevant file paths.`;

/** Debug plan prompt — plan §48 (verbatim, `{{PROBLEM}}`). */
export const DEBUG_PLAN_PROMPT = `Use RepoBridge to investigate:

{{PROBLEM}}

Search for the relevant implementation, trace the code paths involved,
and inspect recent Git changes if useful.

Separate:

- confirmed observations
- likely causes
- unverified hypotheses

Then produce a debugging and repair plan ordered by highest-confidence
root causes first.`;

/**
 * Code review prompt — plan names `code-review.md` (§4) and a "Git-aware
 * review" (Phase 10) but ships no verbatim text; authored in the same voice as
 * the other templates. Review the wording before release.
 */
export const CODE_REVIEW_PROMPT = `Use RepoBridge to review this repository and its recent Git changes.

Inspect the relevant implementation and changed files before writing
the review.

Review for:

- correctness bugs
- security issues
- performance problems
- error handling gaps
- missing tests
- duplicated or inconsistent patterns
- unclear or undocumented behaviour

For every important finding provide:

- file path
- relevant line range
- observed behaviour
- why it is a problem
- recommended change

Clearly distinguish observed facts from assumptions.

Finish with a prioritised review summary.`;

/** Setup-test prompt for the ChatGPT setup wizard — plan §43 Step 7 (verbatim). */
export const SETUP_TEST_PROMPT = `Use RepoBridge only.

List the repositories currently available through RepoBridge,
inspect the active repository structure, and briefly explain its
main modules.

Do not use web browsing.`;

/** All built-in templates, in display order. */
export const BUILTIN_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  {
    id: "repository-analysis",
    name: "Repository Architecture Analysis",
    description: "Analyse the repository architecture and identify strengths, risks and improvements.",
    template: REPOSITORY_ANALYSIS_PROMPT,
  },
  {
    id: "refactor-plan",
    name: "Refactor Plan",
    description: "Create an evidence-based, phase-by-phase refactoring plan.",
    template: REFACTOR_PLAN_PROMPT,
  },
  {
    id: "feature-plan",
    name: "Feature Implementation Plan",
    description: "Plan how to implement a new feature in the repository.",
    template: FEATURE_PLAN_PROMPT,
  },
  {
    id: "debug-plan",
    name: "Debug Plan",
    description: "Investigate a problem and produce a debugging and repair plan.",
    template: DEBUG_PLAN_PROMPT,
  },
  {
    id: "code-review",
    name: "Code Review",
    description: "Review the repository and its recent Git changes.",
    template: CODE_REVIEW_PROMPT,
  },
  {
    id: "setup-test",
    name: "Setup Test",
    description: "Verify the RepoBridge connection with a simple repository walkthrough.",
    template: SETUP_TEST_PROMPT,
  },
];

/**
 * Looks up a built-in template by id, or `undefined` when no template matches.
 */
export function getTemplate(id: string): PromptTemplate | undefined {
  return BUILTIN_PROMPT_TEMPLATES.find((t) => t.id === id);
}

/**
 * Renders a template by substituting `{{KEY}}` placeholders from `vars`
 * (e.g. `renderTemplate("feature-plan", { USER_REQUIREMENT: "add OAuth" })`).
 * Placeholders whose key is missing from `vars` are left intact — a template is
 * never corrupted by a partial render. Returns `undefined` for an unknown id.
 */
export function renderTemplate(id: string, vars: Record<string, string>): string | undefined {
  const template = getTemplate(id);
  if (template === undefined) return undefined;
  return template.template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? (vars[key] as string) : match,
  );
}
