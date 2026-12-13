const IN_TESTS_DIR = /(^|\/)__tests__\//;
const TEST_NAME = /\.(test|spec)\.(ts|tsx)$/;
const IN_TESTS_FOLDER = /(^|\/)tests\//;
const TESTS_FILE = /(^|\/)tests\.(ts|tsx|rs)$/;
const RUST_TEST_NAME = /_test\.rs$/;

/** A path-only test check, used to demote test candidates without reading the file. */
export function isTestPath(path: string): boolean {
  return IN_TESTS_DIR.test(path) || TEST_NAME.test(path) || IN_TESTS_FOLDER.test(path) || TESTS_FILE.test(path) || RUST_TEST_NAME.test(path);
}
