/**
 * Symbol extraction tests (plan §15, §63): one fixture per supported language
 * asserting names/kinds/line ranges/parents/signatures, plus the graceful
 * fallback contract (unsupported language, empty source, broken source,
 * grammar-missing) — `extractSymbols` never throws.
 */
import { describe, expect, it } from "bun:test";
import { extractSymbols, extractSymbolsAndImports } from "./extract.js";
import type { IndexedSymbol, SymbolKind } from "./types.js";

type ExpectedSymbol = {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  parent?: string;
};

/** Drops `signature` and sorts by start line so we can compare shape. */
function shape(symbols: IndexedSymbol[]): ExpectedSymbol[] {
  return [...symbols]
    .sort((a, b) => a.startLine - b.startLine || a.name.localeCompare(b.name))
    .map((s) => ({
      name: s.name,
      kind: s.kind,
      startLine: s.startLine,
      endLine: s.endLine,
      ...(s.parent === undefined ? {} : { parent: s.parent }),
    }));
}

async function expectSymbols(source: string, language: string, expected: ExpectedSymbol[]): Promise<void> {
  const result = await extractSymbols(source, language);
  expect(result.ok).toBe(true);
  expect(result.error).toBeUndefined();
  expect(shape(result.symbols)).toEqual(expected);
}

describe("extractSymbols — TypeScript", () => {
  it("extracts imports, constants, types, classes, methods and parents", async () => {
    await expectSymbols(
      [
        `import { z } from "zod";`,
        `import type { User } from "./types";`,
        `const MAX_USERS = 100;`,
        `export interface Item {`,
        `  id: number;`,
        `}`,
        `export type Result = Item | null;`,
        `export enum Color {`,
        `  Red,`,
        `  Blue,`,
        `}`,
        `export class OrderService {`,
        `  private items: Item[] = [];`,
        `  constructor() {}`,
        `  async createOrder(x: Item): Promise<Item> {`,
        `    return x;`,
        `  }`,
        `  helper() {}`,
        `}`,
        `function topLevel() {`,
        `  const hidden = 1;`,
        `}`,
        `namespace Extras {}`,
        ``,
      ].join("\n"),
      "typescript",
      [
        { name: "zod", kind: "import", startLine: 1, endLine: 1 },
        { name: "./types", kind: "import", startLine: 2, endLine: 2 },
        { name: "MAX_USERS", kind: "constant", startLine: 3, endLine: 3 },
        { name: "Item", kind: "interface", startLine: 4, endLine: 6 },
        { name: "Result", kind: "type", startLine: 7, endLine: 7 },
        { name: "Color", kind: "enum", startLine: 8, endLine: 11 },
        { name: "OrderService", kind: "class", startLine: 12, endLine: 19 },
        { name: "items", kind: "constant", startLine: 13, endLine: 13, parent: "OrderService" },
        { name: "constructor", kind: "method", startLine: 14, endLine: 14, parent: "OrderService" },
        { name: "createOrder", kind: "method", startLine: 15, endLine: 17, parent: "OrderService" },
        { name: "helper", kind: "method", startLine: 18, endLine: 18, parent: "OrderService" },
        { name: "topLevel", kind: "function", startLine: 20, endLine: 22 },
        { name: "Extras", kind: "module", startLine: 23, endLine: 23 },
      ],
    );
  });

  it("records a single-line signature (first line of the declaration, trimmed)", async () => {
    const source = `export class OrderService {\n  async createOrder(x: Item): Promise<Item> {\n    return x;\n  }\n}\n`;
    const result = await extractSymbols(source, "typescript");
    expect(result.ok).toBe(true);
    const cls = result.symbols.find((s) => s.name === "OrderService");
    // The `export` keyword lives in the wrapping export_statement, not the class node.
    expect(cls?.signature).toBe("class OrderService {");
    const method = result.symbols.find((s) => s.name === "createOrder");
    expect(method?.signature).toBe("async createOrder(x: Item): Promise<Item> {");
  });
});

