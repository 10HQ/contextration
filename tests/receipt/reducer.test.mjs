import assert from "node:assert/strict";
import test from "node:test";
import { createCodexReceipt } from "../../lib/receipt/codex.mjs";

function tokenCount(total, extraInfo = {}) {
  return {
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total, ...extraInfo } },
  };
}

function threadUsage(total, extraPayload = {}) {
  return { type: "token_usage_record", payload: { thread_token_usage: total, ...extraPayload } };
}

function item(type, fields = {}) {
  return { type: "response_item", payload: { type, ...fields } };
}

function summarize(...records) {
  const receipt = createCodexReceipt();
  for (const record of records) receipt.add(record);
  return receipt.finish();
}

test("only cumulative counters in event_msg token_count reports count as observations", () => {
  const total = { input_tokens: 700 };
  const expected = {
    status: "no-usage", source: null, snapshots: 0,
    inputTokens: null, cachedInputTokens: null, outputTokens: null, peak: null,
  };
  assert.deepEqual(summarize(), expected);
  assert.deepEqual(summarize(
    null,
    { type: "response_item", payload: tokenCount(total).payload },
    { type: "event_msg", payload: { type: "token_count", info: null, rate_limits: total } },
    { type: "event_msg", payload: { type: "other", info: { total_token_usage: total } } },
    tokenCount(undefined, { last_token_usage: total }),
    tokenCount({ input_tokens: null, cached_input_tokens: null, total_tokens: 700 }),
  ), expected);
});

test("reports count individually, but totals come verbatim from the last reporting snapshot", () => {
  const report = tokenCount({ input_tokens: 83, cached_input_tokens: 12, output_tokens: 8 }, {
    last_token_usage: { input_tokens: 999, cached_input_tokens: -1 },
  });
  const expected = {
    status: "observed", source: "event_msg", snapshots: 1,
    inputTokens: 83, cachedInputTokens: 12, outputTokens: 8, peak: null,
  };
  assert.deepEqual(summarize(report), expected);
  assert.deepEqual(summarize(report, report), { ...expected, snapshots: 2 });
  assert.deepEqual(summarize(report, report, tokenCount({ output_tokens: 9 }), tokenCount({})), {
    ...expected, snapshots: 3, inputTokens: null, cachedInputTokens: null, outputTokens: 9,
  });

  for (const [wire, field] of [
    ["input_tokens", "inputTokens"], ["cached_input_tokens", "cachedInputTokens"],
    ["output_tokens", "outputTokens"],
  ]) {
    assert.deepEqual(summarize(tokenCount({ [wire]: 0 })), {
      status: "observed", source: "event_msg", snapshots: 1,
      inputTokens: null, cachedInputTokens: null, outputTokens: null, [field]: 0, peak: null,
    });
  }
});

const counterError = { code: "RECEIPT_COUNTER", message: "Invalid Codex token counters." };

test("non-null counters must be safe nonnegative integers; failures do not expose their values", () => {
  for (const field of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
    for (const value of [-1, 0.5, 2 ** 53, Infinity, NaN, true, "PRIVATE_COUNTER", {}, []]) {
      const receipt = createCodexReceipt();
      assert.throws(() => receipt.add(tokenCount({ [field]: value })), counterError);
    }
  }
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(summarize(tokenCount({ input_tokens: max, cached_input_tokens: max, output_tokens: 0 })), {
    status: "observed", source: "event_msg", snapshots: 1,
    inputTokens: max, cachedInputTokens: max, outputTokens: 0, peak: null,
  });
});

test("cached input belongs to input: reject an impossible subset before recording the snapshot", () => {
  const receipt = createCodexReceipt();
  receipt.add(tokenCount({ input_tokens: 10, cached_input_tokens: 5 }));
  const before = receipt.finish();
  assert.throws(() => receipt.add(tokenCount({ input_tokens: 10, cached_input_tokens: 11 })), counterError);
  assert.deepEqual(receipt.finish(), before);
});

test("peak uses adjacent reported inputs only, choosing the first largest positive increment", () => {
  const input = (n) => tokenCount({ input_tokens: n });
  const result = summarize(
    input(4000), input(4000), input(4005), tokenCount({ output_tokens: 0 }),
    input(8000), input(8009), tokenCount({}), input(8018), input(8019),
  );
  assert.equal(result.snapshots, 8);
  assert.deepEqual(result.peak, { from: 5, to: 6, inputDelta: 9, tools: [] });
  assert.deepEqual(summarize(input(0), input(1)).peak, { from: 1, to: 2, inputDelta: 1, tools: [] });
});

