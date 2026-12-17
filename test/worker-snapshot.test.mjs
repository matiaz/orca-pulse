import test from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot, limitsView, trimDays, usageView } from "../src/worker/snapshot.mjs";

const NOW = new Date(2026, 10, 10, 12).getTime();
const day = (back) => {
  const date = new Date(2026, 10, 10);
  date.setDate(date.getDate() - back);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

function input(overrides = {}) {
  const days = {};
  for (let back = 0; back < 1000; back++) days[day(back)] = [back, back % 5];
  return {
    view: { source: "github", offset: 0 },
    github: { login: "me", days, updatedAt: "2026-11-10T10:00:00.000Z", error: null, hint: null },
    claude: { days: {}, updatedAt: null, error: null, hint: null },
    limits: { enabled: false },
    pulls: { items: Array.from({ length: 150 }, (_, i) => ({ url: `https://github.com/a/b/pull/${i + 1}`, number: i + 1, repo: "a/b", title: "t", action: "waiting" })), updatedAt: "2026-11-10T11:00:00.000Z", error: null, hint: null },
    git: { visible: false, updatedAt: "x", repos: [], selected: null },
    now: NOW,
    ...overrides,
  };
}

test("heatmap days are trimmed to about 400 days", () => {
  const snapshot = buildSnapshot(input());
  const count = Object.keys(snapshot.heatmap.github.days).length;
  assert.ok(count > 390 && count <= 410, String(count));
  assert.ok(day(0) in snapshot.heatmap.github.days);
  assert.ok(!(day(600) in snapshot.heatmap.github.days));
});

test("offset moves the kept window back", () => {
  const snapshot = buildSnapshot(input({ view: { source: "github", offset: 52 } }));
  assert.ok(day(52 * 7) in snapshot.heatmap.github.days);
  assert.ok(!(day(0) in snapshot.heatmap.github.days));
  assert.equal(snapshot.heatmap.offset, 52);
});

test("pulls are capped at 100 and git updatedAt is dropped", () => {
  const snapshot = buildSnapshot(input());
  assert.equal(snapshot.pulls.items.length, 100);
  assert.equal("updatedAt" in snapshot.git, false);
  assert.equal(snapshot.updatedAt, "2026-11-10T11:00:00.000Z");
});

test("git file lists are trimmed and counted in more", () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ path: `f${i}`, kind: "modified", staged: "unstaged" }));
  const snapshot = buildSnapshot(input({ git: { visible: true, selected: { files, more: 5 } } }));
  assert.equal(snapshot.git.selected.files.length, 100);
  assert.equal(snapshot.git.selected.more, 205);
});

test("snapshot stays under the byte limit", () => {
  const huge = "x".repeat(2000);
  const items = Array.from({ length: 150 }, (_, i) => ({ url: `https://github.com/a/b/pull/${i + 1}`, number: i + 1, repo: "a/b", title: huge, action: "waiting" }));
  const snapshot = buildSnapshot(input({ pulls: { items, error: null, hint: null } }), 200 * 1024);
  assert.ok(JSON.stringify(snapshot).length <= 200 * 1024);
});

test("limitsView turns Claude limits into labeled windows with reset labels only when enabled", () => {
  assert.deepEqual(limitsView({ enabled: false }, NOW), { enabled: false });
  const resetsAt = new Date(NOW + 90 * 60000).toISOString();
  const view = limitsView({ enabled: true, fiveHour: { pct: 50, resetsAt }, sevenDay: null, error: "e", hint: null }, NOW);
  assert.deepEqual(view, {
    enabled: true,
    windows: [{ label: "Current session (5 hours)", pct: 50, resetsAt, resetLabel: "resets in 1h 30m", pace: { label: "Session pace", status: "under", projected: 71, elapsed: 70, text: "speed up · ~29% unused" } }],
    updatedAt: null,
    backoffUntil: null,
    error: "e",
    hint: null,
  });
  assert.equal(limitsView({ enabled: true, fiveHour: { pct: 1 }, sevenDay: { pct: 2 } }, NOW).windows[1].label, "Current week (7 days)");
});

