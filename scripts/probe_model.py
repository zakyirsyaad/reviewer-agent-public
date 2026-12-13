"""Probe the configured model endpoint: is the model listed, does it stream, is effort honoured?

Reads the key, base URL and model id from secrets/model.env and never prints the key.
"""
import json
import os
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ENV = Path(__file__).resolve().parent.parent / "secrets" / "model.env"


def setting(name: str) -> str:
    value = os.environ.get(name)
    if value:
        return value
    for line in ENV.read_text().splitlines():
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()
    raise SystemExit(f"{name} is missing from secrets/model.env")


KEY = setting("MODEL_API_KEY")
BASE = setting("MODEL_API_BASE").rstrip("/")
MODEL = setting("MODEL_ID")
HEADERS = {
    "Authorization": "Bearer " + KEY,
    "Content-Type": "application/json",
    "User-Agent": "deep-reviewer-probe/0.1",
    "x-opencode-session": "probe-" + uuid.uuid4().hex,
}
PROMPT = "How many prime numbers are there below 60? Answer with just the number."


def models() -> None:
    try:
        req = urllib.request.Request(BASE + "/models", headers=HEADERS)
        ids = [m["id"] for m in json.load(urllib.request.urlopen(req, timeout=30))["data"]]
        print(f"models endpoint: {len(ids)} ids; {MODEL} listed: {MODEL in ids}")
    except urllib.error.HTTPError as e:
        print(f"models endpoint: HTTP {e.code} {e.read()[:200].decode(errors='replace')}")


def chat(effort: str) -> str:
    body = {
        "model": MODEL,
        "stream": True,
        "stream_options": {"include_usage": True},
        "messages": [{"role": "user", "content": PROMPT}],
        "reasoning_effort": effort,
    }
    start = time.time()
    req = urllib.request.Request(BASE + "/chat/completions", data=json.dumps(body).encode(), headers=HEADERS)
    try:
        resp = urllib.request.urlopen(req, timeout=300)
    except urllib.error.HTTPError as e:
        return f"effort={effort}: HTTP {e.code} {e.read()[:240].decode(errors='replace')}"
    text, reasoning_chars, usage, first = "", 0, None, None
    for raw in resp:
        line = raw.decode().strip()
        if not line.startswith("data:") or line == "data: [DONE]":
            continue
        if first is None:
            first = time.time() - start
        event = json.loads(line[5:])
        usage = event.get("usage") or usage
        for choice in event.get("choices", []):
            delta = choice.get("delta", {})
            text += delta.get("content") or ""
            reasoning_chars += len(delta.get("reasoning_content") or "")
    details = (usage or {}).get("completion_tokens_details") or {}
    return (
        f"effort={effort}: answer={text.strip()[:20]!r} first_event={first:.1f}s "
        f"total={time.time() - start:.1f}s reasoning_chars={reasoning_chars} "
        f"reasoning_tokens={details.get('reasoning_tokens')} completion_tokens={(usage or {}).get('completion_tokens')}"
    )


models()
for level in ("high", "max", "bogus-level"):
    print(chat(level))
