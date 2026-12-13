"""CI-style progress for PR-Agent reviews, without changing the PR-Agent image.

Mounted into the container as /opt/pr-agent-hooks/sitecustomize.py (PYTHONPATH puts it first),
so Python imports it at startup. It wraps PRReviewer.run: a "PR Agent - Review" check run is
opened as in_progress when a review starts and always completed when it ends:

    success   - the review found nothing to flag
    neutral   - the review has findings to read (they are posted as the usual PR comment)
    failure   - a security concern was reported, or the review raised or timed out
    skipped   - the pull request had no files to review
    cancelled - the review task was cancelled (e.g. the server shut down)

The check is progress, not a gate. It uses PR-Agent's own GitHub provider (_upsert_check_run),
so it needs the App's "Checks: read & write" permission; without it the review runs as before
and the log says the check could not be written. Nothing here may break a review: every
failure of the wrapper itself is logged and swallowed.

It also replaces PR-Agent's push trigger with latest-wins: a new commit pushed while a review
is running cancels that review (its check becomes cancelled) and reviews the newest commit
instead. PR-Agent's own slot queues the second push and drops the third, which leaves the pull
request reviewed at a stale commit.
"""
import asyncio
import os
import time

CHECK_NAME = "review"  # PR-Agent shows it as "PR Agent - Review"
TIMEOUT_SECONDS = int(os.environ.get("PR_AGENT_REVIEW_CHECK_TIMEOUT_SECONDS", "1800"))
MAX_SUMMARY = 60000  # GitHub caps a check-run summary at 65535 characters
SUPERSEDED_FILES_MESSAGE = "GitHub pull-request revision changed while collecting files"


def _is_superseded_files_error(message: str) -> bool:
    """True when the file list failed only because a newer commit landed mid-collection."""
    return SUPERSEDED_FILES_MESSAGE in (message or "")


def _log():
    try:
        from pr_agent.log import get_logger

        return get_logger()
    except Exception:  # pragma: no cover - logging must never be the failure
        import logging

        return logging.getLogger("pr-agent-review-check")


async def _write(provider, body: dict) -> bool:
    """Create or update the check run; True when GitHub accepted it."""
    try:
        ok = await asyncio.to_thread(provider._upsert_check_run, CHECK_NAME, body)
        if not ok:
            _log().warning("review check: GitHub did not accept the check run (is 'Checks: read & write' granted?)")
        return bool(ok)
    except Exception as e:
        _log().warning(f"review check: could not write the check run: {type(e).__name__}: {e}")
        return False


def _settings_text() -> str:
    try:
        from pr_agent.config_loader import get_settings

        cfg = get_settings().config
        return f"model `{cfg.get('model')}`, effort `{cfg.get('reasoning_effort')}`"
    except Exception:
        return "PR-Agent"


def _review_data(reviewer):
    data = getattr(reviewer, "prediction_data", None)
    if data is None and getattr(reviewer, "prediction", None):
        loader = getattr(reviewer, "_load_review_yaml", None)
        if callable(loader):
            try:
                data = loader(reviewer.prediction)
            except Exception:
                data = None
    review = data.get("review") if isinstance(data, dict) else None
    return review if isinstance(review, dict) else None


def _as_text(value) -> str:
    return str(value or "").strip()


def verdict(reviewer, seconds: float) -> dict:
    """The completed check for a review that ran to the end."""
    took = f"{seconds / 60:.1f} min" if seconds >= 60 else f"{seconds:.0f} s"
    review = _review_data(reviewer)
    if review is None:
        has_files = True
        try:
            has_files = bool(reviewer.git_provider.get_files())
        except Exception:
            pass
        if not has_files:
            return _done("skipped", "No files to review", "The pull request has no reviewable files.")
        return _done("failure", "No review was produced",
                     f"PR-Agent finished after {took} without a review it could read; see the service log.")

    issues = review.get("key_issues_to_review") or []
    if not isinstance(issues, list):
        issues = [issues]
    security = _as_text(review.get("security_concerns"))
    has_security = bool(security) and not security.lower().startswith("no")
    effort = _as_text(review.get("estimated_effort_to_review_[1-5]"))

    lines = [f"Reviewed in {took} with {_settings_text()}."]
    if effort:
        lines.append(f"Estimated effort to review: {effort}/5.")
    if issues:
        lines.append("")
        lines.append(f"**{len(issues)} issue(s) to review:**")
        for item in issues:
            if isinstance(item, dict):
                where = _as_text(item.get("relevant_file"))
                start = item.get("start_line")
                header = _as_text(item.get("issue_header")) or "Issue"
                lines.append(f"- **{header}** — `{where}{f':{start}' if start else ''}`")
            else:
                lines.append(f"- {_as_text(item)[:200]}")
    if has_security:
        lines.append("")
        lines.append(f"**Security concern:** {security[:1000]}")
    lines.append("")
    lines.append("The full review is the PR-Agent comment on the pull request.")
    summary = "\n".join(lines)

    if has_security:
        return _done("failure", "Security concern reported", summary)
    if issues:
        return _done("neutral", f"{len(issues)} issue(s) to review", summary)
    return _done("success", "No issues found", summary)