test("prefer thread_token_usage without merging legacy snapshots or counting per-response or turn usage", () => {
  const decoys = { usage: { input_tokens: -1 }, turn_token_usage: { input_tokens: 99999 } };
  const empty = threadUsage({ total_tokens: 99999 }, decoys);
  const old1 = tokenCount({ input_tokens: 1000 });
  const old2 = tokenCount({ input_tokens: 2000 });
  const first = threadUsage({ input_tokens: 25, cached_input_tokens: 3, output_tokens: 1 }, decoys);
  const last = threadUsage({ input_tokens: 35, cached_input_tokens: 5, output_tokens: 8 }, decoys);

  assert.deepEqual(summarize(empty), summarize());
  assert.deepEqual(summarize(old1, empty, old2), summarize(old1, old2));
  const expected = {
    status: "observed", source: "token_usage_record", snapshots: 3,
    inputTokens: 35, cachedInputTokens: 5, outputTokens: 8,
    peak: { from: 2, to: 3, inputDelta: 10, tools: [] },
  };
  assert.deepEqual(summarize(first, first, last), expected);
  assert.deepEqual(summarize(old1, first, first, old2, empty, last, old2), expected);
  assert.equal(summarize(old1, threadUsage({ output_tokens: 0 })).source, "token_usage_record");
  assert.throws(() => summarize(old1, threadUsage({ input_tokens: -1 })), counterError);
});

test("a decline in any last-known counter permanently invalidates only its own source", () => {
  for (const [report, source] of [[tokenCount, "event_msg"], [threadUsage, "token_usage_record"]]) {
    for (const [gap, lower] of [
      [{ output_tokens: 6 }, { input_tokens: 19 }],
      [{ input_tokens: 25 }, { cached_input_tokens: 7 }],
      [{ cached_input_tokens: 8 }, { output_tokens: 5 }],
    ]) {
      const records = [
        report({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 }),
        report({ input_tokens: 20, cached_input_tokens: 8, output_tokens: 6 }),
        report(gap), report(lower), report({ input_tokens: 90 }),
      ];
      if (source === "token_usage_record") records.push(tokenCount({ input_tokens: 700 }));
      assert.deepEqual(summarize(...records), {
        status: "counter-reset", source, snapshots: 5,
        inputTokens: null, cachedInputTokens: null, outputTokens: null, peak: null,
      });
    }
  }
  const modern = threadUsage({ input_tokens: 1 });
  assert.deepEqual(summarize(tokenCount({ input_tokens: 9 }), modern, tokenCount({ input_tokens: 1 })),
    summarize(modern));
});

test("a missing input still has a lower bound from an earlier cached-input count", () => {
  for (const row of [tokenCount, threadUsage]) {
    const prior = row({ cached_input_tokens: 100 });
    const reset = summarize(prior, row({ output_tokens: 2 }), row({ input_tokens: 50 }));
    assert.equal(reset.status, "counter-reset");
    assert.deepEqual([reset.inputTokens, reset.cachedInputTokens, reset.outputTokens, reset.peak], [null, null, null, null]);
    const equal = summarize(prior, row({ input_tokens: 100 }));
    assert.equal(equal.status, "observed");
    assert.equal(equal.cachedInputTokens, null);
    assert.equal(equal.peak, null);
  }
  assert.equal(summarize(tokenCount({ cached_input_tokens: 100 }), threadUsage({ input_tokens: 50 })).status, "observed");
});

test("present but malformed cumulative objects are not missing data or a reason to switch sources", () => {
  for (const value of [[], [1], false, 0, "PRIVATE_COUNTER_CONTAINER"]) {
    for (const row of [tokenCount, threadUsage]) {
      assert.throws(() => summarize(tokenCount({ input_tokens: 50 }), row(value)), counterError);
    }
  }
  assert.equal(summarize(tokenCount({ input_tokens: 50 }), threadUsage(null), threadUsage({})).source, "event_msg");
});

test("each source counts tool categories only between its own snapshot boundaries", () => {
  const shell = item("local_shell_call");
  const old = (n) => tokenCount({ input_tokens: n });
  const current = (n) => threadUsage({ input_tokens: n });
  const receipt = createCodexReceipt();
  for (const record of [shell, old(10), old(11), shell, shell, threadUsage({}), old(14)]) receipt.add(record);
  assert.deepEqual(receipt.finish().peak, { from: 2, to: 3, inputDelta: 3, tools: ["shell"] });

  for (const record of [shell, current(0), old(100), current(1), shell]) receipt.add(record);
  assert.deepEqual(receipt.finish().peak, { from: 1, to: 2, inputDelta: 1, tools: [] });
  for (const record of [old(101), current(5)]) receipt.add(record);
  assert.deepEqual(receipt.finish().peak, { from: 2, to: 3, inputDelta: 4, tools: ["shell"] });
});

