#!/usr/bin/env node
import { createCodexReceipt } from "../lib/receipt/codex.mjs";
import { readCodexJsonl } from "../lib/receipt/read-jsonl.mjs";
import { renderReceipt } from "../lib/receipt/markdown.mjs";

const help = `ContextRation — Codex task receipt

Usage: node cli/receipt.mjs <session.jsonl> [--json]
       node cli/receipt.mjs examples/codex-session.synthetic.jsonl

Read one explicitly chosen local Codex rollout and print Markdown (or JSON).
This command does not search your sessions, call an API, or estimate a bill.`;

function parseArgs(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { help: true };
  let file;
  let json = false;
  let positional = false;
  for (const arg of args) {
    if (!positional && arg === "--") {
      positional = true;
      continue;
    }
    if (!positional && arg === "--json" && !json) {
      json = true;
      continue;
    }
    const remote = /^(?:[a-z][a-z\d+.-]*:\/\/|[\\/]{2})/i.test(arg);
    if (!arg || arg === "-" || (!positional && arg.startsWith("-")) || file || remote) return null;
    file = arg;
  }
  return file ? { file, json } : null;
}

const failures = new Map([
  ["RECEIPT_FILE", "Cannot read this local JSONL file"],
  ["RECEIPT_FILE_LIMIT", "File exceeds the 64 MiB limit"],
  ["RECEIPT_LINE_LIMIT", "Line exceeds the 4 MiB limit"],
  ["RECEIPT_JSON", "Expected a UTF-8 JSON object"],
  ["RECEIPT_COUNTER", "Invalid cumulative token counters"],
  ["RECEIPT_MULTIPLE", "Expected one session, not multiple headers or threads"],
]);

const options = parseArgs(process.argv.slice(2));
if (!options) {
  console.error(help);
  process.exitCode = 2;
} else if (options.help) {
  console.log(help);
} else {
  try {
    const receipt = createCodexReceipt();
    await readCodexJsonl(options.file, (record, line) => {
      try {
        receipt.add(record);
      } catch (error) {
        if (error?.code === "RECEIPT_COUNTER" || error?.code === "RECEIPT_MULTIPLE") error.line = line;
        throw error;
      }
    });
    const report = receipt.finish();
    console.log(options.json ? JSON.stringify(report, null, 2) : renderReceipt(report));
    if (report.status !== "observed") process.exitCode = 1;
  } catch (error) {
    // OS/JSON exceptions can contain the path or the original log text.
    const reason = failures.get(error?.code) ?? "Could not generate a receipt";
    const line = Number.isSafeInteger(error?.line) && error.line > 0 ? ` (line ${error.line})` : "";
    console.error(`ContextRation: ${reason}${line}.`);
    process.exitCode = 1;
  }
}
