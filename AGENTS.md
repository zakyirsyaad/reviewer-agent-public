# AGENTS.md

Guidance for coding agents working in this repository. Claude Code loads it through [CLAUDE.md](CLAUDE.md); other agents read this file directly. Edit this file, not the import.

Setup, model changes and upgrades are in [README.md](README.md). This file covers what the README doesn't.

Code, comments and commits are in English; explain things to the user in Bahasa Indonesia.

## Commands

The PR-Agent side has no build step, dependency install or lint config: it is standard-library Python (3.11+, for `tomllib`). `deep-reviewer/` is a separate npm package.

```bash
python3 hooks/test_review_check.py     # check-run wrapper
python3 scripts/test_register_app.py   # settings-file rendering
```

Each test file is a plain script with its own `expect()` helper. It runs on import and ends in `sys.exit`, so don't run these under pytest. There is no way to select one check; run the file, and it prints `ok` or `FAIL` per check and exits non-zero on failure. Add new checks in the same style, and keep them offline.

```bash
docker compose up -d --build   # build PR-Agent from the pinned tag and start it
docker compose config          # validate compose.yaml
```

`python3 scripts/probe_model.py` is not a test: it calls the live provider, uses quota, and reads `secrets/model.env`.

In `deep-reviewer/` (Node 22, needs `rg` and `git` on the PATH):

```bash
npm test                 # every offline suite
npm run -s test:tools    # one suite; each test/<name>.test.ts has a test:<name> script
npm run -s build         # type check, tsc --noEmit
npx tsx bin/index.ts build --repo <clone> --commit <sha> --out benchmark/data/index/<repo>.json
npx tsx bin/index.ts context --index <index>.json --tree <export> --commit <sha> --diff <diff>
npx tsx bin/index-eval.ts --prs owner/repo#1,owner/repo#2 --labeler deepseek-v4.1-flash --budget 1.5
```

The index reads only the exported tree and TypeScript lib files. It parses TS, TSX and Rust with pinned native bindings (`tree-sitter@0.22.4`, `tree-sitter-rust@0.24.0`); `node_modules`, `.env` and repository code execution are outside it. The five-PR evaluations scored 1/5 for v1 (TS only), 0/5 for v2 (Rust plus weighted ranking), 2/5 for v3 (test-aware ranking and bundle admission) and 2/5 on the v3 set for v4 (symbol-first path cost; dev 3/5). Results: `docs/superpowers/results/2026-12-12-index-v2-eval.md`, `2026-12-12-index-v3-eval.md` and `2026-12-12-index-v4-eval.md`. The open problems are flat caller ties (a `calls` edge costs 0.0, so every caller is equal) and three-hop symbol paths; v5 needs a fresh hold-out because the v3 dev set was used up here.

Tests are plain scripts using `test/harness.ts`, with no model, network or GitHub. `bin/provider-check.ts` and `bin/benchmark.ts` are not tests: they call the live provider and spend money.

## Architecture

PR-Agent itself is not in this repo and is never patched. The image is upstream's, unmodified, pinned to v0.48.0 and customised through two mounts, both set up in `compose.yaml`:

- **Settings:** `secrets/.secrets.toml` is mounted over PR-Agent's `settings_prod/.secrets.toml`. It is rendered from `config/secrets.example.toml`, which is the only tracked record of the configuration.
- **Code:** `hooks/` is mounted and put first on `PYTHONPATH`, so Python imports `hooks/sitecustomize.py` at interpreter startup. That file monkeypatches `PRReviewer.run` to open and close the "PR Agent - Review" check run.
- **Provider:** the image talks to OpenCode Go as an OpenAI-compatible endpoint. Go requires `x-opencode-session`, so `compose.yaml` sets `OPENAI_CUSTOM_HEADERS`; without it Go rejects every request.

`deep-reviewer/` is a repo-aware reviewer built to run beside PR-Agent, designed in `docs/superpowers/specs/2026-11-02-deep-reviewer-design.md`. So far it is the agent core and a benchmark; nothing of it is deployed. The service in Phase 3 only gets built if the benchmark passes gate G1.

- `src/agent/review.ts` lists candidates from the diff in one request, then verifies each with the read-only tools in `src/tools/`.
- `src/agent`, `src/tools`, `src/provider` and `src/workspace` must not depend on GitHub. A test enforces it, and it is what keeps the benchmark unable to write to a repo.
- `benchmark/` replays old PR commits through deep-reviewer and PR-Agent's plain-diff CLI, then scores them against Greptile's recorded reviews.

## Constraints that span files

