import test from "node:test";
import assert from "node:assert/strict";
import { createPlanUsage, usageWindow } from "../src/sources/plan-usage.mjs";
import { createCodexLimits, parseCodexLimits, windowLabel } from "../src/sources/codex-limits.mjs";

const NOW = Date.parse("2026-11-20T12:00:00Z");

function makeStore() {
  const store = new Map();
  return {
    store,
    readJson: (name, fallback) => (store.has(name) ? structuredClone(store.get(name)) : fallback),
    writeJson: (name, value) => store.set(name, structuredClone(value)),
  };
}

test("usageWindow clamps, cleans and drops bad entries", () => {
  assert.deepEqual(usageWindow({ label: "A\u001b[31m", pct: 150, resetsAt: "2026-11-21T00:00:00Z" }), { label: "A", pct: 100, resetsAt: "2026-11-21T00:00:00.000Z" });
  assert.deepEqual(usageWindow({ label: "B", pct: -1, resetsAt: "nope" }), { label: "B", pct: 0, resetsAt: null });
  assert.equal(usageWindow({ label: "", pct: 1 }), null);
  assert.equal(usageWindow({ label: "C", pct: "1" }), null);
});

function plan(fetchUsage, { enabled = true, store = makeStore(), clock = { t: NOW } } = {}) {
  const calls = { count: 0 };
  const usage = createPlanUsage({
    name: "tool",
    enabled: () => enabled,
    intervalMs: 60_000,
    fetchUsage: async () => {
      calls.count++;
      return fetchUsage();
    },
    now: () => clock.t,
    ...store,
  });
  return { usage, calls, store, clock };
}

test("disabled usage never fetches and reports enabled false", async () => {
  const { usage, calls } = plan(() => ({ windows: [{ label: "W", pct: 1 }] }), { enabled: false });
  assert.deepEqual(await usage.sync(true), { enabled: false });
  assert.equal(calls.count, 0);
});

test("windows make the tool available, are cached, and throttle refetches", async () => {
  const { usage, calls, store, clock } = plan(() => ({ windows: [{ label: "W", pct: 30 }] }));
  const first = await usage.sync();
  assert.equal(first.available, true);
  assert.deepEqual(first.windows, [{ label: "W", pct: 30, resetsAt: null }]);
  await usage.sync();
  assert.equal(calls.count, 1);
  clock.t += 61_000;
  await usage.sync();
  assert.equal(calls.count, 2);
  const restarted = plan(() => ({ error: "down" }), { store, clock });
  assert.equal(restarted.usage.snapshot().available, true);
});

test("a missing tool clears cached windows so its tab disappears", async () => {
  let result = { windows: [{ label: "W", pct: 30 }] };
  const { usage, clock } = plan(() => result);
  await usage.sync();
  result = {};
  clock.t += 61_000;
  const snapshot = await usage.sync();
  assert.equal(snapshot.available, false);
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.error, null);
});

test("errors keep the last windows, carry the hint and back off only when asked", async () => {
  let result = { windows: [{ label: "W", pct: 30 }] };
  const { usage, clock, calls } = plan(() => result);
  await usage.sync();
  result = { error: "denied", hint: "sign in", backoff: true };
  clock.t += 61_000;
  const failed = await usage.sync();
  assert.equal(failed.available, true);
  assert.equal(failed.error, "denied");
  assert.equal(failed.hint, "sign in");
  assert.ok(failed.backoffUntil);
  clock.t += 61_000;
  await usage.sync(true);
  assert.equal(calls.count, 2);
  clock.t += 10 * 60_000;
  result = { windows: [{ label: "W", pct: 40 }] };
  const recovered = await usage.sync();
  assert.equal(recovered.error, null);
  assert.equal(recovered.windows[0].pct, 40);
});

test("a throwing fetch becomes a generic error", async () => {
  const { usage } = plan(() => {
    throw new Error("secret detail");
  });
  assert.equal((await usage.sync()).error, "usage request failed");
});