test("only explicit calls contribute; expose fixed categories, not names, arguments, paths, text or IDs", () => {
  const privateFields = {
    arguments: '{"cmd":"apply_patch PRIVATE_PATH"}', input: "web_search PRIVATE_TEXT",
    call_id: "PRIVATE_CALL_ID", id: "PRIVATE_ITEM_ID", content: [{ text: "PRIVATE_MESSAGE" }],
  };
  const call = (type, name, extra) => item(type, { ...privateFields, name, ...extra });
  const cases = [
    [call("image_generation_call"), ["other"]],
    [call("web_search_call"), ["search"]], [call("tool_search_call"), ["search"]],
    [call("custom_tool_call", "apply_patch"), ["edit"]], [call("function_call", "apply_patch"), ["edit"]],
    ...["exec_command", "write_stdin", "shell", "shell_command"].map((name) => [call("function_call", name), ["shell"]]),
    ...["web_search", "tool_search", "grep_files"].map((name) => [call("function_call", name), ["search"]]),
    [call("function_call", "PRIVATE_exec_command"), ["other"]], [call("custom_tool_call", "__proto__"), ["other"]],
    [call("function_call", "apply_patch", { namespace: "PRIVATE_MCP" }), ["other"]],
    [call("message", "shell"), []], [call("reasoning", "web_search"), []],
    [call("function_call_output", "exec_command"), []], [call("custom_tool_call_output", "apply_patch"), []],
    [call("tool_search_output"), []], [call("PRIVATE_nonstandard_call", "apply_patch"), []],
    [{ type: "event_msg", payload: call("function_call", "shell").payload }, []],
  ];
  const first = threadUsage({ input_tokens: 10 }, { thread_id: "PRIVATE_THREAD", response_id: "PRIVATE_RESPONSE" });
  const last = threadUsage({ input_tokens: 20 });
  for (const [record, tools] of cases) {
    assert.deepEqual(summarize(first, record, last).peak.tools, tools);
  }
  assert.deepEqual(summarize(first, ...cases.map(([record]) => record), last), {
    status: "observed", source: "token_usage_record", snapshots: 2,
    inputTokens: 20, cachedInputTokens: null, outputTokens: null,
    peak: { from: 1, to: 2, inputDelta: 10, tools: ["shell", "edit", "search", "other"] },
  });
});

const multipleError = { code: "RECEIPT_MULTIPLE", message: "Expected a single Codex session." };

test("a second session_meta is rejected even for the same ID or an empty header", () => {
  const header = { type: "session_meta", payload: { id: "PRIVATE_SESSION" } };
  assert.deepEqual(summarize(header), summarize());
  for (const second of [header, { type: "session_meta" }, { type: "session_meta", payload: { id: "PRIVATE_OTHER" } }]) {
    assert.throws(() => summarize(header, tokenCount({ input_tokens: 3 }), second), multipleError);
  }
});

test("distinct explicit modern thread IDs are refused, even on reports without usable counters", () => {
  const first = "PRIVATE_THREAD_ONE";
  const second = "PRIVATE_THREAD_TWO";
  const row = (thread_id, total) => threadUsage(total, { thread_id });
  assert.equal(summarize(row(first, { input_tokens: 0 }), row(null, {}), row(first, { input_tokens: 1 })).snapshots, 2);
  assert.throws(() => summarize(row(first), threadUsage({ output_tokens: 0 }), row(second)), multipleError);
  assert.throws(() => summarize(row(first, { input_tokens: 9 }), row(second, { input_tokens: 10 })), multipleError);
  assert.throws(() => summarize(row("\ud800"), row("\ud801")), multipleError);
});

test("an explicit session header and usage records must describe the same thread", () => {
  const header = { type: "session_meta", payload: { id: "PRIVATE_A", session_id: "ROOT" } };
  const same = threadUsage({ input_tokens: 12 }, { thread_id: "PRIVATE_A" });
  const other = threadUsage({ input_tokens: 17 }, { thread_id: "PRIVATE_B" });
  assert.equal(summarize(header, same).inputTokens, 12);
  assert.throws(() => summarize(header, other), multipleError);
  assert.throws(() => summarize(other, header), multipleError);
});

test("editing a returned result cannot inject private fields into later receipts", () => {
  const receipt = createCodexReceipt();
  receipt.add(threadUsage({ input_tokens: 10 }));
  receipt.add(item("local_shell_call"));
  receipt.add(threadUsage({ input_tokens: 11 }));
  const published = receipt.finish();
  published.peak.tools.push("PRIVATE_NAME");
  published.peak.call_id = "PRIVATE_CALL_ID";
  assert.deepEqual(receipt.finish().peak, { from: 1, to: 2, inputDelta: 1, tools: ["shell"] });
});
