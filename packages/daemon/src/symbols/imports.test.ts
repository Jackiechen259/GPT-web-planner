/**
 * Import extraction + local resolution tests (plan §16): per-family fixture
 * asserting target/kind/line, `resolveLocalImport` best-effort candidates
 * (including unresolved/external), and the graceful never-throw contract.
 */
import { describe, expect, it } from "bun:test";
import { extractImports, resolveLocalImport } from "./imports.js";
import type { IndexedImport } from "./types.js";

async function expectImports(source: string, language: string, expected: IndexedImport[]): Promise<void> {
  const imports = await extractImports(source, language);
  expect(imports).toEqual(expected);
}

describe("extractImports — JS/TS (ESM + CommonJS)", () => {
  it("extracts static ESM imports, exports-from and dynamic imports", async () => {
    await expectImports(
      [
        `import { z } from "zod";`,
        `import type { User } from "./types";`,
        `import * as all from "./util";`,
        `export { helper } from "./helper";`,
        `export * from "./legacy";`,
        `const lazy = await import("./async");`,
        `export function local() {}`,
        ``,
      ].join("\n"),
      "typescript",
      [
        { target: "zod", kind: "esm", line: 1 },
        { target: "./types", kind: "esm", line: 2 },
        { target: "./util", kind: "esm", line: 3 },
        { target: "./helper", kind: "esm", line: 4 },
        { target: "./legacy", kind: "esm", line: 5 },
        { target: "./async", kind: "esm", line: 6 },
      ],
    );
  });

  it("extracts CommonJS require calls", async () => {
    await expectImports(`const fs = require("fs");\nconst { join } = require("node:path");\n`, "javascript", [
      { target: "fs", kind: "commonjs", line: 1 },
      { target: "node:path", kind: "commonjs", line: 2 },
    ]);
  });

  it("ignores non-static requires and dynamic string targets", async () => {
    const imports = await extractImports(
      `const a = require(name);\nconst b = require(` + '"pkg-" + suffix' + `);\nmodule.exports = 1;\n`,
      "javascript",
    );
    expect(imports).toEqual([]);
  });
});

describe("extractImports — Python", () => {
  it("extracts absolute and relative imports", async () => {
    await expectImports(
      [
        `import os`,
        `import requests as req`,
        `from pathlib import Path`,
        `from .local import thing`,
        `from ..pkg import other`,
        ``,
      ].join("\n"),
      "python",
      [
        { target: "os", kind: "python", line: 1 },
        { target: "requests", kind: "python", line: 2 },
        { target: "pathlib", kind: "python", line: 3 },
        { target: ".local", kind: "python", line: 4 },
        { target: "..pkg", kind: "python", line: 5 },
      ],
    );
  });
});

describe("extractImports — Rust", () => {
  it("extracts use declarations", async () => {
    await expectImports(
      [
        `use std::collections::HashMap;`,
        `use crate::models::User;`,
        `use super::config::{self, Port};`,
        ``,
      ].join("\n"),
      "rust",
      [
        { target: "std::collections::HashMap", kind: "rust", line: 1 },
        { target: "crate::models::User", kind: "rust", line: 2 },
        { target: "super::config::{self, Port}", kind: "rust", line: 3 },
      ],
    );
  });
});

describe("extractImports — Go", () => {
  it("extracts single and grouped imports", async () => {
    await expectImports(
      ['import "fmt"', 'import (', '    "os"', '    alias "example.com/foo"', ')', ''].join("\n"),
      "go",
      [
        { target: "fmt", kind: "go", line: 1 },
        { target: "os", kind: "go", line: 3 },
        { target: "example.com/foo", kind: "go", line: 4 },
      ],
    );
  });
});

describe("extractImports — Java", () => {
  it("extracts import declarations", async () => {
    await expectImports(
      ["package com.example.app;", "import java.util.List;", "import static java.lang.Math.*;", ""].join("\n"),
      "java",
      [
        { target: "java.util.List", kind: "java", line: 2 },
        { target: "java.lang.Math", kind: "java", line: 3 },
      ],
    );
  });
});

