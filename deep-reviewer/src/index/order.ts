/** Code-unit order, so the same index or context sorts identically on every machine. */
export function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