test("usageView keeps window labels and adds reset labels only when enabled", () => {
  assert.deepEqual(usageView({ enabled: false }, NOW), { enabled: false });
  assert.deepEqual(usageView(undefined, NOW), { enabled: false });
  const resetsAt = new Date(NOW + 30 * 60000).toISOString();
  const view = usageView({ enabled: true, available: true, windows: [{ label: "Gemini 3 Flash", pct: 20, resetsAt }], updatedAt: "u", backoffUntil: null, error: null, hint: "h" }, NOW);
  assert.deepEqual(view, { enabled: true, windows: [{ label: "Gemini 3 Flash", pct: 20, resetsAt, resetLabel: "resets in 30m", pace: null }], updatedAt: "u", backoffUntil: null, error: null, hint: "h" });
  const week = usageView({ enabled: true, windows: [{ label: "Current week (7 days)", pct: 90, windowMins: 10080, resetsAt }] }, NOW);
  assert.equal(week.windows[0].pace.label, "Week pace");
  assert.equal(week.windows[0].pace.status, "on");
});

test("snapshot carries tabs, trimmed Codex days and usage for every tool", () => {
  const days = { [day(0)]: [10, 1], [day(900)]: [5, 1] };
  const snapshot = buildSnapshot(input({ view: { source: "codex", offset: 0, tabs: ["github", "codex"] }, codex: { days, updatedAt: "2026-11-10T11:30:00.000Z" }, codexLimits: { enabled: true, windows: [] } }));
  assert.deepEqual(snapshot.heatmap.tabs, ["github", "codex"]);
  assert.deepEqual(Object.keys(snapshot.heatmap.codex.days), [day(0)]);
  assert.deepEqual(Object.keys(snapshot.usage).sort(), ["claude", "codex"]);
  assert.equal(snapshot.usage.codex.enabled, true);
  assert.equal(snapshot.updatedAt, "2026-11-10T11:30:00.000Z");
  assert.deepEqual(buildSnapshot(input()).heatmap.tabs, ["github"]);
});

test("trimDays ignores bad containers", () => {
  assert.deepEqual(trimDays(undefined, new Date(NOW), 400), {});
});

test("focus passes through and defaults to unresolved", () => {
  assert.deepEqual(buildSnapshot(input()).focus, { via: null, workspaceId: null, candidates: [] });
  const focus = { via: "terminal", workspaceId: "w1", candidates: [] };
  assert.deepEqual(buildSnapshot(input({ focus })).focus, focus);
});

test("worktrees pass through and default to an empty hidden list", () => {
  const worktrees = { visible: true, repo: "b", items: [{ path: "/w/x", name: "x", branch: "x", head: "abc1234", main: false, current: false, locked: false, prunable: false, changed: 0, createdAt: 1, modifiedAt: 2 }], more: 0, busy: null, error: null, updatedAt: null };
  assert.deepEqual(buildSnapshot(input({ worktrees })).worktrees, worktrees);
  assert.deepEqual(buildSnapshot(input()).worktrees, { visible: false, repo: null, items: [], more: 0, busy: null, error: null, updatedAt: null });
});

test("the pace setting removes pace from every usage window", () => {
  const resetsAt = new Date(NOW + 90 * 60000).toISOString();
  const limits = { enabled: true, fiveHour: { pct: 50, resetsAt }, sevenDay: null };
  const codexLimits = { enabled: true, windows: [{ label: "Current week (7 days)", pct: 50, windowMins: 10080, resetsAt }] };
  const on = buildSnapshot(input({ limits, codexLimits }));
  assert.equal(on.usage.claude.windows[0].pace.label, "Session pace");
  assert.equal(on.usage.codex.windows[0].pace.label, "Week pace");
  const off = buildSnapshot(input({ limits, codexLimits, pace: false }));
  assert.equal(off.usage.claude.windows[0].pace, null);
  assert.equal(off.usage.codex.windows[0].pace, null);
  assert.equal(off.usage.claude.windows[0].pct, 50);
});