def _done(conclusion: str, title: str, summary: str) -> dict:
    return {"status": "completed", "conclusion": conclusion,
            "output": {"title": title, "summary": summary[:MAX_SUMMARY]}}


VERDICT_MARKER = "**Reviewer verdict:"
POINTER_MARKER = "updated to latest commit"


def _verdict_text(check: dict) -> str:
    output = check.get("output") or {}
    title = str(output.get("title") or "Review finished")
    summary = str(output.get("summary") or "").strip()
    return f"{VERDICT_MARKER} {title}**" + (f"\n{summary}" if summary else "")


def _pointer_sha(body: str) -> str:
    """The full sha in the notice's own commit URL, ignoring any older link before the pointer."""
    tail = (body or "").split(POINTER_MARKER, 1)[-1]
    for token in tail.split():
        if "/commit/" in token:
            return token.rsplit("/commit/", 1)[1].rstrip(").,;>")
    return ""


async def _publish_verdict(provider, check: dict) -> None:
    """Append the verdict to the persistent-review notice, so the last comment says the outcome."""
    pr = getattr(provider, "pr", None)
    if not callable(getattr(pr, "get_issue_comments", None)) or not callable(getattr(pr, "create_issue_comment", None)):
        return
    verdict = _verdict_text(check)
    sha = getattr(getattr(provider, "last_commit_id", None), "sha", None)

    def edit_pointer() -> bool:
        for comment in reversed(list(pr.get_issue_comments())):
            body = comment.body or ""
            if POINTER_MARKER not in body:
                continue
            if sha and _pointer_sha(body) != sha:
                continue
            base = body.split(VERDICT_MARKER, 1)[0].rstrip()
            comment.edit(f"{base}\n\n{verdict}")
            return True
        return False

    try:
        if not await asyncio.to_thread(edit_pointer):
            await asyncio.to_thread(pr.create_issue_comment, f"<!-- reviewer-agent:verdict -->\n{verdict}")
    except Exception as e:
        _log().warning(f"review verdict: could not publish: {type(e).__name__}: {e}")


def wrap(original):
    async def run(self, *args, **kwargs):
        provider = getattr(self, "git_provider", None)
        if not callable(getattr(provider, "_upsert_check_run", None)):
            return await original(self, *args, **kwargs)

        started = time.monotonic()
        opened = await _write(provider, {
            "status": "in_progress",
            "output": {"title": "Reviewing…", "summary": f"PR-Agent is reviewing this pull request with {_settings_text()}."},
        })
        result_check = None
        cancelled = False
        try:
            result = await asyncio.wait_for(original(self, *args, **kwargs), TIMEOUT_SECONDS)
            try:
                result_check = verdict(self, time.monotonic() - started)
            except Exception as e:
                result_check = _done("failure", "Could not read the review", f"{type(e).__name__}: {e}")
            return result
        except asyncio.TimeoutError:
            result_check = _done("failure", "Review timed out",
                                 f"The review did not finish within {TIMEOUT_SECONDS // 60} minutes and was stopped.")
            raise
        except asyncio.CancelledError:
            cancelled = True
            result_check = _done("cancelled", "Review cancelled", "The review task was cancelled before it finished.")
            raise
        except Exception as e:
            result_check = _done("failure", "Review failed", f"{type(e).__name__}: {str(e)[:500]}")
            raise
        finally:
            if opened:
                check = result_check or _done("failure", "Review failed", "The review ended unexpectedly.")
                await _write(provider, check)
                if not cancelled:
                    await _publish_verdict(provider, check)

    run._review_check_wrapped = True
    return run