describe("extractSymbols — TSX / JSX", () => {
  it("extracts a TSX component (arrow-function const → function)", async () => {
    await expectSymbols(
      [
        `import type { Props } from "./types";`,
        `interface Props {`,
        `  title: string;`,
        `}`,
        `export const App = (props: Props) => <h1>{props.title}</h1>;`,
        ``,
      ].join("\n"),
      "tsx",
      [
        { name: "./types", kind: "import", startLine: 1, endLine: 1 },
        { name: "Props", kind: "interface", startLine: 2, endLine: 4 },
        { name: "App", kind: "function", startLine: 5, endLine: 5 },
      ],
    );
  });

  it("extracts a JSX default-exported function", async () => {
    await expectSymbols(
      `export default function App() {\n  const items = [1, 2];\n  return <div>{items}</div>;\n}\n`,
      "jsx",
      [{ name: "App", kind: "function", startLine: 1, endLine: 4 }],
    );
  });
});

describe("extractSymbols — Python", () => {
  it("extracts imports, module + class constants, functions and methods", async () => {
    await expectSymbols(
      [
        `import os`,
        `from pathlib import Path`,
        `from .local import thing`,
        `MAX_RETRIES = 3`,
        `def top_level(a):`,
        `    return a`,
        `class Greeter:`,
        `    greeting = "hi"`,
        `    def greet(self):`,
        `        return self.greeting`,
        ``,
      ].join("\n"),
      "python",
      [
        { name: "os", kind: "import", startLine: 1, endLine: 1 },
        { name: "pathlib", kind: "import", startLine: 2, endLine: 2 },
        { name: ".local", kind: "import", startLine: 3, endLine: 3 },
        { name: "MAX_RETRIES", kind: "constant", startLine: 4, endLine: 4 },
        { name: "top_level", kind: "function", startLine: 5, endLine: 6 },
        { name: "Greeter", kind: "class", startLine: 7, endLine: 10 },
        { name: "greeting", kind: "constant", startLine: 8, endLine: 8, parent: "Greeter" },
        { name: "greet", kind: "method", startLine: 9, endLine: 10, parent: "Greeter" },
      ],
    );
  });

  it("ignores local variables inside functions", async () => {
    const result = await extractSymbols(`def f():\n    x = 1\n    return x\n`, "python");
    expect(result.ok).toBe(true);
    expect(shape(result.symbols)).toEqual([{ name: "f", kind: "function", startLine: 1, endLine: 3 }]);
  });
});

describe("extractSymbols — Rust", () => {
  it("extracts uses, constants, structs, impl methods and free functions", async () => {
    await expectSymbols(
      [
        `use std::collections::HashMap;`,
        `const MAX_SIZE: usize = 1024;`,
        `struct Point {`,
        `    x: f64,`,
        `}`,
        `impl Point {`,
        `    fn new(x: f64) -> Point {`,
        `        Point { x }`,
        `    }`,
        `    fn area(&self) -> f64 {`,
        `        0.0`,
        `    }`,
        `}`,
        `fn main() {`,
        `    let hidden = 1;`,
        `}`,
        ``,
      ].join("\n"),
      "rust",
      [
        { name: "std::collections::HashMap", kind: "import", startLine: 1, endLine: 1 },
        { name: "MAX_SIZE", kind: "constant", startLine: 2, endLine: 2 },
        { name: "Point", kind: "struct", startLine: 3, endLine: 5 },
        { name: "new", kind: "method", startLine: 7, endLine: 9, parent: "Point" },
        { name: "area", kind: "method", startLine: 10, endLine: 12, parent: "Point" },
        { name: "main", kind: "function", startLine: 14, endLine: 16 },
      ],
    );
  });

  it("resolves the impl target for `impl Trait for Type` methods", async () => {
    const source = `trait Shape { fn draw(&self); }\nimpl Shape for Circle { fn draw(&self) {} }\n`;
    const result = await extractSymbols(source, "rust");
    expect(result.ok).toBe(true);
    // Two `draw` methods exist (trait + impl); the impl one must nest under Circle.
    const draws = result.symbols.filter((s) => s.name === "draw");
    expect(draws.some((s) => s.parent === "Circle")).toBe(true);
    expect(draws.some((s) => s.parent === "Shape")).toBe(true);
  });
});

