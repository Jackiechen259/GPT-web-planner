import { describe, expect, it } from "bun:test";
import { daemonErrorToMcpResult, truncationResult } from "./errors.js";

/** A daemon error carrying a §58 code, mirroring RepositoryError/GitError. */
class CodedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CodedError";
  }
}

describe("daemonErrorToMcpResult", () => {
  it("maps a known §58 code to a structured isError result", () => {
    const err = new CodedError("REPOSITORY_NOT_FOUND", "no repository with id abc");
    expect(daemonErrorToMcpResult(err)).toEqual({
      isError: true,
      content: [
        { type: "text", text: JSON.stringify({ error: "REPOSITORY_NOT_FOUND", message: "no repository with id abc" }) },
      ],
    });
  });

  it("collapses an unknown code to DAEMON_INTERNAL_ERROR", () => {
    const err = new CodedError("SOME_OTHER_CODE", "weird");
    expect(JSON.parse(daemonErrorToMcpResult(err).content[0]!.text)).toEqual({
      error: "DAEMON_INTERNAL_ERROR",
      message: "weird",
    });
  });

  it("maps plain Errors and non-Error throws to DAEMON_INTERNAL_ERROR", () => {
    const fromError = JSON.parse(daemonErrorToMcpResult(new Error("boom")).content[0]!.text);
    expect(fromError).toEqual({ error: "DAEMON_INTERNAL_ERROR", message: "boom" });

    const fromString = JSON.parse(daemonErrorToMcpResult("kaboom").content[0]!.text);
    expect(fromString).toEqual({ error: "DAEMON_INTERNAL_ERROR", message: "kaboom" });
  });

  it("uses the error message verbatim so ChatGPT can explain the failure", () => {
    const result = daemonErrorToMcpResult(new CodedError("PATH_OUTSIDE_REPOSITORY", "path escapes root"));
    expect(result.content[0]!.text).toBe(
      JSON.stringify({ error: "PATH_OUTSIDE_REPOSITORY", message: "path escapes root" }),
    );
  });
});

describe("truncationResult", () => {
  it("emits the §50 snake_case metadata shape", () => {
    expect(truncationResult({ returnedLines: 400, nextStartLine: 401 })).toEqual({
      truncated: true,
      returned_lines: 400,
      next_start_line: 401,
    });
  });
});
