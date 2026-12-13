#!/usr/bin/env python3
"""Finish a GitHub App manifest registration and write PR-Agent's settings file.

Trades the one-time `code` from the redirect URL for the App id, private key and webhook
secret, fills config/secrets.example.toml with them and the provider key, and writes
secrets/.secrets.toml (mode 400, owned by the container user). No secret is printed.

Usage:  PROVIDER_KEY=... python3 scripts/register_app.py <code>
"""
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "config" / "secrets.example.toml"
OUT = ROOT / "secrets" / ".secrets.toml"
CONTAINER_UID = "10001"


def render(template: str, provider_key: str, app_id: int, webhook_secret: str, pem: str) -> str:
    """Fill the template; a placeholder left behind would boot a reviewer that cannot log in."""
    # A JSON string is a valid TOML basic string.
    filled = (
        template.replace('"REPLACE_WITH_PROVIDER_KEY"', json.dumps(provider_key))
        .replace("app_id = 0", f"app_id = {int(app_id)}")
        .replace('"REPLACE_WITH_WEBHOOK_SECRET"', json.dumps(webhook_secret))
        .replace("REPLACE_WITH_PRIVATE_KEY", pem.strip())
    )
    if "REPLACE_WITH_" in filled or "app_id = 0\n" in filled or "[github]" not in filled:
        raise ValueError("config/secrets.example.toml no longer matches this script's placeholders")
    return filled


def main() -> None:
    if len(sys.argv) != 2 or not re.fullmatch(r"[A-Za-z0-9_-]+", sys.argv[1]):
        sys.exit("usage: python3 scripts/register_app.py <code from the redirect URL>")
    if OUT.exists():
        sys.exit(f"{OUT} already exists; move it away first so nothing is overwritten.")
    provider_key = os.environ.get("PROVIDER_KEY", "").strip()
    if not provider_key:
        sys.exit("Set PROVIDER_KEY first.")

    req = urllib.request.Request(
        f"https://api.github.com/app-manifests/{sys.argv[1]}/conversions",
        method="POST",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "reviewer-agent-setup"},
    )
    try:
        app = json.load(urllib.request.urlopen(req, timeout=30))
    except urllib.error.HTTPError as e:
        sys.exit(f"GitHub answered {e.code}. The code is single-use and expires after an hour.")

    text = render(TEMPLATE.read_text(), provider_key, app["id"], app.get("webhook_secret") or "", app["pem"])
    OUT.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(OUT, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    # The container runs as UID 10001 and must read it; nobody else needs to.
    subprocess.run(["sudo", "chown", f"{CONTAINER_UID}:{CONTAINER_UID}", str(OUT)], check=True)
    subprocess.run(["sudo", "chmod", "400", str(OUT)], check=True)

    print(f"App created: {app['slug']} (id {app['id']})")
    print(f"Install:     https://github.com/apps/{app['slug']}/installations/new")
    print(f"Wrote {OUT} (mode 400, owner {CONTAINER_UID}). No secret was printed.")


if __name__ == "__main__":
    main()
