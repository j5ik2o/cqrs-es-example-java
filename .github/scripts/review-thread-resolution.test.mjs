// Tests for Review Thread Resolution workflow triggers and refresh job filter.
// Run: node --test .github/scripts/review-thread-resolution.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const workflowPath = join(root, ".github/workflows/review-thread-resolution.yml");

const TOKEN = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|[!().])|([A-Za-z_][A-Za-z0-9_-]*))/y;

function tokenize(source) {
  const text = source
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (!match) {
      throw new Error(`Cannot parse expression near: ${text.slice(TOKEN.lastIndex, TOKEN.lastIndex + 20)}`);
    }
    if (match[1] !== undefined) tokens.push({ kind: "str", text: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: "op", text: match[2] });
    else tokens.push({ kind: "name", text: match[3] });
  }
  return tokens;
}

function isTruthy(value) {
  return value !== null && value !== undefined && value !== false && value !== 0 && value !== "";
}

function looseEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return (left ?? null) === (right ?? null);
}

function evaluate(source, context) {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = () => tokens[pos]?.text;
  const take = (expected) => {
    const token = tokens[pos++];
    if (!token || (expected !== undefined && token.text !== expected)) {
      throw new Error(`Expected ${expected}, got ${token?.text}`);
    }
    return token;
  };
  const primary = () => {
    const token = take();
    if (token.text === "(") {
      const value = disjunction();
      take(")");
      return value;
    }
    if (token.kind === "str") return token.text.slice(1, -1).replaceAll("''", "'");
    if (token.text === "true" || token.text === "false") return token.text === "true";
    if (token.text === "null") return null;
    let value = context[token.text];
    while (peek() === ".") {
      take();
      const key = take().text;
      value = value !== null && typeof value === "object" ? value[key] : undefined;
    }
    return value;
  };
  const unary = () => {
    if (peek() === "!") {
      take();
      return !isTruthy(unary());
    }
    const left = primary();
    if (peek() === "==" || peek() === "!=") {
      const op = take().text;
      const eq = looseEqual(left, primary());
      return op === "==" ? eq : !eq;
    }
    return left;
  };
  const conjunction = () => {
    let value = unary();
    while (peek() === "&&") {
      take();
      const right = unary();
      value = isTruthy(value) ? right : value;
    }
    return value;
  };
  const disjunction = () => {
    let value = conjunction();
    while (peek() === "||") {
      take();
      const right = conjunction();
      value = isTruthy(value) ? value : right;
    }
    return value;
  };
  const value = disjunction();
  if (pos !== tokens.length) throw new Error(`Unexpected token: ${peek()}`);
  return value;
}

