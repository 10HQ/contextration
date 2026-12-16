import assert from "node:assert/strict";
import test from "node:test";
import { renderReceipt } from "../../lib/receipt/markdown.mjs";

test("the Markdown separates reported counters, nearby tools and an unverified experiment", () => {
  const output = renderReceipt({
    status: "observed", snapshots: 2, inputTokens: 3100, cachedInputTokens: 700, outputTokens: null,
    peak: { from: 1, to: 2, inputDelta: 1800, tools: ["shell"] },
  });
  assert.match(output, /\| Input \(includes cached\) \| 3,100 \|/);
  assert.match(output, /\| Cached input \| 700 \|/);
  assert.match(output, /\| Output \| unknown \|/);
  assert.match(output, /\+1,800 input tokens.*#1.*#2/);
  assert.match(output, /Nearby tool categories: shell/);
  assert.match(output, /not attribution/i);
  assert.match(output, /Next experiment \(not validated\)/);
  assert.match(output, /Usage snapshots: 2/);
  assert.doesNotMatch(output, /[$%]/);
});

test("unknown or discontinuous usage cannot be mistaken for a normal reading", () => {
  const unknown = { snapshots: 0, inputTokens: null, cachedInputTokens: null, outputTokens: null, peak: null };
  assert.match(renderReceipt({ ...unknown, status: "no-usage" }), /No supported cumulative usage/i);
  assert.match(renderReceipt({ ...unknown, status: "counter-reset" }), /counter decreased/i);
  assert.match(renderReceipt({ ...unknown, status: "observed", snapshots: 1, inputTokens: 0 }), /No positive increase.*comparable/i);
});
