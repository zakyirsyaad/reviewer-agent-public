// What survives from model output to a published finding: anchors, quoted evidence, ranking,
// and the text sanitising that keeps injected content out of a comment.

import type { Finding } from "../src/agent/findings.js";
import { parseFindings, rankFindings, validateFindings } from "../src/agent/findings.js";
import { sanitizeFinding, sanitizeText } from "../src/agent/sanitize.js";
import { parseUnifiedDiff } from "../src/diff.js";
import { suite } from "./harness.js";

const t = suite("findings", 4);

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " const limit = 10;",
  "-const before = load(limit);",
  "+const after = load(limit + 1);",
].join("\n");
const FILES: Record<string, string> = {
  "src/a.ts": "const limit = 10;\nconst after = load(limit + 1);\n",
  "src/b.ts": "export function load(n: number) {\n  return rows.slice(0, n);\n}\n",
};
const ctx = { files: parseUnifiedDiff(DIFF), diffText: DIFF, readFile: (path: string): string | null => FILES[path] ?? null };

const good = {
  anchor: { path: "src/a.ts", side: "RIGHT", line: 2 },
  affected: [{ path: "src/b.ts", line: 2 }],
  severity: "major",
  category: "cross-file",
  title: "Off by one",
  explanation: "load gets one row too many",
  failure_scenario: "With 10 rows allowed, 11 are returned",
  evidence: [{ path: "src/b.ts", start_line: 2, quote: "return rows.slice(0, n);" }],
  verdict: "CONFIRMED",
};
const check = (raw: unknown[]): ReturnType<typeof validateFindings> => validateFindings(raw, ctx);

t.section("parsing");
{
  const body = JSON.stringify({ status: "complete", findings: [good] });
  t.expect("plain JSON parses", parseFindings(body)?.findings.length, 1);
  t.expect("JSON inside a code fence parses", parseFindings("```json\n" + body + "\n```")?.status, "complete");
  t.expect("text around the JSON is ignored", parseFindings(`Here it is: ${body} done`)?.findings.length, 1);
  t.expect("garbage is null", parseFindings("not json"), null);
  t.expect("JSON without findings is null", parseFindings('{"status":"complete"}'), null);
}

t.section("validation");
{
  t.expect("a valid finding is kept", check([good]).kept.length, 1);
  t.expect("the finder cannot confirm itself", check([good]).kept[0]?.verdict, "PLAUSIBLE");
  const left = { ...good, anchor: { path: "src/a.ts", side: "LEFT", line: 2 } };
  t.expect("LEFT anchor on a removed line is kept", check([left]).kept.length, 1);
  const offDiff = { ...good, anchor: { path: "src/a.ts", side: "RIGHT", line: 99 } };
  t.expect("no valid anchor goes to the body", check([offDiff]).unplaced.length, 1);
  const otherFile = { ...good, anchor: { path: "src/b.ts", side: "RIGHT", line: 2 } };
  t.expect("an unchanged file has no anchors", check([otherFile]).unplaced.length, 1);
  const fakeQuote = { ...good, evidence: [{ path: "src/b.ts", start_line: 1, quote: "return nothing();" }] };
  t.expect("a quote not in the file or diff is dropped", check([fakeQuote]).dropped[0]?.reason, "quote_not_found");
  const spacedQuote = { ...good, evidence: [{ path: "src/b.ts", start_line: 1, quote: "export function load(n: number) {\n return    rows.slice(0, n);" }] };
  t.expect("a quote matches across whitespace", check([spacedQuote]).kept.length, 1);
  const diffQuote = { ...good, evidence: [{ path: "src/gone.ts", start_line: 1, quote: "const before = load(limit);" }] };
  t.expect("a quote may come from the diff", check([diffQuote]).kept.length, 1);
  const multiline = { ...good, evidence: [{ path: "src/a.ts", start_line: 1, quote: "const before = load(limit);\nconst after = load(limit + 1);" }] };
  t.expect("a quote may span diff lines", check([multiline]).kept.length, 1);
  t.expect("empty failure scenario is dropped", check([{ ...good, failure_scenario: "  " }]).dropped[0]?.reason, "no_failure_scenario");
  t.expect("no evidence is dropped", check([{ ...good, evidence: [] }]).dropped[0]?.reason, "no_evidence");
  const { affected: _affected, ...withoutAffected } = good;
  t.expect("a finding with no other location is kept", check([withoutAffected]).kept[0]?.affected, []);
  t.expect("a bad affected list is still malformed", check([{ ...good, affected: "src/b.ts" }]).dropped[0]?.reason, "malformed");
  t.expect("a malformed finding is dropped", check([{ title: "x" }]).dropped[0]?.reason, "malformed");
  t.expect("a non-object is dropped", check(["x"]).dropped[0]?.reason, "malformed");
}

