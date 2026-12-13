import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import ts from "typescript";
import type { Compiler, ParsedFile } from "./symbols.js";
import type { IndexedEdge, IndexedSymbol } from "./types.js";
import { crateScopeFor } from "./cargo.js";
import { isTestPath } from "./test-path.js";

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function insideImport(node: ts.Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isImportDeclaration(parent) || ts.isImportEqualsDeclaration(parent)) return true;
  }
  return false;
}

function isCallee(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

/** Import, call, reference and test edges. Without a compiler only the import and test edges exist. */
export function buildEdges(compiler: Compiler | null, files: ParsedFile[], crates?: Map<string, string>): IndexedEdge[] {
  const edges: IndexedEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: IndexedEdge): void => {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };

  for (const file of files) {
    const from = `${file.file.path}#file`;
    for (const imported of file.file.imports) {
      if (imported.resolved === null) continue;
      add({ from, to: `${imported.resolved}#file`, kind: "imports" });
      if (isTestPath(file.file.path) || file.rust?.test === true) add({ from, to: `${imported.resolved}#file`, kind: "tests" });
    }
  }
  if (compiler) addCompilerEdges(compiler, files, add);

  const byName = new Map<string, IndexedSymbol[]>();
  for (const file of files) {
    if (file.file.language !== "rust") continue;
    const scope = crates ? crateScopeFor(file.file.path, crates) : "";
    for (const symbol of file.symbols) {
      const key = `${scope}\u0000${symbol.name}`;
      const list = byName.get(key) ?? [];
      list.push(symbol);
      byName.set(key, list);
    }
  }
  for (const file of files) {
    if (file.file.language !== "rust") continue;
    const scope = crates ? crateScopeFor(file.file.path, crates) : "";
    for (const call of file.rust?.calls ?? []) {
      const targets = byName.get(`${scope}\u0000${call.name}`) ?? [];
      const target = targets[0];
      if (targets.length === 1 && target) add({ from: call.from, to: target.id, kind: "calls" });
    }
  }

  return edges;
}

function addCompilerEdges(compiler: Compiler, files: ParsedFile[], add: (edge: IndexedEdge) => void): void {
  const byPath = new Map(files.map((file) => [file.file.path, file]));
  const realTree = realpathSync(compiler.program.getCurrentDirectory());
  const sources = new Map<string, ts.SourceFile>();
  for (const source of compiler.program.getSourceFiles()) {
    const rel = toPosix(relative(realTree, source.fileName));
    if (!rel.startsWith("..")) sources.set(rel, source);
  }

  const targetOf = (symbol: ts.Symbol | undefined): string | null => {
    if (!symbol) return null;
    let resolved = symbol;
    if ((resolved.flags & ts.SymbolFlags.Alias) !== 0) {
      try {
        resolved = compiler.checker.getAliasedSymbol(resolved);
      } catch {
        // an alias that cannot be resolved is not a target
      }
    }
    for (const declaration of resolved.declarations ?? []) {
      const source = declaration.getSourceFile();
      const rel = toPosix(relative(realTree, source.fileName));
      if (rel.startsWith("..")) continue;
      const line = source.getLineAndCharacterOfPosition(declaration.getStart(source)).line + 1;
      const name = ts.getNameOfDeclaration(declaration);
      const text = name && ts.isIdentifier(name) ? name.text : null;
      const candidates = byPath.get(rel)?.symbols ?? [];
      const target = text === null
        ? candidates.find((entry) => entry.startLine === line)
        : candidates.find((entry) => entry.startLine === line && entry.name === text);
      if (target) return target.id;
    }
    return null;
  };

  const enclosing = (file: ParsedFile, line: number): string => {
    let best: ParsedFile["symbols"][number] | undefined;
    for (const symbol of file.symbols) {
      if (line < symbol.startLine || line > symbol.endLine) continue;
      if (!best || symbol.startLine > best.startLine || (symbol.startLine === best.startLine && symbol.endLine < best.endLine)) {
        best = symbol;
      }
    }
    return best?.id ?? `${file.file.path}#file`;
  };

  for (const file of files) {
    const source = sources.get(file.file.path);
    if (!source) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const target = targetOf(compiler.checker.getSymbolAtLocation(node.expression));
        if (target) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          add({ from: enclosing(file, line), to: target, kind: "calls" });
        }
      } else if (ts.isIdentifier(node) && !insideImport(node) && !isCallee(node)) {
        const target = targetOf(compiler.checker.getSymbolAtLocation(node));
        if (target && !target.startsWith(`${file.file.path}#`)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          add({ from: enclosing(file, line), to: target, kind: "references" });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
}
