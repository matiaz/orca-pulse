import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isoDay } from "../lib/days.mjs";
import { MAX_LINE_BYTES, listTranscripts, scanFile } from "../lib/jsonl.mjs";
import { clean } from "../lib/sanitize.mjs";
import { quartileLevels } from "../lib/store.mjs";

const SCAN_FILE = "codex-scan.json";
const HISTORY_FILE = "codex-history.json";
const RESCAN_AFTER_MS = 30 * 1000;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 4;
const MAX_PER_DIR = 2000;
const MAX_TOKENS = 1e12;
const MIN_TIME = Date.UTC(2000, 0, 1);
const DAY_MS = 24 * 3600 * 1000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ROLLOUT = /^rollout-[\w.-]{1,200}\.jsonl$/;
const ROOTS = ["sessions", "archived_sessions"];

const num = (value) => (Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TOKENS) : 0);

export function resolveCodexHome(env, home) {
  const value = env?.CODEX_HOME;
  if (typeof value === "string" && value.trim() && path.isAbsolute(value.trim())) return value.trim();
  return path.join(home, ".codex");
}

export function defaultCodexHome() {
  return resolveCodexHome(process.env, os.homedir());
}

export function freshTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  return Math.max(0, num(usage.total_tokens) - num(usage.cached_input_tokens));
}

export function parseCodexLines(text, file, { now = Date.now() } = {}) {
  const byDay = {};
  for (const raw of String(text).split("\n")) {
    if (!raw || Buffer.byteLength(raw) > MAX_LINE_BYTES || !raw.includes('"token_count"')) continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    if (record?.type !== "event_msg" || record.payload?.type !== "token_count") continue;
    const total = record.payload.info?.total_token_usage;
    if (!total || typeof total !== "object") continue;
    const when = new Date(record.timestamp);
    const time = when.getTime();
    if (Number.isNaN(time) || time < MIN_TIME || time > now + DAY_MS) continue;
    const fresh = freshTokens(total);
    const previous = Number.isFinite(file.t) ? file.t : 0;
    if (fresh <= previous) continue;
    file.t = fresh;
    const day = isoDay(when);
    byDay[day] = (byDay[day] ?? 0) + (fresh - previous);
  }
  return byDay;
}

function reviveState(raw) {
  const files = new Map();
  const days = new Map();
  for (const [name, value] of Object.entries(raw?.files ?? {})) {
    if (ROLLOUT.test(name) && Number.isSafeInteger(value?.o) && value.o >= 0) files.set(name, { o: value.o, t: Number.isFinite(value.t) && value.t >= 0 ? value.t : 0 });
  }
  for (const [day, tokens] of Object.entries(raw?.days ?? {})) {
    if (DAY.test(day) && Number.isFinite(tokens) && tokens >= 0) days.set(day, tokens);
  }
  return { files, days };
}

export function createCodex({
  getHome = defaultCodexHome,
  readJson,
  writeJson,
  now = Date.now,
  maxFiles = DEFAULT_MAX_FILES,
  maxDepth = DEFAULT_MAX_DEPTH,
  maxPerDir = MAX_PER_DIR,
  openFile = (file, flags) => fsp.open(file, flags),
}) {
  let error = null;
  const safeRead = (name) => {
    try {
      return readJson(name, null);
    } catch {
      error = "cache unreadable";
      return null;
    }
  };
  const state = reviveState(safeRead(SCAN_FILE));
  const history = new Map();
  for (const [day, tokens] of Object.entries(safeRead(HISTORY_FILE)?.days ?? {})) {
    if (DAY.test(day) && Number.isFinite(tokens) && tokens >= 0) history.set(day, tokens);
  }
  let scannedAt = null;
  let updatedAt = 0;
  let pending = null;

  async function listRollouts() {
    const byName = new Map();
    for (const root of ROOTS) {
      const found = await listTranscripts(path.join(getHome(), root), maxFiles, maxDepth, maxPerDir, { newestFirst: true });
      for (const file of found) {
        const name = path.basename(file);
        if (ROLLOUT.test(name) && !byName.has(name) && byName.size < maxFiles) byName.set(name, file);
      }
    }
    return byName;
  }

  async function scan() {
    const found = await listRollouts();
    const increments = new Map();
    const nextFiles = new Map();
    const options = { now: now() };
    let changed = false;
    for (const [name, file] of found) {
      const known = state.files.get(name);
      const tracker = { t: known?.t ?? 0 };
      try {
        const result = await scanFile(
          file,
          known,
          (text) => {
            for (const [day, tokens] of Object.entries(parseCodexLines(text, tracker, options))) increments.set(day, (increments.get(day) ?? 0) + tokens);
          },
          openFile,
        );
        if (!result) continue;
        nextFiles.set(name, { o: result.o, t: tracker.t });
        if (result.o !== known?.o) changed = true;
      } catch {
        if (known) nextFiles.set(name, known);
      }
    }
    for (const name of state.files.keys()) if (!nextFiles.has(name)) changed = true;
    state.files = nextFiles;
    if (increments.size > 0) changed = true;
    for (const [day, tokens] of increments) state.days.set(day, (state.days.get(day) ?? 0) + tokens);
    for (const [day, tokens] of state.days) history.set(day, Math.max(history.get(day) ?? 0, tokens));
    if (!changed) return;
    writeJson(SCAN_FILE, { files: Object.fromEntries(state.files), days: Object.fromEntries(state.days) });
    writeJson(HISTORY_FILE, { days: Object.fromEntries(history) });
  }

  async function run() {
    try {
      await scan();
      error = null;
    } catch (failure) {
      error = clean(failure?.message) || "scan failed";
    }
    updatedAt = now();
  }

  return {
    sync(force = false) {
      if (pending) return pending;
      if (!force && scannedAt !== null && now() - scannedAt < RESCAN_AFTER_MS) return Promise.resolve();
      scannedAt = now();
      pending = run().finally(() => {
        pending = null;
      });
      return pending;
    },
    snapshot() {
      const levelOf = quartileLevels([...history.values()]);
      const days = {};
      for (const [day, tokens] of history) days[day] = [tokens, levelOf(tokens)];
      return { days, updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null, error, hint: null };
    },
  };
}
