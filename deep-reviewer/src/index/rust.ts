import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { sep } from "node:path";
import type Parser from "tree-sitter";
import { resolveRustUse } from "./cargo.js";
import { readRepoFile, type ParsedFile } from "./symbols.js";
import type { IndexedSymbol, SymbolKind } from "./types.js";

export type RustParser = Parser;

export interface RustContext {
  roots: Map<string, string>;
  parser: RustParser;
}

let cached: RustParser | null | undefined;
let failure = "";

/** The reason the last default load failed, for the build warning. */
export function rustLoadFailure(): string {
  return failure;
}

function defaultLoader(): RustParser {
  const require = createRequire(import.meta.url);
  const Parser = require("tree-sitter") as typeof import("tree-sitter");
  const module = require("tree-sitter-rust") as { default?: Parser.Language };
  const parser = new Parser();
  parser.setLanguage(module.default ?? (module as unknown as Parser.Language));
  return parser;
}

/**
 * One parser for the build. The native module is required here rather than at import time,
 * so a host without a matching prebuild can still index a TypeScript-only repository.
 */
export function loadRustParser(loader?: () => RustParser): RustParser | null {
  if (process.env.DEEP_REVIEWER_RUST === "off") {
    failure = "disabled by DEEP_REVIEWER_RUST=off";
    return null;
  }
  if (loader) {
    try {
      return loader();
    } catch (error) {
      failure = `${(error as Error).name}: ${(error as Error).message}`;
      return null;
    }
  }
  if (cached !== undefined) return cached;
  try {
    cached = defaultLoader();
  } catch (error) {
    failure = `${(error as Error).name}: ${(error as Error).message}`;
    cached = null;
  }
  return cached;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

const KINDS: Record<string, SymbolKind> = {
  struct_item: "struct",
  enum_item: "enum",
  trait_item: "trait",
  mod_item: "module",
  const_item: "const",
  static_item: "const",
  type_item: "type",
};

function nameOf(node: Parser.SyntaxNode): string | undefined {
  return node.childForFieldName("name")?.text;
}

function isExported(node: Parser.SyntaxNode): boolean {
  return node.children.some((child) => child.type === "visibility_modifier");
}

function functionKind(node: Parser.SyntaxNode): SymbolKind {
  let parent = node.parent;
  while (parent && (parent.type === "declaration_list" || parent.type === "trait_item")) {
    if (parent.type === "trait_item") return "method";
    parent = parent.parent;
  }
  return parent?.type === "impl_item" ? "method" : "function";
}

function useSpecifier(node: Parser.SyntaxNode): string | null {
  const argument = node.childForFieldName("argument") ?? node.namedChildren[0];
  if (!argument) return null;
  const specifier = argument.text.replace(/\s*::\{[\s\S]*$/, "").trim();
  return specifier === "" ? null : specifier;
}

export function parseRustFile(tree: string, path: string, roots: Map<string, string>, parser: RustParser): ParsedFile {
  const realTree = realpathSync(tree);
  const rel = toPosix(path);
  const text = readRepoFile(realTree, rel);
  const source = parser.parse(text);
  const symbols: IndexedSymbol[] = [];
  const calls: { name: string; from: string }[] = [];
  const imports: { specifier: string; resolved: string | null }[] = [];
  const fileId = `${rel}#file`;
  let testAttribute = false;

  const visit = (node: Parser.SyntaxNode, enclosing: string): void => {
    let inner = enclosing;
    if (node.type === "attribute_item" && /^#\[\s*cfg\s*\(\s*test\s*\)\s*\]$/.test(node.text)) testAttribute = true;
    const kind = node.type === "function_item" ? functionKind(node) : KINDS[node.type];
    if (kind) {
      const name = nameOf(node);
      if (name) {
        const startLine = node.startPosition.row + 1;
        const id = `${rel}#${name}@${startLine}`;
        symbols.push({
          id,
          name,
          kind,
          path: rel,
          startLine,
          endLine: node.endPosition.row + 1,
          exported: isExported(node),
        });
        inner = id;
      }
    } else if (node.type === "use_declaration") {
      const specifier = useSpecifier(node);
      if (specifier !== null) {
        imports.push({ specifier, resolved: resolveRustUse(realTree, rel, roots, specifier) });
      }
      return;
    } else if (node.type === "call_expression") {
      const callee = node.childForFieldName("function");
      const name =
        callee?.type === "identifier"
          ? callee.text
          : callee?.type === "field_expression"
            ? callee.childForFieldName("field")?.text
            : undefined;
      if (name) calls.push({ name, from: inner });
    }
    for (const child of node.namedChildren) visit(child, inner);
  };
  visit(source.rootNode, fileId);

  return {
    file: {
      path: rel,
      language: "rust",
      hash: createHash("sha256").update(text).digest("hex"),
      lines: text.split("\n").length,
      imports,
    },
    symbols,
    rust: {
      calls,
      test: rel.split("/").includes("tests") || rel.endsWith("_test.rs") || testAttribute,
    },
  };
}
