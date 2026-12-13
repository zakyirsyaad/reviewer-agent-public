import { isTestPath } from "../src/index/test-path.js";
import { suite } from "./harness.js";

const t = suite("index-test-path", 1);
t.section("test paths");
{
  const yes = [
    "src/__tests__/composer.test.ts",
    "src/hooks/useDismiss.test.tsx",
    "src/lib/window-mode.spec.ts",
    "src/components/Workspace.spec.tsx",
    "tests/store.rs",
    "src-tauri/tests/env_resolver_test.rs",
    "src-tauri/src/files_test.rs",
    "src-tauri/src/acp/manager/tests.rs",
    "src/tests.ts",
  ];
  const no = [
    "src/contest.ts",
    "src/attestation.test-utils.ts",
    "src/latest/index.ts",
    "src/components/ComposerDock.tsx",
    "src-tauri/src/files.rs",
  ];
  t.expect("test paths are recognised", yes.map(isTestPath), yes.map(() => true));
  t.expect("other paths are not", no.map(isTestPath), no.map(() => false));
}
t.finish();
