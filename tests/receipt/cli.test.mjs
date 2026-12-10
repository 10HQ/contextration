import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../../cli/receipt.mjs", import.meta.url));
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("help gives a no-install command and never searches for sessions", () => {
  const result = run("--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /node cli\/receipt\.mjs <session\.jsonl>/);
  assert.match(result.stdout, /does not search/i);
  assert.equal(result.stderr, "");
});

test("invalid arguments show usage without echoing an argument or opening a file", () => {
  for (const args of [[], ["--PRIVATE_MARKER"], ["first", "PRIVATE_MARKER"], ["https://PRIVATE_MARKER/rollout"], ["\\\\PRIVATE_MARKER\\share\\rollout"], ["-"]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stderr, /PRIVATE_MARKER/);
  }
});

const example = fileURLToPath(new URL("../../examples/codex-session.synthetic.jsonl", import.meta.url));

test("the shareable example matches actual CLI output and is labeled synthetic", () => {
  const result = run(example);
  assert.equal(result.status, 0);
  const doc = readFileSync(new URL("../../docs/examples/codex-receipt.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.match(doc, /^> \*\*Synthetic example/);
  assert.equal(doc.slice(doc.indexOf("### Codex task receipt")), result.stdout.replaceAll("\r\n", "\n"));
  assert.doesNotMatch(result.stdout, /demo-shell|demo-turn|demo-r1|00000000-0000|exec_command/);
});

test("one chosen rollout becomes a machine-readable receipt without local dependencies", () => {
  const result = run(example, "--json");
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\{/);
  assert.deepEqual(JSON.parse(result.stdout), {
    status: "observed", source: "token_usage_record", snapshots: 3,
    inputTokens: 4200, cachedInputTokens: 2000, outputTokens: 210,
    peak: { from: 1, to: 2, inputDelta: 2400, tools: ["shell"] },
  });
});

test("a missing file yields a useful error without leaking its path", () => {
  const result = run(fileURLToPath(new URL("../../PRIVATE_MARKER-missing.jsonl", import.meta.url)));
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /local JSONL file/i);
  assert.doesNotMatch(result.stderr, /PRIVATE_MARKER|node:|\\Users|\/Users/i);
});

test("invalid counters and mixed sessions identify a physical line, but never its data", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "receipt-error-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "PRIVATE_MARKER.jsonl");
  const header = { type: "session_meta", payload: { id: "PRIVATE_MARKER" } };
  const invalid = { type: "token_usage_record", payload: { thread_token_usage: { input_tokens: "PRIVATE_MARKER" } } };
  for (const [record, expected] of [[invalid, "Invalid cumulative token counters"], [header, "Expected one session, not multiple headers or threads"]]) {
    await writeFile(path, `${JSON.stringify(header)}\n\n${JSON.stringify(record)}\n`);
    const result = run(path, "--json");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), `ContextRation: ${expected} (line 3).`);
  }
});