function parseList(raw) {
  return raw
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function readDefinition(text) {
  const onMatch = text.match(/^on:\n((?:[ #].*\n|\n)*)/m);
  assert.ok(onMatch, "on: block not found");
  const triggers = {};
  let current = null;
  for (const line of onMatch[1].split("\n")) {
    const eventMatch = line.match(/^  ([a-z_]+):/);
    if (eventMatch) {
      current = eventMatch[1];
      triggers[current] = { branches: null, types: null };
      continue;
    }
    if (!current) continue;
    const typesMatch = line.match(/^    types: \[(.*)\]/);
    if (typesMatch) triggers[current].types = parseList(typesMatch[1]);
    const branchesMatch = line.match(/^    branches: \[(.*)\]/);
    if (branchesMatch) triggers[current].branches = parseList(branchesMatch[1]);
  }

  const refreshMatch = text.match(/^  refresh:\n((?:    .*\n|\n)*)/m);
  assert.ok(refreshMatch, "jobs.refresh block not found");
  const foldedIf = refreshMatch[1].match(/^    if: >-\n((?:      .*\n)+)/m);
  const inlineIf = refreshMatch[1].match(/^    if: (?!>-)(.+)$/m);
  const jobIf = foldedIf
    ? foldedIf[1]
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .join(" ")
    : inlineIf
      ? inlineIf[1].trim()
      : null;

  return { triggers, jobIf };
}

const CODERABBIT = "coderabbitai[bot]";
const sender = (login) => ({ login, type: login.endsWith("[bot]") ? "Bot" : "User" });
const pr = (action, login, extra = {}) => ({ action, sender: sender(login), ...extra });
const review = (action, login, body) => ({ action, sender: sender(login), review: { body } });
const comment = (action, login) => ({ action, sender: sender(login) });

const RETARGET = { changes: { base: { ref: { from: "release" }, sha: { from: "deadbeef" } } } };
const BODY_EDIT = { changes: { body: { from: "before" } } };

const EVENTS = [
  { name: "human push", event: "pull_request", payload: pr("synchronize", "j5ik2o"), expected: ["evaluated"] },
  { name: "bot push", event: "pull_request", payload: pr("synchronize", "dependabot[bot]"), expected: ["evaluated"] },
  { name: "PR opened", event: "pull_request", payload: pr("opened", "j5ik2o"), expected: ["evaluated"] },
  { name: "PR reopened", event: "pull_request", payload: pr("reopened", "j5ik2o"), expected: ["evaluated"] },
  { name: "PR base retarget", event: "pull_request", payload: pr("edited", "j5ik2o", RETARGET), expected: ["evaluated"] },
  { name: "PR body edit", event: "pull_request", payload: pr("edited", CODERABBIT, BODY_EDIT), expected: ["skipped", "no run"] },
  { name: "bot review with body", event: "pull_request_review", payload: review("submitted", CODERABBIT, "Actionable comments: 2"), expected: ["evaluated"] },
  { name: "bot review with null body", event: "pull_request_review", payload: review("submitted", CODERABBIT, null), expected: ["evaluated"] },
  { name: "bot review with empty body", event: "pull_request_review", payload: review("submitted", CODERABBIT, ""), expected: ["evaluated"] },
  { name: "bot review edited", event: "pull_request_review", payload: review("edited", CODERABBIT, "Actionable comments: 2"), expected: ["evaluated"] },
  { name: "review dismissed", event: "pull_request_review", payload: review("dismissed", CODERABBIT, null), expected: ["evaluated"] },
  { name: "review comment", event: "pull_request_review_comment", payload: comment("created", CODERABBIT), expected: ["no run"] },
  { name: "issue comment created", event: "issue_comment", payload: comment("created", "j5ik2o"), expected: ["no run"] },
  { name: "issue comment edited", event: "issue_comment", payload: comment("edited", CODERABBIT), expected: ["no run"] },
  { name: "scheduled run", event: "schedule", payload: {}, expected: ["evaluated"] },
  { name: "manual dispatch", event: "workflow_dispatch", payload: {}, expected: ["evaluated"] },
];

function outcome(def, { event, payload }) {
  if (!(event in def.triggers)) return "no run";
  const { types } = def.triggers[event];
  if (typeof payload.action === "string" && types && !types.includes(payload.action)) return "no run";
  if (def.jobIf === null) return "evaluated";
  const context = { github: { event_name: event, event: payload }, inputs: {} };
  return isTruthy(evaluate(def.jobIf, context)) ? "evaluated" : "skipped";
}

function violations(def) {
  return EVENTS.filter((e) => !e.expected.includes(outcome(def, e))).map(
    (e) => `${e.name}: ${outcome(def, e)} (expected ${e.expected.join(" or ")})`,
  );
}

const BEFORE_WORKFLOW = `name: Review Thread Resolution

on:
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  schedule:
    - cron: "17 18 * * *"
  workflow_dispatch:

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v2
`;

const SKIP_BOT_NO_BODY_IF =
  "${{ github.event_name != 'pull_request_review' || github.event.action != 'submitted' || github.event.sender.type != 'Bot' || (github.event.review.body != null && github.event.review.body != '') }}";

test("workflow subscribes only to PR events, schedule, and workflow_dispatch with expected filter", () => {
  const def = readDefinition(readFileSync(workflowPath, "utf8"));
  assert.equal("issue_comment" in def.triggers, false);
  assert.equal("pull_request_review_comment" in def.triggers, false);
  assert.deepEqual(def.triggers.pull_request?.branches, ["main"]);
  assert.deepEqual(def.triggers.pull_request?.types, ["opened", "synchronize", "reopened", "edited"]);
  assert.deepEqual(def.triggers.pull_request_review?.types, ["submitted", "edited", "dismissed"]);
  assert.ok("schedule" in def.triggers);
  assert.ok("workflow_dispatch" in def.triggers);
  assert.deepEqual(violations(def), []);
});

test("negative control: pre-fix workflow runs on comment events and misses PR events", () => {
  assert.deepEqual(violations(readDefinition(BEFORE_WORKFLOW)), [
    "human push: no run (expected evaluated)",
    "bot push: no run (expected evaluated)",
    "PR opened: no run (expected evaluated)",
    "PR reopened: no run (expected evaluated)",
    "PR base retarget: no run (expected evaluated)",
    "review comment: evaluated (expected no run)",
    "issue comment created: evaluated (expected no run)",
    "issue comment edited: evaluated (expected no run)",
  ]);
});

test("negative control: omitting edited from pull_request misses base retarget", () => {
  const def = readDefinition(readFileSync(workflowPath, "utf8"));
  def.triggers.pull_request = { branches: ["main"], types: ["opened", "synchronize", "reopened"] };
  def.jobIf = null;
  assert.deepEqual(violations(def), ["PR base retarget: no run (expected evaluated)"]);
});

test("negative control: skipping bot reviews without body misses new threads and passes body edits", () => {
  const def = readDefinition(readFileSync(workflowPath, "utf8"));
  def.jobIf = SKIP_BOT_NO_BODY_IF;
  assert.deepEqual(violations(def), [
    "PR body edit: evaluated (expected skipped or no run)",
    "bot review with null body: skipped (expected evaluated)",
    "bot review with empty body: skipped (expected evaluated)",
  ]);
});