t.section("ranking");
{
  const base = check([good]).kept[0] as Finding;
  const mixed: Finding[] = [
    { ...base, severity: "minor", verdict: "CONFIRMED" },
    { ...base, severity: "critical", verdict: "PLAUSIBLE" },
    { ...base, severity: "major", verdict: "PLAUSIBLE" },
    { ...base, severity: "major", verdict: "CONFIRMED" },
  ];
  const ranked = rankFindings(mixed);
  t.expect("severity ranks before verdict", ranked.map((f) => f.severity), ["critical", "major", "major", "minor"]);
  t.expect("verdict breaks a tie", ranked[1]?.verdict, "CONFIRMED");
  t.expect("the input is not changed", mixed[0]?.severity, "minor");
}

t.section("sanitising");
{
  t.expect("images are stripped", sanitizeText("a ![x](http://e.com/i.png) b"), "a  b");
  t.expect("HTML comments are stripped", sanitizeText("a<!-- pr-agent-x -->b"), "ab");
  t.expect("raw HTML is stripped", sanitizeText("a<img src=x onerror=y>b"), "ab");
  t.expect("outside links lose their URL", sanitizeText("[x](http://e.com)"), "x");
  t.expect("github links stay", sanitizeText("[x](https://github.com/a/b)"), "[x](https://github.com/a/b)");
  t.expect("a lookalike host is an outside link", sanitizeText("[x](https://github.com.evil.test/a)"), "x");
  t.expect("bare outside URLs are removed", sanitizeText("see http://e.com/a now").includes("e.com"), false);
  t.expect("mentions are defused", sanitizeText("hi @someone").includes("@someone"), false);
  t.expect("code spans are left alone", sanitizeText("use `Promise<string>` here"), "use `Promise<string>` here");

  const base = check([good]).kept[0] as Finding;
  const withToken = { ...base, explanation: `leaks ghs_${"a".repeat(36)}` };
  t.expect("a token in a finding drops it", sanitizeFinding(withToken), null);
  const onPath = (path: string): Finding => ({ ...base, anchor: { ...base.anchor, path } });
  t.expect("a path that holds sk- is not a key", sanitizeFinding(onPath("src/risk-management-service-impl.ts"))?.anchor.path, "src/risk-management-service-impl.ts");
  t.expect("nor is a word ending in sk", sanitizeFinding(onPath("ui/desk-booking-calendar-view.tsx"))?.title, base.title);
  t.expect("a real key after a separator still drops it", sanitizeFinding({ ...base, explanation: `key=sk-${"a".repeat(30)}` }), null);
  const inQuote = { ...base, evidence: [{ path: "a", start_line: 1, quote: "-----BEGIN RSA PRIVATE KEY-----" }] };
  t.expect("a key in a quote drops it", sanitizeFinding(inQuote), null);
  const dirty = { ...base, title: "x<!-- y -->" };
  t.expect("clean findings have their text sanitised", sanitizeFinding(dirty)?.title, "x");
}

t.finish();
