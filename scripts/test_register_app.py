"""Offline test for register_app.render: the settings file comes out complete and valid."""
import os
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import register_app  # noqa: E402

failures = 0


def expect(label, actual, wanted):
    global failures
    ok = actual == wanted
    failures += not ok
    print(("ok   " if ok else "FAIL ") + label + ("" if ok else f"\n       got:  {actual!r}\n       want: {wanted!r}"))


template = (ROOT / "config" / "secrets.example.toml").read_text()
pem = "-----BEGIN FAKE KEY-----\nabc\n-----END FAKE KEY-----\n"
out = tomllib.loads(register_app.render(template, 'k"ey', 123, "hook", pem))
expect("provider key is escaped", out["openai"]["key"], 'k"ey')
expect("app id is a number", out["github"]["app_id"], 123)
expect("webhook secret is set", out["github"]["webhook_secret"], "hook")
expect("private key keeps its lines", "abc" in out["github"]["private_key"].splitlines(), True)
expect("no bridge in the provider", "52130" in template or "bridge" in template.lower(), False)
expect("every model setting names the same model", out["config"]["fallback_models"], [out["config"]["model"]])
expect("production keeps a moderate finding cap", out["pr_reviewer"]["num_max_findings"], 8)
expect("findings are posted inline", out["pr_reviewer"]["inline_key_issues"], True)
expect("repo rules reach the model", out["config"]["repo_context_files"], ["AGENTS.md", "CLAUDE.md"])
expect("model is the OpenCode Go id", out["config"]["model"], "openai/deepseek-v4.1-flash")
expect("provider base is OpenCode Go", out["openai"]["api_base"], "https://opencode.ai/inference/go/openai/v1")
expect("streaming is forced on the OpenCode host", out["litellm"]["force_streaming_api_base_substrings"], ["opencode.ai"])

try:
    register_app.render("nothing to fill", "k", 1, "s", pem)
    expect("a stale template is refused", False, True)
except ValueError:
    expect("a stale template is refused", True, True)

print("\nall checks passed" if not failures else f"\n{failures} check(s) FAILED")
sys.exit(1 if failures else 0)
