# Deployment

How the `pr-agent` service is deployed: the public ingress, the tunnel, the container, upgrades and
secrets. Configuration values live in `config/secrets.example.toml`; this page covers the wiring around
them.

## Network layout

```
GitHub App ──webhook (HTTPS)──► public VPS
                                  nginx: /pr-agent/api/v1/github_webhooks
                                     │ proxies to 127.0.0.1:52150
                                     ▼
                                  SSH tunnel (systemd unit)
                                     │ forwards 127.0.0.1:52150
                                     ▼
                                  Oracle host
                                     │ docker compose
                                     ▼
                                  container pr-agent, bound to 127.0.0.1:52150
```

The webhook URL and TLS live on the public VPS. The container, the App private key and the provider key
live on the Oracle host, and port 52150 is never exposed publicly.

`deploy/pr-agent-tunnel.service` keeps the tunnel up; adjust its `ExecStart` to your host, user and key
path. The service uses `-L 127.0.0.1:52150:127.0.0.1:52150` with `ExitOnForwardFailure=yes` and keepalive
options, so a dropped tunnel restarts instead of hanging webhooks.

## GitHub App

Register the App with the webhook pointing at the public VPS:

- URL: `https://<vps-host>/pr-agent/api/v1/github_webhooks`
- Permissions: Pull requests read & write, Issues read & write, Contents read, Checks read & write,
  Metadata read.
- Events: Pull request, Issue comment, Push.
- Choose repositories under the installation settings; one App can serve several repositories.

`scripts/register_app.py` turns a manifest code into `secrets/.secrets.toml`. By hand, copy
`config/secrets.example.toml`, fill it in, then:

```bash
sudo chown 10001:10001 secrets/.secrets.toml
sudo chmod 400 secrets/.secrets.toml
```

The mode and owner matter: the container runs as UID 10001 and reads the file read-only through a mount.

## Container

```bash
docker compose up -d --build   # build the pinned tag and start
docker compose config          # validate
docker compose stop            # stop; restart: unless-stopped keeps it down across reboots
```

`GUNICORN_WORKERS` stays at 1. Reviews run as background tasks tracked per process, so a second worker
cannot see or cancel a review started in the first, and latest-wins would silently break.

## Upgrading PR-Agent

Change the version in `image:` and `build.context` together, rebuild, and watch one real review.
`hooks/sitecustomize.py` wraps `PRReviewer.run` and uses the private `_upsert_check_run`; an upstream
rename disables the check (the review itself keeps working, and the log says why). The wrapper also
installs latest-wins and the verdict text, and both reuse `_check_pull_request_event`, `apply_repo_settings`
and `_perform_auto_commands_github`, so re-check those names after an upgrade.

## Secrets

`secrets/` is git-ignored and must stay that way. It holds the provider key, the App private key and the
webhook secret. `secrets/model.env` holds the benchmark model settings; `secrets/.secrets.toml` is the
rendered PR-Agent settings file, mode 400, owner 10001.

## Verifying a deployment

- `curl -s http://127.0.0.1:52150/` answers.
- A test PR shows "PR Agent - Review" in its checks and a review comment.
- The container log shows the command and the model, with no provider errors.
- A second push updates the same PR without a duplicate review.
