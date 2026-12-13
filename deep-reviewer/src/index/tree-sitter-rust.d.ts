declare module "tree-sitter-rust" {
  import Parser from "tree-sitter";

  const language: Parser.Language;
  export default language;
}