describe("extractSymbols — Go", () => {
  it("extracts package, imports, constants, types, methods and functions", async () => {
    await expectSymbols(
      [
        `package main`,
        ``,
        `import (`,
        `    "fmt"`,
        `)`,
        ``,
        `const DefaultName = "app"`,
        ``,
        `type Point struct {`,
        `    X int`,
        `}`,
        ``,
        `func (p Point) Area() int {`,
        `    return 0`,
        `}`,
        ``,
        `func NewPoint() Point {`,
        `    return Point{}`,
        `}`,
        ``,
      ].join("\n"),
      "go",
      [
        { name: "main", kind: "module", startLine: 1, endLine: 1 },
        { name: "fmt", kind: "import", startLine: 4, endLine: 4 },
        { name: "DefaultName", kind: "constant", startLine: 7, endLine: 7 },
        { name: "Point", kind: "struct", startLine: 9, endLine: 11 },
        { name: "Area", kind: "method", startLine: 13, endLine: 15, parent: "Point" },
        { name: "NewPoint", kind: "function", startLine: 17, endLine: 19 },
      ],
    );
  });

  it("extracts interfaces", async () => {
    const source = `package main\ntype Reader interface {\n    Read() (int, error)\n}\n`;
    const result = await extractSymbols(source, "go");
    expect(result.ok).toBe(true);
    expect(result.symbols.find((s) => s.name === "Reader")).toMatchObject({ kind: "interface" });
  });
});

describe("extractSymbols — Java", () => {
  it("extracts package, imports, classes, fields, constructors and methods", async () => {
    await expectSymbols(
      [
        `package com.example.app;`,
        ``,
        `import java.util.List;`,
        ``,
        `public class OrderService {`,
        `    private int total = 0;`,
        ``,
        `    public OrderService() {`,
        `    }`,
        ``,
        `    public void add(int n) {`,
        `        total += n;`,
        `    }`,
        `}`,
        ``,
      ].join("\n"),
      "java",
      [
        { name: "com.example.app", kind: "module", startLine: 1, endLine: 1 },
        { name: "java.util.List", kind: "import", startLine: 3, endLine: 3 },
        { name: "OrderService", kind: "class", startLine: 5, endLine: 14 },
        { name: "total", kind: "constant", startLine: 6, endLine: 6, parent: "OrderService" },
        { name: "OrderService", kind: "method", startLine: 8, endLine: 9, parent: "OrderService" },
        { name: "add", kind: "method", startLine: 11, endLine: 13, parent: "OrderService" },
      ],
    );
  });
});

describe("extractSymbols — C / C++ / C#", () => {
  it("extracts C globals, typedefs, structs, enums and functions", async () => {
    await expectSymbols(
      [
        `#include <stdio.h>`,
        `static int counter = 0;`,
        `int global_value = 5;`,
        `typedef struct {`,
        `    int x;`,
        `} Point;`,
        `struct Rect {`,
        `    int w;`,
        `};`,
        `int add(int a, int b) {`,
        `    return a + b;`,
        `}`,
        ``,
      ].join("\n"),
      "c",
      [
        { name: "counter", kind: "constant", startLine: 2, endLine: 2 },
        { name: "global_value", kind: "constant", startLine: 3, endLine: 3 },
        { name: "Point", kind: "type", startLine: 4, endLine: 6 },
        { name: "Rect", kind: "struct", startLine: 7, endLine: 9 },
        { name: "add", kind: "function", startLine: 10, endLine: 12 },
      ],
    );
  });

  it("extracts C++ namespaces, classes, methods and free functions", async () => {
    await expectSymbols(
      [
        `namespace app {`,
        `class Widget {`,
        `public:`,
        `    void draw();`,
        `    int compute() { return 1; }`,
        `};`,
        `}`,
        `void freeFunction() {}`,
        ``,
      ].join("\n"),
      "cpp",
      [
        { name: "app", kind: "module", startLine: 1, endLine: 7 },
        { name: "Widget", kind: "class", startLine: 2, endLine: 6, parent: "app" },
        { name: "draw", kind: "method", startLine: 4, endLine: 4, parent: "Widget" },
        { name: "compute", kind: "method", startLine: 5, endLine: 5, parent: "Widget" },
        { name: "freeFunction", kind: "function", startLine: 8, endLine: 8 },
      ],
    );
  });

  it("extracts C# usings, namespaces, classes, fields and methods", async () => {
    await expectSymbols(
      [
        `using System;`,
        `namespace App.Models {`,
        `    public class Order {`,
        `        public int Id { get; set; }`,
        `        public string Name = "x";`,
        `        public void Save() {`,
        `        }`,
        `    }`,
        `}`,
        ``,
      ].join("\n"),
      "csharp",
      [
        { name: "System", kind: "import", startLine: 1, endLine: 1 },
        { name: "App.Models", kind: "module", startLine: 2, endLine: 9 },
        { name: "Order", kind: "class", startLine: 3, endLine: 8, parent: "App.Models" },
        { name: "Id", kind: "constant", startLine: 4, endLine: 4, parent: "Order" },
        { name: "Name", kind: "constant", startLine: 5, endLine: 5, parent: "Order" },
        { name: "Save", kind: "method", startLine: 6, endLine: 7, parent: "Order" },
      ],
    );
  });
});

