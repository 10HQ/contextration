import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import fs, { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCodexJsonl } from "../../lib/receipt/read-jsonl.mjs";

const readerUrl = new URL("../../lib/receipt/read-jsonl.mjs", import.meta.url);

const MiB = 1024 * 1024;
const fileLimit = 64 * MiB;

async function fixture(t, contents) {
  const dir = await mkdtemp(join(tmpdir(), "receipt-reader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "private-fixture.jsonl");
  await writeFile(file, contents);
  return { dir, file };
}

test("delivers objects in physical line order, with an initial BOM, blanks, CRLF and no final LF", async (t) => {
  const { file } = await fixture(t, '\uFEFF\r\n{"tag":"雪🌱"}\r\n \t\r\n\n{"nested":[1,null]}');
  const seen = [];
  await readCodexJsonl(file, (record, line) => {
    seen.push([line, record]);
    return { then: () => assert.fail("a synchronous visitor must not be awaited") };
  });
  assert.deepEqual(seen, [[2, { tag: "雪🌱" }], [5, { nested: [1, null] }]]);
});

test("keeps a UTF-8 code point split across read blocks intact", async (t) => {
  const prefix = '{"tag":"';
  const padding = " ".repeat(64 * 1024 - 1 - Buffer.byteLength(prefix));
  const { file } = await fixture(t, `${padding}${prefix}🌱"}\r\n`);
  const seen = [];
  await readCodexJsonl(file, (record) => seen.push(record));
  assert.deepEqual(seen, [{ tag: "🌱" }]);
});

test("accepts empty files and files containing only a BOM", async (t) => {
  const { file } = await fixture(t, "");
  await readCodexJsonl(file, assert.fail);
  await writeFile(file, "\uFEFF");
  await readCodexJsonl(file, assert.fail);
});

test("accepts exactly 4 MiB of line content but rejects the next byte, even without a final LF", async (t) => {
  const line = Buffer.alloc(4 * MiB, 0x20);
  line.write("{}");
  const { file } = await fixture(t, Buffer.concat([
    Buffer.from("\uFEFF"), line, Buffer.from("\r\n"), line, Buffer.from(" "),
  ]));
  const seen = [];
  await assert.rejects(readCodexJsonl(file, (record, n) => seen.push([n, record])), {
    code: "RECEIPT_LINE_LIMIT", line: 2,
  });
  assert.deepEqual(seen, [[1, {}]]);
});

test("applies the byte limit before decoding a long unterminated line", async (t) => {
  const { file } = await fixture(t, Buffer.alloc(4 * MiB + 32, 0xff));
  await assert.rejects(readCodexJsonl(file, assert.fail), { code: "RECEIPT_LINE_LIMIT", line: 1 });
});

for (const [reason, data] of [
  ["invalid UTF-8 inside a JSON string", Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])],
  ["malformed JSON", '{"private-canary"oops}'],
  ["an array", "[]"],
  ["null", "null"],
  ["a number", "42"],
  ["a boolean", "false"],
  ["a string", '"private-canary"'],
  ["a BOM after the first line", "\uFEFF{}"],
  ["non-JSON whitespace", "\u00a0"],
]) {
  test(`rejects ${reason} without exposing the record`, async (t) => {
    const { file } = await fixture(t, Buffer.concat([Buffer.from("{}\n\n"), Buffer.from(data), Buffer.from("\n{}\n")]));
    const seen = [];
    await assert.rejects(readCodexJsonl(file, (_, n) => seen.push(n)), (error) => {
      assert.equal(error.code, "RECEIPT_JSON");
      assert.equal(error.line, 3);
      assert.doesNotMatch(error.message, /private-canary|private-fixture/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(seen, [1]);
  });
}

test("stops at the visitor's error and preserves its identity", async (t) => {
  const { file } = await fixture(t, "{}\n{}\nnot-json");
  const domainError = Object.assign(new Error("visitor failed"), { code: "COUNTER_ERROR" });
  const seen = [];
  await assert.rejects(readCodexJsonl(file, (_, n) => {
    seen.push(n);
    if (n === 2) throw domainError;
  }), (error) => error === domainError);
  assert.deepEqual(seen, [1, 2]);
});

test("closes the real descriptor and does not mask a visitor error if close also fails", async (t) => {
  const { file } = await fixture(t, "{}");
  const actualOpen = fs.open;
  const descriptorsAfterClose = [];
  const spy = t.mock.method(fs, "open", async (...args) => {
    const handle = await actualOpen(...args);
    const close = handle.close.bind(handle);
    t.after(() => close()); // Also clean up if a regression leaked this handle.
    handle.close = async () => {
      await close();
      descriptorsAfterClose.push(handle.fd);
      throw new Error("synthetic OS detail");
    };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(readCodexJsonl(file, () => {}), { code: "RECEIPT_FILE" });
    const domain = new Error("visitor failure");
    await assert.rejects(readCodexJsonl(file, () => { throw domain; }), (error) => error === domain);
    assert.deepEqual(descriptorsAfterClose, [-1, -1]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("rejects missing, directory and non-path inputs without revealing filesystem errors", async (t) => {
  const { dir, file } = await fixture(t, "{}");
  for (const input of [dir, `${file}-missing`, undefined, "", new URL("https://example.invalid/")]) {
    await assert.rejects(readCodexJsonl(input, assert.fail), (error) => {
      assert.equal(error.code, "RECEIPT_FILE");
      assert.doesNotMatch(error.message, /private-fixture|receipt-reader-|ENOENT|EISDIR|EPERM|example\.invalid/i);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test("rejects a synthetic POSIX IPC descriptor without blocking", { skip: process.platform === "win32" }, () => {
  // No host descriptors are inherited. Node supplies pipes or socketpairs for child I/O.
  const child = spawnSync(process.execPath, ["--input-type=module", "-", readerUrl.href], {
    input: `import assert from "node:assert/strict";
      import { stat } from "node:fs/promises";
      const { readCodexJsonl } = await import(process.argv[2]);
      const info = await stat("/dev/stdout");
      assert.ok(info.isFIFO() || info.isSocket());
      await assert.rejects(readCodexJsonl("/dev/stdout", assert.fail), { code: "RECEIPT_FILE" });`,
    timeout: 4000, killSignal: "SIGKILL",
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
});

test("rejects network and device paths before any filesystem probe", async (t) => {
  const { file } = await fixture(t, "{}");
  const inputs = ["https://example.invalid/file", "//example.invalid/share", String.raw`\\.\pipe\synthetic`];
  if (process.platform === "win32") inputs.push("NUL.txt", "COM1", "CONIN$");
  else inputs.push("x://example.invalid/share");
  // Fail closed during this check: even a regression must not touch a network share or device.
  let probes = 0;
  const spies = ["stat", "open"].map((method) => t.mock.method(fs, method, async () => {
    probes++;
    throw new Error("synthetic I/O failure");
  }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(readCodexJsonl(file, assert.fail), { code: "RECEIPT_FILE" });
    assert.ok(probes > 0, "positive control: local file access is intercepted");
    probes = 0;
    for (const input of inputs) {
      await assert.rejects(readCodexJsonl(input, assert.fail), { code: "RECEIPT_FILE" });
    }
    assert.equal(probes, 0);
  } finally {
    for (const spy of spies) spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("rejects an oversized file before delivering its first record", async (t) => {
  const { file } = await fixture(t, "{}\n");
  await truncate(file, fileLimit + 1);
  await assert.rejects(readCodexJsonl(file, assert.fail), { code: "RECEIPT_FILE_LIMIT" });
});

test("delivers exactly 64 MiB but rejects a record appended after the size check", async (t) => {
  const block = Buffer.alloc(MiB, 0x20);
  block.write("{}");
  block[block.length - 1] = 0x0a;
  const records = fileLimit / block.length;
  // writeFile takes an iterable: only one block of fixture data is allocated.
  const { file } = await fixture(t, Array(records).fill(block));
  let delivered = 0;
  await assert.rejects(readCodexJsonl(file, (_, line) => {
    delivered++;
    if (line === records) appendFileSync(file, "{}\n");
  }), { code: "RECEIPT_FILE_LIMIT" });
  assert.equal(delivered, records);
});
