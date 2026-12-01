import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCodex, freshTokens, parseCodexLines, resolveCodexHome } from "../src/sources/codex.mjs";

const tokenLine = (timestamp, total, cached = 0) =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: total, cached_input_tokens: cached, output_tokens: 0, total_tokens: total } }, rate_limits: null } });

const NOW = Date.parse("2026-11-20T12:00:00Z");

test("freshTokens drops cached input and ignores junk", () => {
  assert.equal(freshTokens({ total_tokens: 1000, cached_input_tokens: 800 }), 200);
  assert.equal(freshTokens({ total_tokens: 100, cached_input_tokens: 500 }), 0);
  assert.equal(freshTokens({ total_tokens: "9" }), 0);
  assert.equal(freshTokens(null), 0);
});

test("parseCodexLines counts the growth of the session total per local day", () => {
  const file = { t: 0 };
  const text = [
    tokenLine("2026-11-16T10:00:00", 1000, 400),
    tokenLine("2026-11-16T11:00:00", 1000, 400),
    tokenLine("2026-11-17T10:00:00", 3000, 1400),
    JSON.stringify({ timestamp: "2026-11-17T10:00:00", type: "response_item", payload: { type: "token_count" } }),
    "not json",
  ].join("\n");
  assert.deepEqual(parseCodexLines(text, file, { now: NOW }), { "2026-11-16": 600, "2026-11-17": 1000 });
  assert.equal(file.t, 1600);
});

test("parseCodexLines never double counts a lower or repeated total", () => {
  const file = { t: 5000 };
  assert.deepEqual(parseCodexLines([tokenLine("2026-11-16T10:00:00", 4000), tokenLine("2026-11-16T10:05:00", 5200)].join("\n"), file, { now: NOW }), { "2026-11-16": 200 });
  assert.equal(file.t, 5200);
});

test("parseCodexLines skips future and ancient timestamps", () => {
  const file = { t: 0 };
  assert.deepEqual(parseCodexLines([tokenLine("2027-01-01T00:00:00Z", 10), tokenLine("1999-01-01T00:00:00Z", 10)].join("\n"), file, { now: NOW }), {});
});

test("resolveCodexHome honors an absolute CODEX_HOME only", () => {
  assert.equal(resolveCodexHome({ CODEX_HOME: "/x/codex" }, "/home/u"), "/x/codex");
  assert.equal(resolveCodexHome({ CODEX_HOME: "relative" }, "/home/u"), path.join("/home/u", ".codex"));
  assert.equal(resolveCodexHome({}, "/home/u"), path.join("/home/u", ".codex"));
});

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-pulse-codex-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Map();
  const deps = {
    getHome: () => home,
    readJson: (name, fallback) => (store.has(name) ? structuredClone(store.get(name)) : fallback),
    writeJson: (name, value) => store.set(name, structuredClone(value)),
    now: () => NOW,
  };
  const write = (relative, lines) => {
    const full = path.join(home, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.map((line) => `${line}\n`).join(""));
    return full;
  };
  return { home, store, deps, write };
}

test("createCodex sums sessions and archived sessions into daily levels", async (t) => {
  const { deps, write } = setup(t);
  write("sessions/2026/11/16/rollout-a.jsonl", [tokenLine("2026-11-16T10:00:00", 500)]);
  write("archived_sessions/rollout-b.jsonl", [tokenLine("2026-11-16T12:00:00", 300), tokenLine("2026-11-17T12:00:00", 400)]);
  write("sessions/2026/11/16/notes.jsonl", [tokenLine("2026-11-16T10:00:00", 9999)]);
  const codex = createCodex(deps);
  await codex.sync(true);
  const snapshot = codex.snapshot();
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.days["2026-11-16"][0], 800);
  assert.deepEqual(snapshot.days["2026-11-17"][0], 100);
});

test("createCodex reads only new lines and does not recount a file that moved to the archive", async (t) => {
  const { home, deps, write } = setup(t);
  const live = write("sessions/2026/11/16/rollout-a.jsonl", [tokenLine("2026-11-16T10:00:00", 500)]);
  const codex = createCodex(deps);
  await codex.sync(true);
  fs.appendFileSync(live, `${tokenLine("2026-11-16T11:00:00", 700)}\n`);
  await codex.sync(true);
  assert.equal(codex.snapshot().days["2026-11-16"][0], 700);
  fs.mkdirSync(path.join(home, "archived_sessions"), { recursive: true });
  fs.renameSync(live, path.join(home, "archived_sessions", "rollout-a.jsonl"));
  await codex.sync(true);
  assert.equal(codex.snapshot().days["2026-11-16"][0], 700);
});

test("createCodex keeps history across restarts and with no Codex folder", async (t) => {
  const { deps, write } = setup(t);
  write("sessions/2026/11/16/rollout-a.jsonl", [tokenLine("2026-11-16T10:00:00", 500)]);
  await createCodex(deps).sync(true);
  const empty = setup(t);
  const restarted = createCodex({ ...deps, getHome: () => path.join(empty.home, "missing") });
  await restarted.sync(true);
  assert.equal(restarted.snapshot().days["2026-11-16"][0], 500);
  assert.equal(restarted.snapshot().error, null);
});

test("createCodex keeps the newest session logs when there are more than it reads", async (t) => {
  const { deps, write } = setup(t);
  write("sessions/2026/11/14/rollout-old.jsonl", [tokenLine("2026-11-14T10:00:00", 100)]);
  write("sessions/2026/11/15/rollout-mid.jsonl", [tokenLine("2026-11-15T10:00:00", 200)]);
  write("sessions/2026/11/16/rollout-new.jsonl", [tokenLine("2026-11-16T10:00:00", 300)]);
  const codex = createCodex({ ...deps, maxFiles: 2 });
  await codex.sync(true);
  assert.deepEqual(Object.keys(codex.snapshot().days).sort(), ["2026-11-15", "2026-11-16"]);
});
