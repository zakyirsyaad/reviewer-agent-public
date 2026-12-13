import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { isDenied, ToolRefused } from "../tools/guard.js";
import { parseRustFile, type RustContext } from "./rust.js";
import { MAX_SOURCE_BYTES } from "./sources.js";
import type { IndexedFile, IndexedSymbol, RustMeta, SymbolKind } from "./types.js";

export interface Compiler {
  program: ts.Program;
  checker: ts.TypeChecker;
}

export interface ParsedFile {
  file: IndexedFile;
  symbols: IndexedSymbol[];
  rust?: RustMeta;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Relative import resolution with no package lookup, so node_modules never enters the graph. */
export function resolveImport(tree: string, containingFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
  const base = resolve(dirname(containingFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  const realTree = realpathSync(tree);
  for (const candidate of candidates) {
    if (!isInside(realTree, candidate)) continue;
    const rel = toPosix(relative(realTree, candidate));
    if (rel === "" || isDenied(rel) || rel.split("/").includes("node_modules")) continue;
    try {
      if (!lstatSync(candidate).isFile()) continue;
      // A committed directory symlink is not part of the export, even when the file at its end is real.
      if (realpathSync(candidate) !== candidate) continue;
      return rel;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function readRepoFile(tree: string, path: string): string {
  if (isAbsolute(path)) throw new ToolRefused("absolute paths are not allowed");
  const realTree = realpathSync(tree);
  const full = resolve(tree, path);
  if (!isInside(realTree, full)) throw new ToolRefused("path is outside the repository");
  const rel = toPosix(relative(realTree, full));
  if (isDenied(rel)) throw new ToolRefused("this file is not available");
  if (lstatSync(full).isSymbolicLink()) throw new ToolRefused("symlinks are not followed");
  if (realpathSync(full) !== full) throw new ToolRefused("symlinks are not followed");
  return readFileSync(full, "utf8");
}

/** The head text's hash, so a reused index entry can be checked against the export it claims to describe. */
export function sourceHash(tree: string, path: string): string {
  return createHash("sha256").update(readRepoFile(realpathSync(tree), path)).digest("hex");
}

const MAX_CONFIG_BYTES = 1_000_000;

function readConfig(tree: string): ts.CompilerOptions | null {
  let text: string;
  try {
    const info = lstatSync(join(tree, "tsconfig.json"));
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_CONFIG_BYTES) return null;
    text = readRepoFile(tree, "tsconfig.json");
  } catch {
    return null;
  }
  const parsed = ts.parseConfigFileTextToJson("tsconfig.json", text);
  if (parsed.error || !parsed.config) return null;
  const converted = ts.convertCompilerOptionsFromJson(parsed.config.compilerOptions ?? {}, tree);
  return { ...converted.options, noEmit: true, skipLibCheck: true };
}

export function createCompiler(tree: string, files: string[]): Compiler | null {
  const realTree = realpathSync(tree);
  const options = readConfig(realTree);
  if (!options) return null;
  const libDir = dirname(ts.getDefaultLibFilePath(options));
  const realLibDir = realpathSync(libDir);

  const readAllowed = (fileName: string): string | null => {
    const full = resolve(fileName);
    if (isInside(libDir, full)) {
      try {
        const info = lstatSync(full);
        if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SOURCE_BYTES) return null;
        const real = realpathSync(full);
        if (!isInside(realLibDir, real)) return null;
        return readFileSync(real, "utf8");
      } catch {
        return null;
      }
    }
    if (!isInside(realTree, full)) return null;
    const rel = toPosix(relative(realTree, full));
    if (rel === "" || isDenied(rel) || rel.split("/").includes("node_modules")) return null;
    try {
      const info = lstatSync(full);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SOURCE_BYTES) return null;
      if (realpathSync(full) !== full) return null;
      return readFileSync(full, "utf8");
    } catch {
      return null;
    }
  };

  const host: ts.CompilerHost = {
    getSourceFile: (fileName, languageVersion) => {
      const text = readAllowed(fileName);
      return text === null ? undefined : ts.createSourceFile(fileName, text, languageVersion, true);
    },
    getDefaultLibFileName: (compilerOptions) => ts.getDefaultLibFilePath(compilerOptions),
    writeFile: () => {
      throw new Error("indexing does not write");
    },
    getCurrentDirectory: () => realTree,
    getDirectories: () => [],
    fileExists: (fileName) => readAllowed(fileName) !== null,
    readFile: (fileName) => readAllowed(fileName) ?? undefined,
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    resolveModuleNames: (moduleNames, containingFile) =>
      moduleNames.map((name) => {
        const resolved = resolveImport(tree, containingFile, name);
        return resolved === null
          ? undefined
          : {
              resolvedFileName: join(realTree, resolved),
              isExternalLibraryImport: false,
              extension: resolved.endsWith(".tsx") ? ts.Extension.Tsx : ts.Extension.Ts,
            };
      }),
  };

  const program = ts.createProgram(files.map((file) => join(realTree, file)), options, host);
  return { program, checker: program.getTypeChecker() };
}

function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

function exported(node: ts.Node): boolean {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
}

function importsOf(source: ts.SourceFile, tree: string, fullPath: string): IndexedFile["imports"] {
  const imports: IndexedFile["imports"] = [];
  for (const statement of source.statements) {
    const specifier = ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : ts.isImportEqualsDeclaration(statement) &&
            ts.isExternalModuleReference(statement.moduleReference) &&
            ts.isStringLiteral(statement.moduleReference.expression)
          ? statement.moduleReference.expression.text
          : null;
    if (specifier === null) continue;
    imports.push({ specifier, resolved: resolveImport(tree, fullPath, specifier) });
  }
  return imports;
}

function symbolsOf(source: ts.SourceFile, path: string): IndexedSymbol[] {
  const symbols: IndexedSymbol[] = [];
  const add = (name: string | undefined, kind: SymbolKind, node: ts.Node, isExported: boolean): void => {
    if (!name) return;
    const startLine = lineOf(source, node.getStart(source));
    symbols.push({
      id: `${path}#${name}@${startLine}`,
      name,
      kind,
      path,
      startLine,
      endLine: lineOf(source, node.getEnd()),
      exported: isExported,
    });
  };

  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      add(statement.name?.text, "function", statement, exported(statement));
    } else if (ts.isClassDeclaration(statement)) {
      const classExported = exported(statement);
      add(statement.name?.text, "class", statement, classExported);
      for (const member of statement.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          add(member.name.text, "method", member, classExported);
        }
      }
    } else if (ts.isVariableStatement(statement)) {
      const statementExported = exported(statement);
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) add(declaration.name.text, "const", declaration, statementExported);
      }
    } else if (ts.isTypeAliasDeclaration(statement)) {
      add(statement.name.text, "type", statement, exported(statement));
    } else if (ts.isInterfaceDeclaration(statement)) {
      add(statement.name.text, "interface", statement, exported(statement));
    } else if (ts.isEnumDeclaration(statement)) {
      add(statement.name.text, "enum", statement, exported(statement));
    }
  }
  return symbols;
}

export function parseSourceFile(tree: string, path: string, compiler: Compiler | null, rust?: RustContext): ParsedFile {
  if (path.endsWith(".rs")) {
    if (!rust) throw new Error("a Rust file needs a Rust parser");
    return parseRustFile(tree, path, rust.roots, rust.parser);
  }
  const realTree = realpathSync(tree);
  const text = readRepoFile(realTree, path);
  const fullPath = resolve(realTree, path);
  const source =
    compiler?.program.getSourceFile(fullPath) ?? ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true);
  const file: IndexedFile = {
    path: toPosix(path),
    language: path.endsWith(".tsx") ? "tsx" : "ts",
    hash: createHash("sha256").update(text).digest("hex"),
    lines: text.split("\n").length,
    imports: importsOf(source, tree, fullPath),
  };
  return { file, symbols: symbolsOf(source, toPosix(path)) };
}
