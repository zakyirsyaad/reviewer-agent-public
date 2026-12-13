// The house test style: numbered sections, an `expect` that counts failures instead of
// stopping, and a non-zero exit at the end when anything failed.

import { isDeepStrictEqual, inspect } from "node:util";

export function suite(name: string, sections: number) {
  let failures = 0;
  let checks = 0;
  let current = 0;
  console.log(`\n${name}`);
  return {
    section(title: string) {
      current += 1;
      console.log(`\n[${current}/${sections}] ${title}`);
    },
    expect(label: string, actual: unknown, wanted: unknown) {
      checks += 1;
      if (isDeepStrictEqual(actual, wanted)) {
        console.log(`  ok   ${label}`);
      } else {
        failures += 1;
        console.log(`  FAIL ${label}\n       got:  ${inspect(actual, { depth: 4 })}\n       want: ${inspect(wanted, { depth: 4 })}`);
      }
    },
    finish() {
      if (current !== sections) {
        failures += 1;
        console.log(`  FAIL ran ${current} sections, declared ${sections}`);
      }
      console.log(`\n${name}: ${checks - failures}/${checks} checks passed`);
      if (failures > 0) throw new Error(`${name}: ${failures} failure(s)`);
    },
  };
}