test("windowLabel names Codex windows by length", () => {
  assert.equal(windowLabel(300), "Current session (5 hours)");
  assert.equal(windowLabel(60), "Current session (1 hour)");
  assert.equal(windowLabel(10080), "Current week (7 days)");
  assert.equal(windowLabel(43200), "Usage (30 days)");
  assert.equal(windowLabel(undefined), "Usage");
});

test("parseCodexLimits reads primary and secondary windows", () => {
  const windows = parseCodexLimits({ rateLimits: { primary: { usedPercent: 26, windowDurationMins: 10080, resetsAt: 1796220439 }, secondary: { usedPercent: 4, windowDurationMins: 300, resetsAt: null } } });
  assert.deepEqual(windows, [
    { label: "Current week (7 days)", pct: 26, windowMins: 10080, resetsAt: new Date(1796220439 * 1000).toISOString() },
    { label: "Current session (5 hours)", pct: 4, windowMins: 300, resetsAt: null },
  ]);
  assert.deepEqual(parseCodexLimits({ rateLimits: { primary: null, secondary: { usedPercent: "x" } } }), []);
  assert.deepEqual(parseCodexLimits(null), []);
});

function codexLimits(codex, clock = { t: NOW }) {
  const calls = [];
  const usage = createCodexLimits({
    enabled: () => true,
    codex: async (args, options) => {
      calls.push({ args, options });
      return codex(options);
    },
    now: () => clock.t,
    ...makeStore(),
  });
  return { usage, calls, clock };
}

test("Codex limits ask codex app-server for account/rateLimits/read", async () => {
  const { usage, calls } = codexLimits(() => ({ rateLimits: { primary: { usedPercent: 26, windowDurationMins: 10080, resetsAt: 1796220439 } } }));
  const snapshot = await usage.sync();
  assert.deepEqual(calls[0].args, ["app-server"]);
  assert.deepEqual(calls[0].options.requests.map((request) => request.method), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.equal(calls[0].options.pick({ id: 1, result: {} }), undefined);
  assert.deepEqual(calls[0].options.pick({ id: 2, result: { a: 1 } }), { a: 1 });
  assert.deepEqual(calls[0].options.pick({ id: 2, error: { code: -1 } }), { error: true });
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.windows[0].pct, 26);
});

test("Codex limits stay hidden when codex is missing or reports no limits", async () => {
  for (const codex of [
    () => {
      throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    },
    () => ({ rateLimits: null }),
  ]) {
    const snapshot = await codexLimits(codex).usage.sync();
    assert.equal(snapshot.available, false);
    assert.equal(snapshot.error, null);
  }
});

test("Codex limits report timeouts and failures without detail", async () => {
  const timedOut = await codexLimits(() => {
    throw Object.assign(new Error("x"), { timedOut: true });
  }).usage.sync();
  assert.equal(timedOut.error, "Codex usage request timed out");
  const failed = await codexLimits(() => {
    throw new Error("boom /Users/someone");
  }).usage.sync();
  assert.equal(failed.error, "Codex usage request failed");
});

test("a Codex error answer keeps the last limits and the tab", async () => {
  let answer = { rateLimits: { primary: { usedPercent: 26, windowDurationMins: 10080, resetsAt: 1796220439 } } };
  const { usage, clock } = codexLimits(() => answer);
  await usage.sync();
  answer = { error: true };
  clock.t += 6 * 60_000;
  const snapshot = await usage.sync();
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.windows[0].pct, 26);
  assert.equal(snapshot.error, "Codex usage unavailable");
});

test("a Codex error answer with nothing cached keeps the tab hidden", async () => {
  const snapshot = await codexLimits(() => ({ error: true })).usage.sync();
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.error, "Codex usage unavailable");
});

test("usageWindow keeps a valid window length so pace survives the cache", () => {
  assert.equal(usageWindow({ label: "W", pct: 1, windowMins: 300 }).windowMins, 300);
  assert.equal("windowMins" in usageWindow({ label: "W", pct: 1, windowMins: -5 }), false);
});
