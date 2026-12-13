"""Offline tests for sitecustomize's review check (run anywhere; needs no PR-Agent install).

A fake provider records every check-run write; fake reviews stand in for PR-Agent's.
"""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sitecustomize as sc  # noqa: E402

failures = 0


def expect(label, actual, wanted):
    global failures
    ok = actual == wanted
    failures += not ok
    print(("ok   " if ok else "FAIL ") + label + ("" if ok else f"\n       got:  {actual!r}\n       want: {wanted!r}"))


class Comment:
    def __init__(self, body):
        self.body = body

    def edit(self, body):
        self.body = body


class Pull:
    def __init__(self):
        self.comments = []

    def get_issue_comments(self):
        return list(self.comments)

    def create_issue_comment(self, body):
        comment = Comment(body)
        self.comments.append(comment)
        return comment


class Head:
    def __init__(self, sha):
        self.sha = sha


class Provider:
    def __init__(self, accept=True, files=("a.py",), pointer=None, sha="abc"):
        self.writes, self.accept, self.files = [], accept, list(files)
        self.pr = Pull()
        self.last_commit_id = Head(sha)
        if pointer is not None:
            self.pr.comments.append(Comment(pointer))

    def _upsert_check_run(self, name, body):
        self.writes.append((name, body))
        return self.accept

    def get_files(self):
        return self.files


class Reviewer:
    def __init__(self, provider, prediction_data=None):
        self.git_provider, self.prediction_data, self.prediction = provider, prediction_data, None


def run(behaviour, provider, data=None, timeout=None):
    if timeout is not None:
        sc.TIMEOUT_SECONDS = timeout

    async def original(self):
        seen_status.append(provider.writes[-1][1]["status"] if provider.writes else None)
        await behaviour(self)

    seen_status = []
    wrapped = sc.wrap(original)
    reviewer = Reviewer(provider, data)
    error = None
    try:
        asyncio.run(wrapped(reviewer))
    except BaseException as e:  # noqa: BLE001 - the test inspects what escaped
        error = e
    sc.TIMEOUT_SECONDS = 1800
    return seen_status, provider.writes, error


async def fine(self):
    return None


async def boom(self):
    raise RuntimeError("upstream 500")


async def slow(self):
    await asyncio.sleep(5)


clean = {"review": {"estimated_effort_to_review_[1-5]": "2", "key_issues_to_review": [], "security_concerns": "No"}}
issues = {"review": {"key_issues_to_review": [{"relevant_file": "site/app/layout.tsx", "issue_header": "Canonical path", "start_line": 15}],
                     "security_concerns": "No"}}
security = {"review": {"key_issues_to_review": [], "security_concerns": "SQL injection: user input reaches the query."}}

seen, writes, err = run(fine, Provider(), clean)
expect("in progress while the review runs", seen, ["in_progress"])
expect("one check name, PR Agent's 'review'", {w[0] for w in writes}, {"review"})
expect("no findings -> success", (writes[-1][1]["status"], writes[-1][1]["conclusion"]), ("completed", "success"))

_, writes, _ = run(fine, Provider(), issues)
last = writes[-1][1]
expect("findings -> neutral, counted in the title", (last["conclusion"], last["output"]["title"]), ("neutral", "1 issue(s) to review"))
expect("the summary names the file and line", "`site/app/layout.tsx:15`" in last["output"]["summary"], True)

_, writes, _ = run(fine, Provider(), security)
expect("a security concern -> failure", writes[-1][1]["conclusion"], "failure")

_, writes, err = run(boom, Provider(), None)
expect("a review that raises still closes the check as failure", writes[-1][1]["conclusion"], "failure")
expect("and the error still propagates", type(err).__name__, "RuntimeError")
expect("the reason is in the summary", "upstream 500" in writes[-1][1]["output"]["summary"], True)

_, writes, err = run(slow, Provider(), None, timeout=1)
expect("a timeout closes the check as failure", (writes[-1][1]["conclusion"], writes[-1][1]["output"]["title"]), ("failure", "Review timed out"))
expect("and is raised", type(err).__name__, "TimeoutError")

_, writes, _ = run(fine, Provider(files=()), None)
expect("no files -> skipped", writes[-1][1]["conclusion"], "skipped")