describe("extractSymbols — JSON / YAML / TOML (document structure)", () => {
  it("extracts JSON object keys (objects → type, scalars → constant)", async () => {
    await expectSymbols(
      ['{', `  "app": {`, `    "port": 8080`, `  },`, `  "name": "demo"`, `}`].join("\n"),
      "json",
      [
        { name: "app", kind: "type", startLine: 2, endLine: 4 },
        { name: "port", kind: "constant", startLine: 3, endLine: 3, parent: "app" },
        { name: "name", kind: "constant", startLine: 5, endLine: 5 },
      ],
    );
  });

  it("extracts YAML mapping keys with nested parents", async () => {
    await expectSymbols(
      ["app:", "  port: 8080", "  debug: true", "name: demo"].join("\n"),
      "yaml",
      [
        { name: "app", kind: "type", startLine: 1, endLine: 3 },
        { name: "port", kind: "constant", startLine: 2, endLine: 2, parent: "app" },
        { name: "debug", kind: "constant", startLine: 3, endLine: 3, parent: "app" },
        { name: "name", kind: "constant", startLine: 4, endLine: 4 },
      ],
    );
  });

  it("extracts TOML tables (modules) and keys (constants)", async () => {
    await expectSymbols(
      ["name = \"demo\"", "", "[server]", "port = 8080", "", "[server.tls]", "enabled = true", ""].join("\n"),
      "toml",
      [
        { name: "name", kind: "constant", startLine: 1, endLine: 1 },
        { name: "server", kind: "module", startLine: 3, endLine: 6 },
        { name: "port", kind: "constant", startLine: 4, endLine: 4, parent: "server" },
        { name: "server.tls", kind: "module", startLine: 6, endLine: 8, parent: "server" },
        { name: "enabled", kind: "constant", startLine: 7, endLine: 7, parent: "server.tls" },
      ],
    );
  });
});

describe("extractSymbols — graceful fallback (never throws)", () => {
  it("returns ok:false for an unsupported language", async () => {
    const result = await extractSymbols(`fn main() {}`, "fortran");
    expect(result).toEqual({ symbols: [], ok: false, error: "grammar unavailable for fortran" });
  });

  it("returns ok:false for empty source", async () => {
    const result = await extractSymbols("", "typescript");
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
  });

  it("returns ok:false for broken source (no throw)", async () => {
    const result = await extractSymbols("function broken( { return;", "javascript");
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
    expect(result.error).toBeTypeOf("string");
  });

  it("returns ok:false for unparseable-but-valid-shaped input in other languages", async () => {
    const broken: Array<[string, string]> = [
      ["python", "def broken(:"],
      ["rust", "fn broken( -> {"],
      ["go", "func broken( {"],
      ["java", "class {"],
    ];
    for (const [language, source] of broken) {
      const result = await extractSymbols(source, language);
      // ${language} broken source must not parse
      expect(result.ok).toBe(false);
      expect(result.symbols).toEqual([]);
    }
  });

  it("returns ok:false without throwing when the walk overflows the stack (deeply nested JSON)", async () => {
    // ~400 KB of nested brackets — the JSON parse succeeds, but the tree walk
    // recursion overflows the call stack (measured: RangeError below 100 KB).
    const depth = 200_000;
    const source = "[".repeat(depth) + "]".repeat(depth);
    const result = await extractSymbols(source, "json");
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
    expect(result.error).toBeTypeOf("string");
  });

  it("extractSymbolsAndImports degrades to ok:false on stack-overflow input (scanner path)", async () => {
    const depth = 200_000;
    const source = "[".repeat(depth) + "]".repeat(depth);
    const result = await extractSymbolsAndImports(source, "json");
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
    expect(result.imports).toEqual([]);
  });
});