class LatestWins:
    """One review per key. A newer trigger cancels the older task and starts its own."""

    def __init__(self):
        self._tasks = {}

    def trigger(self, key, factory):
        previous = self._tasks.get(key)
        if previous is not None and not previous.done():
            previous.cancel()
        task = asyncio.create_task(factory())
        self._tasks[key] = task
        task.add_done_callback(lambda done, key=key: self._forget(key, done))
        return task

    def _forget(self, key, task):
        if self._tasks.get(key) is task:
            self._tasks.pop(key, None)


def _install_latest_wins() -> None:
    """Replace the push trigger with one that cancels the review in progress for that PR."""
    try:
        from pr_agent.servers import github_app as gh
    except Exception as e:  # pragma: no cover - PR-Agent not importable here
        _log().warning(f"latest wins: not installed: {type(e).__name__}: {e}")
        return
    if getattr(gh.handle_push_trigger_for_new_commits, "_latest_wins", False):
        return
    latest = LatestWins()

    async def latest_wins(body, event, sender, sender_id, action, log_context, agent):
        pull_request, api_url = gh._check_pull_request_event(action, body, log_context)
        if not (pull_request and api_url):
            return {}
        gh.apply_repo_settings(api_url)
        if not gh.get_settings().github_app.handle_push_trigger:
            return {}
        before_sha = body.get("before")
        after_sha = body.get("after")
        merge_commit_sha = pull_request.get("merge_commit_sha")
        if before_sha == after_sha:
            return {}
        if gh.get_settings().github_app.push_trigger_ignore_merge_commits and after_sha == merge_commit_sha:
            return {}

        async def review():
            try:
                if gh.get_identity_provider().verify_eligibility("github", sender_id, api_url) is not gh.Eligibility.NOT_ELIGIBLE:
                    gh.get_logger().info(f"Performing latest review for {api_url=} because of {event=} and {action=}")
                    return await gh._perform_auto_commands_github("push_commands", agent, body, api_url, log_context)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                gh.get_logger().error(f"latest review failed for {api_url=}: {type(e).__name__}: {e}")

        latest.trigger(api_url, review)
        return {}

    latest_wins._latest_wins = True
    gh.handle_push_trigger_for_new_commits = latest_wins
    _log().info("latest wins: a new push cancels the review in progress for that PR")


def _install_superseded_review_guard() -> None:
    """Do not post PR-Agent's 'split this PR' notice when a newer push replaced the review.

    That notice is right when GitHub really truncated the file list. When the head moved
    mid-collection it is wrong advice: latest-wins is already reviewing the new commit.
    """
    try:
        from pr_agent.agent import pr_agent as agent_module
    except Exception as e:  # pragma: no cover - PR-Agent not importable here
        _log().warning(f"superseded review: not installed: {type(e).__name__}: {e}")
        return
    original = getattr(agent_module, "publish_incomplete_files_comment", None)
    if not callable(original):
        _log().warning("superseded review: publish_incomplete_files_comment is missing")
        return
    if getattr(original, "_superseded_guard", False):
        return

    def publish(pr_url, error):
        if _is_superseded_files_error(str(error)):
            _log().info(f"superseded review: no notice for the moved head ({pr_url=})")
            return None
        return original(pr_url, error)

    publish._superseded_guard = True
    agent_module.publish_incomplete_files_comment = publish
    _log().info("superseded review: a moved head no longer posts the incomplete-files notice")


def install() -> None:
    try:
        from pr_agent.tools import pr_reviewer
    except Exception:  # PR-Agent not importable here (e.g. an unrelated python process)
        return
    if getattr(pr_reviewer.PRReviewer.run, "_review_check_wrapped", False):
        return
    pr_reviewer.PRReviewer.run = wrap(pr_reviewer.PRReviewer.run)
    _log().info("review check: progress check run enabled for PR-Agent reviews")
    _install_latest_wins()
    _install_superseded_review_guard()


try:
    install()
except Exception as e:  # never stop the interpreter from starting
    try:
        _log().warning(f"review check: not installed: {type(e).__name__}: {e}")
    except Exception:
        pass
