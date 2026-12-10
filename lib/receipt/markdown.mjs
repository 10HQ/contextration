const integers = new Intl.NumberFormat("en-US");
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? integers.format(value) : "unknown";
const categories = ["shell", "edit", "search", "other"];

export function renderReceipt(report) {
  const lines = [
    "### Codex task receipt", "",
    `Usage snapshots: ${count(report.snapshots)}. Counts are cumulative, not per-turn.`, "",
    "| Reported usage | Tokens |", "| --- | ---: |",
    `| Input (includes cached) | ${count(report.inputTokens)} |`,
    `| Cached input | ${count(report.cachedInputTokens)} |`,
    `| Output | ${count(report.outputTokens)} |`, "",
  ];
  if (report.status === "no-usage") {
    lines.push("No supported cumulative usage was recorded. Select a Codex rollout containing usage snapshots.");
  } else if (report.status === "counter-reset") {
    lines.push("A cumulative counter decreased. Totals and the peak are unknown; check whether this file spans a reset.");
  } else if (report.peak) {
    const { from, to, inputDelta, tools } = report.peak;
    lines.push(`**Largest observed input increase:** +${count(inputDelta)} input tokens between snapshots #${count(from)} and #${count(to)}.`);
    const nearby = categories.filter((name) => tools.includes(name));
    lines.push(`Nearby tool categories: ${nearby.join(", ") || "none recorded"}. This is timing, not attribution.`);
  } else {
    lines.push("No positive increase between adjacent comparable input snapshots was observed.");
  }
  if (report.status === "observed") {
    lines.push("", "**Next experiment (not validated):** Rerun the same task with one context change. Compare input tokens and paired quality before recommending a removal.");
  }
  lines.push("", "[ContextRation](https://github.com/10HQ/contextration) · Reported usage, not a bill or proof of savings.");
  return lines.join("\n");
}
