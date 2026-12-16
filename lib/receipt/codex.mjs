import { createHash } from "node:crypto";

const EMPTY_TOTALS = { inputTokens: null, cachedInputTokens: null, outputTokens: null };
const COUNTERS = Object.keys(EMPTY_TOTALS);
const TOOL_ORDER = ["shell", "edit", "search", "other"];
const NAMED_TOOLS = new Map([
  ["exec_command", "shell"], ["write_stdin", "shell"], ["shell", "shell"], ["shell_command", "shell"],
  ["apply_patch", "edit"], ["web_search", "search"], ["tool_search", "search"], ["grep_files", "search"],
]);

function toolCategory(item) {
  switch (item?.type) {
    case "local_shell_call": return "shell";
    case "web_search_call":
    case "tool_search_call": return "search";
    case "image_generation_call": return "other";
    case "function_call":
    case "custom_tool_call":
      if (item.namespace != null && item.namespace !== "functions") return "other";
      return NAMED_TOOLS.get(item.name) ?? "other";
    default: return null; // Messages, tool outputs and unknown item types are not calls.
  }
}

function counterError() {
  return Object.assign(new Error("Invalid Codex token counters."), { code: "RECEIPT_COUNTER" });
}

function multipleError() {
  return Object.assign(new Error("Expected a single Codex session."), { code: "RECEIPT_MULTIPLE" });
}

function readCounter(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw counterError();
  return value;
}

function counterStream(source) {
  return {
    source, snapshots: 0, latest: EMPTY_TOTALS, known: { ...EMPTY_TOTALS },
    reset: false, peak: null, tools: new Set(),
  };
}

function observe(stream, total) {
  if (total != null && (typeof total !== "object" || Array.isArray(total))) throw counterError();
  const inputTokens = readCounter(total?.input_tokens);
  const cachedInputTokens = readCounter(total?.cached_input_tokens);
  const outputTokens = readCounter(total?.output_tokens);
  if (inputTokens === null && cachedInputTokens === null && outputTokens === null) return;
  if (inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > inputTokens) throw counterError();

  // A gap breaks peak adjacency, but it cannot hide a later counter reset.
  const current = { inputTokens, cachedInputTokens, outputTokens };
  // Earlier cached tokens bound the input count without providing an input snapshot.
  if (inputTokens !== null && stream.known.cachedInputTokens !== null && inputTokens < stream.known.cachedInputTokens) {
    stream.reset = true;
  }
  for (const field of COUNTERS) {
    if (current[field] === null) continue;
    if (stream.known[field] !== null && current[field] < stream.known[field]) stream.reset = true;
    stream.known[field] = current[field];
  }
  if (!stream.reset && stream.latest.inputTokens !== null && inputTokens !== null) {
    const inputDelta = inputTokens - stream.latest.inputTokens;
    if (inputDelta > (stream.peak?.inputDelta ?? 0)) {
      stream.peak = {
        from: stream.snapshots, to: stream.snapshots + 1, inputDelta,
        tools: TOOL_ORDER.filter((category) => stream.tools.has(category)),
      };
    }
  }
  stream.latest = current;
  stream.snapshots++;
  stream.tools.clear();
}

export function createCodexReceipt() {
  const legacy = counterStream("event_msg");
  const modern = counterStream("token_usage_record");
  let sawHeader = false;
  let threadDigest = null;

  function checkThread(id) {
    if (id == null) return;
    if (typeof id !== "string") throw multipleError();
    // Keep only a fixed-size fingerprint; UTF-16 preserves even unpaired JSON surrogates.
    const digest = createHash("sha256").update(id, "utf16le").digest("hex");
    if (threadDigest !== null && digest !== threadDigest) throw multipleError();
    threadDigest = digest;
  }

  function add(record) {
    if (record?.type === "session_meta") {
      if (sawHeader) throw multipleError();
      checkThread(record.payload?.id); // The header id is a thread id, not the root session_id.
      sawHeader = true;
    } else if (record?.type === "response_item") {
      const category = toolCategory(record.payload);
      if (category !== null) {
        legacy.tools.add(category);
        modern.tools.add(category);
      }
    } else if (record?.type === "token_usage_record") {
      checkThread(record.payload?.thread_id);
      observe(modern, record.payload?.thread_token_usage);
    } else if (record?.type === "event_msg" && record.payload?.type === "token_count") {
      observe(legacy, record.payload.info?.total_token_usage);
    }
  }

  function finish() {
    const { source, snapshots, latest, peak, reset } = modern.snapshots ? modern : legacy;
    if (reset) return { status: "counter-reset", source, snapshots, ...EMPTY_TOTALS, peak: null };
    return {
      status: snapshots ? "observed" : "no-usage", source: snapshots ? source : null,
      snapshots, ...latest, peak: peak === null ? null : { ...peak, tools: [...peak.tools] },
    };
  }

  return { add, finish };
}