describe("extractImports — graceful fallback", () => {
  it("returns [] for unsupported languages (C, JSON, etc.)", async () => {
    expect(await extractImports(`#include <stdio.h>\nint main() { return 0; }\n`, "c")).toEqual([]);
    expect(await extractImports(`{"a": 1}\n`, "json")).toEqual([]);
    expect(await extractImports(`fn main() {}`, "unknown")).toEqual([]);
  });

  it("returns [] for empty and broken source", async () => {
    expect(await extractImports("", "typescript")).toEqual([]);
    expect(await extractImports(`import { from;`, "typescript")).toEqual([]);
  });

  it("returns [] without throwing on deeply nested source (walk guard)", async () => {
    // ~800 KB of nested JS array literals. The import walk is light and survives
    // far more depth than the symbol walk, but the never-throw contract must
    // hold regardless — `extractImports` guards the walk and returns [].
    const depth = 400_000;
    const source = "[".repeat(depth) + "]".repeat(depth) + "\n";
    const imports = await extractImports(source, "javascript");
    expect(imports).toEqual([]);
  });
});

describe("resolveLocalImport", () => {
  it("resolves JS relative imports with extension and index fallbacks", () => {
    const files = new Set(["src/mod.ts", "src/util/index.js", "mod.ts"]);
    const exists = (p: string) => files.has(p);
    expect(resolveLocalImport({ target: "./mod", kind: "esm", fromRelPath: "src/app.ts", exists })).toBe(
      "src/mod.ts",
    );
    expect(resolveLocalImport({ target: "./util", kind: "esm", fromRelPath: "src/app.ts", exists })).toBe(
      "src/util/index.js",
    );
    // `../mod` climbs out of src/ → repo root.
    expect(resolveLocalImport({ target: "../mod", kind: "esm", fromRelPath: "src/app.ts", exists })).toBe("mod.ts");
  });

  it("leaves external/bare specifiers unresolved", () => {
    const exists = () => false;
    expect(resolveLocalImport({ target: "zod", kind: "esm", fromRelPath: "src/app.ts", exists })).toBeUndefined();
    expect(
      resolveLocalImport({ target: "./missing", kind: "esm", fromRelPath: "src/app.ts", exists }),
    ).toBeUndefined();
    expect(resolveLocalImport({ target: "./mod", kind: "esm", exists })).toBeUndefined(); // no fromRelPath
  });

  it("resolves CommonJS relatives the same way", () => {
    const files = new Set(["lib/helper.js"]);
    const exists = (p: string) => files.has(p);
    expect(resolveLocalImport({ target: "./helper", kind: "commonjs", fromRelPath: "lib/main.js", exists })).toBe(
      "lib/helper.js",
    );
  });

  it("resolves Python relative and absolute dotted names", () => {
    const files = new Set(["src/pkg/__init__.py", "src/pkg/mod.py", "models/user.py"]);
    const exists = (p: string) => files.has(p);
    // `from . import x` inside src/pkg/__init__.py
    expect(resolveLocalImport({ target: ".", kind: "python", fromRelPath: "src/pkg/__init__.py", exists })).toBe(
      "src/pkg/__init__.py",
    );
    // `from .mod import x` inside src/pkg/
    expect(resolveLocalImport({ target: ".mod", kind: "python", fromRelPath: "src/pkg/main.py", exists })).toBe(
      "src/pkg/mod.py",
    );
    // absolute dotted name against the importing dir, then the repo root
    expect(
      resolveLocalImport({ target: "models.user", kind: "python", fromRelPath: "src/pkg/main.py", exists }),
    ).toBe("models/user.py");
  });

  it("resolves Rust crate:: paths and leaves external crates unresolved", () => {
    const files = new Set(["src/models.rs", "src/config/mod.rs"]);
    const exists = (p: string) => files.has(p);
    expect(resolveLocalImport({ target: "crate::models::User", kind: "rust", fromRelPath: "src/main.rs", exists })).toBe(
      "src/models.rs",
    );
    expect(resolveLocalImport({ target: "crate::config", kind: "rust", fromRelPath: "src/main.rs", exists })).toBe(
      "src/config/mod.rs",
    );
    expect(
      resolveLocalImport({ target: "std::collections", kind: "rust", fromRelPath: "src/main.rs", exists }),
    ).toBeUndefined();
  });

  it("resolves Go package tails and Java dotted names against classpath roots", () => {
    const files = new Set(["models/user.go", "src/main/java/com/example/User.java"]);
    const exists = (p: string) => files.has(p);
    expect(resolveLocalImport({ target: "github.com/org/app/models/user", kind: "go", fromRelPath: "main.go", exists })).toBe(
      "models/user.go",
    );
    expect(
      resolveLocalImport({ target: "com.example.User", kind: "java", fromRelPath: "src/main/java/App.java", exists }),
    ).toBe("src/main/java/com/example/User.java");
  });
});
