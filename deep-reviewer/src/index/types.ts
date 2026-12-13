export type SymbolKind =
  | "function" | "class" | "method" | "const" | "type"
  | "interface" | "enum" | "struct" | "trait" | "module";

export type IndexedLanguage = "ts" | "tsx" | "rust";

export interface RustMeta {
  calls: { name: string; from: string }[];
  test: boolean;
}

export type EdgeKind = "imports" | "calls" | "references" | "tests";

export interface IndexedFile {
  path: string;
  language: IndexedLanguage;
  hash: string;
  lines: number;
  imports: { specifier: string; resolved: string | null }[];
}

export interface IndexedSymbol {
  id: string;
  name: string;
  kind: SymbolKind;
  path: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface IndexedEdge {
  from: string;
  to: string;
  kind: EdgeKind;
}

export interface RepoIndex {
  schemaVersion: 2;
  repo: string;
  commit: string;
  generatedAt: string;
  warnings: string[];
  files: IndexedFile[];
  symbols: IndexedSymbol[];
  edges: IndexedEdge[];
}

export interface ContextItem {
  path: string;
  startLine: number;
  endLine: number;
  reason: string;
  rank: number;
  text: string;
}

export interface ContextBundle {
  commit: string;
  items: ContextItem[];
  text: string;
  truncated: boolean;
  chars: number;
  /** Every candidate path in score order, before the budget cut. */
  ordered?: string[];
}

export const INDEX_SCHEMA_VERSION = 2;
