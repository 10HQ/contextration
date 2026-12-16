import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename } from "node:path";

const FILE_LIMIT = 64 * 1024 * 1024;
const LINE_LIMIT = 4 * 1024 * 1024;
const READ_SIZE = 64 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// Handle the one permitted BOM ourselves, never strip another at a line start.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// A UTF-8 preamble and the CR in CRLF aren't part of a JSON record.
const RAW_LINE_LIMIT = LINE_LIMIT + BOM.length + 1;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
const DOS_DEVICE = /^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:[.:]|$)/i;

function failure(code, line) {
  const error = new Error(code);
  error.code = code;
  if (line !== undefined) error.line = line;
  return error;
}

function refuseFile() {
  throw failure("RECEIPT_FILE");
}

function checkPath(file) {
  // Reject UNC/device namespaces and URLs before asking the OS to resolve them.
  if (typeof file !== "string" || !file || /^[\\/]{2}/.test(file)) refuseFile();
  const windows = process.platform === "win32";
  const drivePath = windows && /^[a-z]:/i.test(file);
  if (!drivePath && /^[a-z][a-z\d+.-]*:\/\//i.test(file)) refuseFile();
  if (windows && (/^[\\/]\?\?[\\/]/.test(file) || DOS_DEVICE.test(basename(file)))) refuseFile();
}

function checkFile(info) {
  if (!info.isFile()) refuseFile();
  if (info.size > FILE_LIMIT) throw failure("RECEIPT_FILE_LIMIT");
}

function deliver(bytes, followedByLF, line, accept) {
  const start = line === 1 && bytes.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0;
  const end = followedByLF && bytes.at(-1) === 0x0d ? bytes.length - 1 : bytes.length;
  if (end - start > LINE_LIMIT) throw failure("RECEIPT_LINE_LIMIT", line);
  if (end === start) return;
  let record;
  try {
    const text = utf8.decode(bytes.subarray(start, end));
    if (!/[^ \t\r]/.test(text)) return;
    record = JSON.parse(text);
  } catch {
    throw failure("RECEIPT_JSON", line);
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw failure("RECEIPT_JSON", line);
  }
  accept(record, line);
}

async function readRecords(handle, accept) {
  const block = Buffer.allocUnsafe(READ_SIZE);
  let total = 0;
  let line = 1;
  let pending;
  let used = 0;

  // Most records are slices of the read block. For split records, geometric
  // growth copies only a linear number of bytes over the life of a line.
  function append(part) {
    const needed = used + part.length;
    if (needed > RAW_LINE_LIMIT) throw failure("RECEIPT_LINE_LIMIT", line);
    if (needed > (pending?.length ?? 0)) {
      const size = Math.max(needed, pending ? pending.length * 2 : READ_SIZE);
      const next = Buffer.allocUnsafe(Math.min(size, RAW_LINE_LIMIT));
      if (used) pending.copy(next, 0, 0, used);
      pending = next;
    }
    part.copy(pending, used);
    used = needed;
  }

  for (;;) {
    // At the cap, probe one byte to distinguish EOF from a growing file.
    const length = total === FILE_LIMIT ? 1 : Math.min(READ_SIZE, FILE_LIMIT - total);
    const { bytesRead } = await handle.read(block, 0, length, null).catch(refuseFile);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > FILE_LIMIT) throw failure("RECEIPT_FILE_LIMIT");
    const bytes = block.subarray(0, bytesRead);
    let offset = 0;
    while (offset < bytes.length) {
      const lf = bytes.indexOf(0x0a, offset);
      if (lf === -1) {
        append(bytes.subarray(offset));
        break;
      }
      const part = bytes.subarray(offset, lf);
      if (used) {
        append(part);
        deliver(pending.subarray(0, used), true, line, accept);
        used = 0;
      } else {
        deliver(part, true, line, accept);
      }
      line++;
      offset = lf + 1;
    }
  }
  if (used) deliver(pending.subarray(0, used), false, line, accept);
}

/** Visit each JSON object synchronously with its one-based physical line number. */
export async function readCodexJsonl(file, accept) {
  checkPath(file);
  // Avoid opening known devices. A path can change, so open nonblocking on
  // POSIX and verify the descriptor itself before the first read.
  checkFile(await stat(file).catch(refuseFile));
  const handle = await open(file, OPEN_FLAGS).catch(refuseFile);
  let complete = false;
  try {
    checkFile(await handle.stat().catch(refuseFile));
    await readRecords(handle, accept);
    complete = true;
  } finally {
    try {
      await handle.close();
    } catch {
      if (complete) refuseFile(); // Never replace a visitor's error with a close error.
    }
  }
}
