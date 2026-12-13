# reviewer-agent

Automatic pull request reviews: a self-hosted [PR-Agent](https://github.com/the-pr-agent/pr-agent)
GitHub App, with a progress check on every PR. It talks straight to the model provider and has no
dependency on any other project.

This repo holds only what is ours. The image is upstream's, unmodified, pinned in `compose.yaml`:

| Path | What it is |
|---|---|
| `compose.yaml` | Builds and runs PR-Agent v0.48.0 on `127.0.0.1:52150` |
| `config/secrets.example.toml` | All settings: provider, model, effort, streaming |
| `hooks/sitecustomize.py` | Adds the "PR Agent - Review" check run without changing the image |
| `scripts/register_app.py` | Turns a GitHub App manifest code into `secrets/.secrets.toml` |
| `scripts/probe_model.py` | Checks the configured model is served and honours `reasoning_effort` |
| `deploy/pr-agent-tunnel.service` | Forwards the webhook port from the public VPS to the Oracle host |
| `deep-reviewer/` | A repo-aware review agent, its repo index, and its benchmark, not deployed yet |
| `config/deep-reviewer.env.example` | Documents `secrets/model.env` for `deep-reviewer/` |

The model is `deepseek-v4.1-flash` on OpenCode Go, effort `max`, streaming.

## Setup

1. **Register a GitHub App** with a webhook URL pointing at this service (HTTPS, proxied to
   `127.0.0.1:52150`, path `/api/v1/github_webhooks`).
   - Permissions: Pull requests read & write, Issues read & write, Contents read, Checks read &
     write, Metadata read.
   - Events: Pull request, Issue comment, Push.
2. **Write the settings file**, either way:
   - Registered through a manifest: `PROVIDER_KEY=... python3 scripts/register_app.py <code>`
   - Registered by hand: copy `config/secrets.example.toml` to `secrets/.secrets.toml`, fill it in,
     then `sudo chown 10001:10001 secrets/.secrets.toml && sudo chmod 400 secrets/.secrets.toml`.
3. **Start it:** `docker compose up -d --build`
4. **Check it:** `curl -s http://127.0.0.1:52150/` should answer, and a new PR should show
   "PR Agent - Review" in its checks. Pick the repos under the App's installation settings.

Stop it with `docker compose stop`. `restart: unless-stopped` keeps a stopped container down across
reboots.

## Changing the model

Edit `model`, `fallback_models` and `additional_reasoning_effort_models` in `secrets/.secrets.toml`
(all three name the model), plus `api_base` and `force_streaming_api_base_substrings` for a new
provider, then `docker compose restart`. Mirror the change in the example file. PR-Agent sends
`reasoning_effort` only to models listed in `additional_reasoning_effort_models`.

OpenCode Go also requires the `OPENAI_CUSTOM_HEADERS` block in `compose.yaml`. It sends the
`x-opencode-session` header that LiteLLM does not add, and Go rejects requests without it.

`scripts/probe_model.py` reads `secrets/model.env` and proves an id before you switch: a catalogue
can list a model that does not answer, so read the reply. It is not a test and spends quota.

## Upgrading PR-Agent

Change the version in `image:` and `build.context` together, rebuild, and watch one real review.
`hooks/sitecustomize.py` wraps `PRReviewer.run` and uses the private `_upsert_check_run`, so an
upstream rename turns the check off (the review itself keeps working, and the log says why).

## Tests

```bash
python3 hooks/test_review_check.py
python3 scripts/test_register_app.py
```

Both run offline, with no PR-Agent install, no account and no network.

## Deployment

The container runs on the Oracle host `oracle-host`. The public VPS `vps-host` keeps the webhook
endpoint and forwards `127.0.0.1:52150` to Oracle over an SSH tunnel
(`deploy/pr-agent-tunnel.service`). The webhook URL, TLS and GitHub App stay on the public VPS, and
port 52150 is never exposed on Oracle.

## Secrets

`secrets/` is git-ignored and must stay that way. It holds the provider key, the App's private key
and the webhook secret. `secrets/model.env` holds the benchmark model settings;
`secrets/.secrets.toml` is the rendered PR-Agent settings file, mode 400 owner 10001.
