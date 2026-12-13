// The last step before text leaves the agent. Injected content can steer the model, so its
// output is treated like untrusted input to a GitHub comment.

import type { Finding } from "./findings.js";

const SECRET_RULES: { name: string; pattern: RegExp }[] = [
  { name: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "github_pat", pattern: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "aws_key", pattern: /AKIA[0-9A-Z]{16}/ },
  // The left boundary keeps `risk-management-service-impl.ts` from reading as a key.
  { name: "sk_key", pattern: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/ },
];

const CODE_SPANS = /(```[\s\S]*?```|`[^`\n]*`)/;
const GITHUB_URL = /^https:\/\/github\.com\//;

function sanitizeProse(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (link, label: string, url: string) => (GITHUB_URL.test(url) ? link : label))
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/(?<!\]\()https?:\/\/\S+/g, (url) => (GITHUB_URL.test(url) ? url : "[link removed]"))
    .replace(/(^|[^\w`])@(?=[\w-])/g, "$1@​");
}

/** Code spans stay as they are: GitHub renders them inert, and `Promise<string>` must survive. */
export function sanitizeText(text: string): string {
  return text
    .split(CODE_SPANS)
    .map((part, i) => (i % 2 === 1 ? part : sanitizeProse(part)))
    .join("");
}

export function secretRule(text: string): string | null {
  return SECRET_RULES.find((rule) => rule.pattern.test(text))?.name ?? null;
}

export function sanitizeFinding(finding: Finding): Finding | null {
  const rule = secretRule(JSON.stringify(finding));
  if (rule) {
    process.stderr.write(`finding dropped by the secret scan: ${rule}\n`);
    return null;
  }
  return {
    ...finding,
    title: sanitizeText(finding.title),
    explanation: sanitizeText(finding.explanation),
    failure_scenario: sanitizeText(finding.failure_scenario),
  };
}