**`deep-reviewer/`**
- Everything from a PR or repo is untrusted. New tools must go through `src/tools/guard.ts`, and agent output goes through `src/agent/sanitize.ts` last.
- `example-org/private-repo` is read-only. All GitHub API calls in `benchmark/` go through `ghRead`, nothing fetches into private-repo's local clone (only example-app's own clone is cloned and fetched), no benchmark process may load `hooks/sitecustomize.py`, and repo text stays in the git-ignored `benchmark/data/`.
- A repository's own code never runs. PR-Agent starts with `-P` so nothing in the export can shadow a module, and a diff passes through `withoutFiles(..., isDenied)` before either arm sees it.
- Recall and false positives in G1 both use `CONFIRMED` findings only. Don't count `PLAUSIBLE` in one and not the other.
- The hold-out is scored once per gate. `bin/benchmark.ts` enforces the order, and `freeze` pins this package's git tree and the model; don't work around it.
- `poolFindings` only says findings are near each other. Whether they are the same problem is the labeller's call, and a label can split a row. It merges across commits on purpose: spec section 8 scores a bug at the commit first seen.

**`hooks/sitecustomize.py`**
- It must never break a review. Failures of the wrapper itself are logged and swallowed, while errors from the review are reported on the check and re-raised.
- It loads in every Python process in the container, and `install()` returns silently if `pr_agent` can't be imported. That is why `PYTHONPATH` in `compose.yaml` also needs `/app`; without it the check disappears with no log line.
- The check is progress, not a gate. A review with findings concludes `neutral`, not `failure`.
- It depends on PR-Agent internals (`_upsert_check_run`, `prediction_data`, `_load_review_yaml`, the review YAML keys), so re-check these when upgrading.
- It replaces `handle_push_trigger_for_new_commits` with latest-wins: a pushed commit cancels the review running for that PR and reviews the newest head. It reuses `_check_pull_request_event`, `apply_repo_settings`, `_perform_auto_commands_github` and the eligibility check, so those names must exist after an upgrade.
- Reviews run as background tasks tracked per process, so `GUNICORN_WORKERS` stays at 1. With two workers a push can land in the worker that is not running the review, and nothing cancels it.
- It wraps `publish_incomplete_files_comment` to drop the "split this PR into 3,000 files" notice when the head moved mid-collection; the newest commit is already being reviewed. The notice is kept for a genuinely truncated file list.
- It appends the verdict ("No issues found", "N issue(s) to review") to PR-Agent's persistent-review notice, so the last comment states the outcome. It finds that comment by its "updated to latest commit" text and the reviewed sha; without one, it posts the verdict as its own comment.

**`config/secrets.example.toml`**
- `scripts/register_app.py` fills it by exact string replacement and refuses to write if a placeholder is left over. Changing `REPLACE_WITH_*` or `app_id = 0` means changing the script too.
- `scripts/test_register_app.py` reads the real template and fails if it contains the word "bridge" or "52130", even in a comment. This keeps the project free of the old Antigravity bridge.
- The model id appears in `model`, `fallback_models` and `additional_reasoning_effort_models`, and the provider host in `api_base` and `force_streaming_api_base_substrings`. `scripts/probe_model.py` reads both from `secrets/model.env`, so keep that file in step.
- Forced streaming needs `custom_llm_provider`, and `reasoning_effort` is sent only to models in `additional_reasoning_effort_models`. If either is missing, requests quietly go out non-streaming or without effort.
- `compose.yaml` overrides the effort to `none` with `CONFIG__REASONING_EFFORT` and sets `CONFIG__MAX_OUTPUT_TOKENS` to 32768. `minimal` still spent the whole output cap on reasoning for a 49k-token review prompt (PR #3) and returned no content with `finish_reason: length`; `none` measured zero reasoning tokens and is the setting now.
- `compose.yaml` also overrides `GITHUB_APP__PUSH_COMMANDS` to `/review -i`, so a push reviews only the commits since the last review. A full `/review` on every push made the model reread the whole pull request and its reasoning ran into the output cap.

## Secrets

Never print or read out values from `secrets/`, `*.env` or `*.bak` files, locally or on the VPS. `secrets/model.env` holds the benchmark model settings; `secrets/.secrets.toml` is the rendered PR-Agent settings file, mode 400 and owned by UID 10001, the container user, so reading or editing it needs sudo or a root-owned container on the host.

## Deployment

Public ingress is the VPS `ssh vps-host`: nginx proxies `/pr-agent/api/v1/github_webhooks` to `127.0.0.1:52150`, where a systemd SSH tunnel (`deploy/pr-agent-tunnel.service`) forwards to the Oracle host `oracle-host`. The container runs on Oracle and binds `127.0.0.1:52150`; port 52150 is not exposed publicly. The GitHub App is `0xrevieweragent` (id 0000000).

The old hand-made stack under `~/pr-agent-ops` on the public VPS is kept only for its App credentials and is no longer the running service. `compose.yaml` has run on Oracle, not on the public VPS.
