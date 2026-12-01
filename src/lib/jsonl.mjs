import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const MAX_LINE_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

export function splitComplete(buffer) {
  const last = buffer.lastIndexOf(0x0a);
  if (last < 0) return { text: "", consumed: 0 };
  return { text: buffer.subarray(0, last + 1).toString("utf8"), consumed: last + 1 };
}

export async function listTranscripts(root, maxFiles, maxDepth, maxPerDir, { newestFirst = false } = {}) {
  const files = [];
  try {
    if ((await fsp.lstat(root)).isSymbolicLink()) return files;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return files;
    throw error;
  }
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 0) throw error;
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (newestFirst) entries.reverse();
    let inDir = 0;
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl") && inDir < maxPerDir) {
        files.push(full);
        inDir++;
      }
    }
  }
  await walk(root, 0);
  return files;
}

export async function scanFile(file, known, onText, openFile) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await openFile(file, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const size = info.size;
    const from = known && known.o <= size ? known.o : 0;
    if (from === size) return { o: size };
    let position = from;
    let carry = Buffer.alloc(0);
    let skipping = false;
    while (position < size) {
      const length = Math.min(READ_CHUNK_BYTES, size - position);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      let data = skipping ? chunk.subarray(0, bytesRead) : Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      if (skipping) {
        const newline = data.indexOf(0x0a);
        if (newline < 0) {
          carry = Buffer.alloc(0);
          continue;
        }
        data = data.subarray(newline + 1);
        skipping = false;
      }
      const { text, consumed } = splitComplete(data);
      if (text) onText(text);
      carry = data.subarray(consumed);
      if (carry.length > MAX_LINE_BYTES) {
        carry = Buffer.alloc(0);
        skipping = true;
      }
    }
    return { o: position - carry.length };
  } finally {
    await handle.close();
  }
}
