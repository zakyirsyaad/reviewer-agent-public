# reviewer-agent

Self-hosted automatic pull request review. A pinned, unmodified [PR-Agent](https://github.com/the-pr-agent/pr-agent)
GitHub App posts reviews and a progress check on every PR, plus `deep-reviewer/`, a repo-aware review
agent and its benchmark.

## Two parts

| | Status | What it is |
|---|---|---|
| `pr-agent` service | Production | PR-Agent behind a GitHub App, with a "PR Agent - Review" check run, latest-wins on push, and incremental reviews |
| `deep-reviewer/` | Experimental | A review agent with a TypeScript/Rust repo index, a 60k context bundle, and a benchmark. Not deployed; its quality gate has not passed |

The `pr-agent` service is the part that runs today. `deep-reviewer/` is the reason this repository exists
as more than a deployment wrapper, but it is not a drop-in replacement for a hosted reviewer: measured
on a five-PR benchmark it recalls roughly a third to a half of Greptile's reported issues, so it is
shipped as an agent core and a benchmark, not as a service.

## Architecture

```
GitHub App ──webhook──► public VPS (nginx)
                          │ SSH tunnel, loopback only
                          ▼
                     Oracle host ── docker compose
                          │
                          ▼
                     container pr-agent ──► model provider (OpenAI-compatible)
                          ├── settings/secrets mount
                          └── hooks/sitecustomize.py (check run, latest-wins, verdict)
```

The image is upstream's, pinned in `compose.yaml`; nothing is patched. Two mounts carry all customisation:
the settings file and the `hooks/` module.

## Repository layout

| Path | Purpose |
|---|---|
| `compose.yaml` | Pinned PR-Agent image and the service definition |
| `config/secrets.example.toml` | Every setting: provider, model, effort, streaming |
| `hooks/sitecustomize.py` | Check run, latest-wins, and verdict without touching the image |
| `scripts/register_app.py` | Turns a GitHub App manifest code into `secrets/.secrets.toml` |
| `scripts/probe_model.py` | Checks a model id is served and honours `reasoning_effort` |
| `deploy/pr-agent-tunnel.service` | Forwards the webhook port from the public VPS to the Oracle host |
| `deep-reviewer/` | Repo index, review agent, and benchmark |
| `config/deep-reviewer.env.example` | Documents `secrets/model.env` for `deep-reviewer/` |

## Quick start

1. **Register a GitHub App** with a webhook URL for this service:
   - Permissions: Pull requests read & write, Issues read & write, Contents read, Checks read & write,
     Metadata read.
   - Events: Pull request, Issue comment, Push.
2. **Write the settings file**, by manifest (`PROVIDER_KEY=... python3 scripts/register_app.py <code>`)
   or by hand (copy `config/secrets.example.toml`, fill it, then set mode 400 and owner UID 10001).
3. **Start it:** `docker compose up -d --build`
4. **Verify:** `curl -s http://127.0.0.1:52150/` answers, and a new PR shows "PR Agent - Review" in its
   checks. Pick repositories under the App's installation settings.

Network layout, the tunnel, upgrades and the secret layout are in [docs/deployment.md](docs/deployment.md).

## Model and effort

The provider is OpenCode Go with `deepseek-v4.1-flash`. The service runs with `reasoning_effort: none`
and a 32,768-token output cap. The setting is deliberate: with `minimal` reasoning, a large review
prompt spent the whole output budget on reasoning and returned no content, which surfaced as a failed
review. `none` returns content reliably; reviews of a 49k-token diff complete in under a minute.

Changing the model means editing `model`, `fallback_models`, `additional_reasoning_effort_models`,
`api_base` and `force_streaming_api_base_substrings` in `secrets/.secrets.toml`, mirroring the change in
the example file, then `docker compose restart`. `scripts/probe_model.py` proves an id before a switch;
it is not a test and spends quota.

## deep-reviewer

`deep-reviewer/` is a reviewer that reads a repository, not just the diff:

- an index of files, symbols, imports and edges for TypeScript, TSX and Rust;
- a context bundle assembled from the changed symbols and their neighbours, bounded at 60k characters;
- a find/verify agent that only reports findings it can confirm against the code;
- a benchmark: replay points built from historical PR commits, with an index score and a review score.

Benchmark status: the index reaches 3/5 on its dev set and 2/5 on its hold-out against a 4/5 gate; the
T1 review proxy recalls 36–50% of a hosted reviewer's threads. The agent core is usable and tested; the
service is not built.

```bash
cd deep-reviewer
npm ci
npm test
npm run -s build
```

The benchmark itself needs a labelled corpus and provider credentials, described in
`docs/reviewer-agent-overview.md` and the design documents it references.

## Tests

```bash
python3 hooks/test_review_check.py
python3 scripts/test_register_app.py
cd deep-reviewer && npm test
```

All are offline: no PR-Agent install, no account, no network, no model call.

## Documentation

- [docs/reviewer-agent-overview.md](docs/reviewer-agent-overview.md) — architecture, decision history,
  evaluation results, and deployment options.
- [docs/deployment.md](docs/deployment.md) — network layout, tunnel, upgrades, secrets.
- [docs/setup.md](docs/setup.md) — step-by-step install, both for a repository on the running service and for a new host.

## Limitations

- PR-Agent has no repository-wide retrieval; it reviews the diff plus repository rules, so cross-file
  bugs can be missed.
- Review output is a first pass; it needs human triage, and false positives occur.
- One review runs at a time per container; large PRs take several minutes.
- `deep-reviewer/` is not deployed and does not meet its quality gate.

## License

No license has been chosen yet. Until one is added, the default copyright applies.
