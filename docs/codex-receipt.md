# A Codex task receipt

Use a receipt to discuss **one local Codex rollout**. If you use one thread per issue, it can serve as a task receipt; it does not split a thread into tasks. It reports what the log counted and marks a place to investigate. It is not an invoice, a token count for each tool, a measurement of context-window occupancy, or a recommendation to delete anything.

## Run it

From the repository root, with Node.js 22.13 or later:

```sh
node cli/receipt.mjs examples/codex-session.synthetic.jsonl
node cli/receipt.mjs "path/to/one-rollout.jsonl" --json
```

The first command uses a small, explicitly synthetic file. For your own session, hand-pick a local rollout (usually under `~/.codex/sessions/`, or `sessions/` under your configured Codex home). The tool does not enumerate this directory. A Codex web conversation without a local rollout is not supported. No SDK, package install, account, telemetry, network request or model call is needed.

Markdown goes to stdout by default. Inspect the receipt before pasting it into a PR; even aggregate usage might be private. **Never attach the original rollout** as a substitute. `--json` emits the same numeric observations and a few fixed labels for local automation.

## What the numbers mean

| Field | Meaning |
| --- | --- |
| Input | Input tokens as last reported by the selected cumulative counter. A file that starts mid-thread can include usage from before the file. |
| Cached input | A subset of input, **not** an additional charge or count to add to input. Missing fields print `unknown` (`null` in JSON), not zero. |
| Output | Output tokens as reported. Reasoning is not added as a separate count. |
| Largest increase | Largest positive difference between two adjacent comparable input snapshots from the same counter source. The first snapshot has no measured predecessor. Ties keep the first interval. Snapshots are not necessarily user turns. |
| Nearby tools | A fixed category such as `shell` or `edit` was observed **between** the snapshots. Other inputs and work may have contributed. This is not per-tool attribution. |

The reader prefers top-level `token_usage_record` → `payload.thread_token_usage`. On older rollouts it reads `event_msg` → `payload.type: token_count` → `payload.info.total_token_usage`. If both occur, it uses the thread-record series whenever it has usable counts; it never combines or differences the two series. The per-response `usage`, per-turn `turn_token_usage`, and `last_token_usage` fields are **not** session totals. See the upstream [usage types](https://github.com/openai/codex/blob/3ce49efb2151da65cd03d45b6ba46441b7edcfcd/codex-rs/protocol/src/protocol.rs) and [rollout wire format](https://github.com/openai/codex/blob/3ce49efb2151da65cd03d45b6ba46441b7edcfcd/codex-rs/history/src/rollout_payload.rs).

If a cumulative counter goes backwards, the receipt withholds totals and the peak rather than guessing. For example, if an earlier record reported 100 cached input tokens, a later total input count of 50 cannot describe the same monotonic counter. Missing is not zero, and a present but malformed counter object is an error. Usage events without cumulative figures do not establish new observations. A receipt can be incomplete: it does not include unlogged work, remote jobs or separate agent sessions.

## Privacy, limits and exit status

Only the explicitly supplied file is opened, read-only. Choose a file on local storage: an operating-system mount or symlink can point outside it. Keep real rollouts outside the repository. Parsing happens in memory; the program writes only to stdout/stderr. The receipt does not include prompts, commands, tool arguments or results, arbitrary tool names, IDs, timestamps, or paths. Errors identify a fixed cause and, where applicable, a line number, not the offending data.

Supply one UTF-8 JSON object per nonblank line, from one session. The file limit is **64 MiB**, the line limit is **4 MiB**. Multiple session headers, conflicting explicit thread identities, invalid JSON and malformed counters are rejected. Do not concatenate sessions. No archive extraction, stdin, URL fetching or automatic upload is supported.

Exit status: `0` for a usable receipt or help; `1` for unreadable/invalid input or inconclusive usage; `2` for incorrect arguments. With inconclusive usage the program prints the receipt with unknown fields, so look at `status` when consuming JSON.

## From observation to an experiment

If a peak is worth investigating, repeat the same task with **one** change, under the same model and evaluator. For example, try returning a shorter summary from a tool instead of its full output. Record successes, failures and paired quality before calling any token difference a saving. The receipt alone supplies no evaluator scores, never creates a `drop` action, and is deliberately **not** an input fixture for `auditTrace`. For the separate evidence-backed workflow see [benchmarking](benchmarking.md).