_, writes, _ = run(fine, Provider(), None)
expect("finished without readable output -> failure, not success", writes[-1][1]["conclusion"], "failure")

_, writes, err = run(fine, Provider(accept=False), clean)
expect("without the Checks permission: one attempt, no completion, review not broken", (len(writes), err), (1, None))


class NoChecks:
    pass


reviewer_ran = []


async def records(self):
    reviewer_ran.append(True)


asyncio.run(sc.wrap(records)(Reviewer(NoChecks())))
expect("a provider without check runs is left alone", reviewer_ran, [True])

pointer = "**[Persistent review](u)** updated to latest commit https://github.com/o/r/commit/abc"
notice = Provider(pointer=pointer)
run(fine, notice, clean)
expect("the persistent notice gains the verdict", "**Reviewer verdict: No issues found**" in notice.pr.comments[-1].body, True)
expect("the notice is edited, not duplicated", len(notice.pr.comments), 1)

found = Provider(pointer=pointer)
run(fine, found, issues)
expect("a findings review says how many", "**Reviewer verdict: 1 issue(s) to review**" in found.pr.comments[-1].body, True)
expect("and names the file", "`site/app/layout.tsx:15`" in found.pr.comments[-1].body, True)

fallback = Provider()
run(fine, fallback, clean)
expect("without a notice the verdict is a new comment", "**Reviewer verdict: No issues found**" in fallback.pr.comments[-1].body, True)

short_sha = Provider(pointer="**[Persistent review](u)** updated to latest commit https://github.com/o/r/commit/abcdef", sha="abc")
run(fine, short_sha, clean)
expect("a short sha does not edit another commit's notice", short_sha.pr.comments[-1].body.startswith("<!-- reviewer-agent:verdict -->"), True)

older_link = Provider(
    pointer="Previous https://github.com/o/r/commit/old\n\n**[Persistent review](u)** updated to latest commit https://github.com/o/r/commit/abcdef",
    sha="abcdef",
)
run(fine, older_link, clean)
expect(
    "the notice's own commit wins over an older link",
    len(older_link.pr.comments) == 1 and "**Reviewer verdict: No issues found**" in older_link.pr.comments[-1].body,
    True,
)


async def cancelled_verdict():
    provider = Provider()
    task = asyncio.create_task(sc.wrap(slow)(Reviewer(provider)))
    await asyncio.sleep(0)
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    return provider


cancelled = asyncio.run(cancelled_verdict())
expect("a cancelled review writes no verdict", len(cancelled.pr.comments), 0)

expect("a moved head is recognised as superseded",
       sc._is_superseded_files_error("GitHub pull-request revision changed while collecting files"), True)
expect("a truncated file list is not superseded",
       sc._is_superseded_files_error("GitHub returned 3000 pull-request files but reported 4000"), False)
expect("an unrelated failure is not superseded", sc._is_superseded_files_error("upstream 500"), False)


async def latest_wins_scenario():
    queue = sc.LatestWins()
    events = []

    async def first():
        events.append("first:start")
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            events.append("first:cancelled")
            raise
        events.append("first:end")

    async def second():
        events.append("second:start")

    one = queue.trigger("pr-1", first)
    await asyncio.sleep(0)
    two = queue.trigger("pr-1", second)
    results = await asyncio.gather(one, two, return_exceptions=True)
    await asyncio.sleep(0)
    return events, results, dict(queue._tasks)


events, results, remaining = asyncio.run(latest_wins_scenario())
expect("a new push cancels the review in progress", isinstance(results[0], asyncio.CancelledError), True)
expect("the cancelled review does not finish", "first:end" in events, False)
expect("the newest push starts its own review", events.count("second:start"), 1)
expect("a finished review is forgotten", remaining, {})


async def two_prs_scenario():
    queue = sc.LatestWins()
    done = []

    async def work(name):
        await asyncio.sleep(0)
        done.append(name)

    await asyncio.gather(
        queue.trigger("pr-a", lambda: work("a")),
        queue.trigger("pr-b", lambda: work("b")),
    )
    return sorted(done)


expect("different pull requests do not cancel each other", asyncio.run(two_prs_scenario()), ["a", "b"])

print(f"\n{'all' if not failures else failures} {'checks passed' if not failures else 'FAILED'}")
sys.exit(1 if failures else 0)
