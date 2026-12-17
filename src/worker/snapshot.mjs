import { addDays, isoDay } from "../lib/days.mjs";
import { resetLabel } from "../sources/limits.mjs";
import { paceOf } from "./pace.mjs";

export const MAX_BYTES = 200 * 1024;
const STEPS = [
  { span: 400, pulls: 100, files: 100 },
  { span: 200, pulls: 50, files: 50 },
  { span: 90, pulls: 25, files: 25 },
];

export function startOfDay(ms) {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function trimDays(days, anchor, span) {
  const from = isoDay(addDays(anchor, -span));
  const to = isoDay(addDays(anchor, 7));
  const out = {};
  for (const [day, value] of Object.entries(days ?? {})) {
    if (day >= from && day <= to) out[day] = value;
  }
  return out;
}

const HOUR_MS = 3600 * 1000;

function windowView(label, window, now, windowMs, pace) {
  return { label, pct: window.pct, resetsAt: window.resetsAt ?? null, resetLabel: resetLabel(window.resetsAt, now), pace: pace ? paceOf(window, windowMs, now) : null };
}

function statusFields(usage) {
  return {
    updatedAt: usage.updatedAt ?? null,
    backoffUntil: usage.backoffUntil ?? null,
    error: usage.error ?? null,
    hint: usage.hint ?? null,
  };
}

export function limitsView(limits, now, pace = true) {
  if (!limits?.enabled) return { enabled: false };
  const windows = [];
  if (limits.fiveHour) windows.push(windowView("Current session (5 hours)", limits.fiveHour, now, 5 * HOUR_MS, pace));
  if (limits.sevenDay) windows.push(windowView("Current week (7 days)", limits.sevenDay, now, 7 * 24 * HOUR_MS, pace));
  return { enabled: true, windows, ...statusFields(limits) };
}

export function usageView(usage, now, pace = true) {
  if (!usage?.enabled) return { enabled: false };
  const windows = (Array.isArray(usage.windows) ? usage.windows : []).map((window) => windowView(window.label, window, now, window.windowMins * 60000, pace));
  return { enabled: true, windows, ...statusFields(usage) };
}

function gitView(git, files) {
  const { updatedAt, ...rest } = git ?? {};
  if (!rest.selected) return rest;
  const all = rest.selected.files ?? [];
  const kept = all.slice(0, files);
  return { ...rest, selected: { ...rest.selected, files: kept, more: (rest.selected.more ?? 0) + all.length - kept.length } };
}

function latest(values) {
  const present = values.filter((value) => typeof value === "string");
  return present.length ? present.reduce((a, b) => (a > b ? a : b)) : null;
}

function build({ view, github, claude, limits, codex, codexLimits, pulls, worktrees, git, focus, now, pace = true }, step) {
  const anchor = addDays(startOfDay(now), -7 * view.offset);
  const items = Array.isArray(pulls?.items) ? pulls.items.slice(0, step.pulls) : [];
  return {
    heatmap: {
      source: view.source,
      offset: view.offset,
      tabs: Array.isArray(view.tabs) ? view.tabs : ["github"],
      github: { ...github, days: trimDays(github?.days, anchor, step.span) },
      claude: { ...claude, days: trimDays(claude?.days, anchor, step.span) },
      codex: { ...codex, days: trimDays(codex?.days, anchor, step.span) },
    },
    usage: {
      claude: limitsView(limits, now, pace),
      codex: usageView(codexLimits, now, pace),
    },
    pulls: { ...pulls, items },
    worktrees: worktrees ?? { visible: false, repo: null, items: [], more: 0, busy: null, error: null, updatedAt: null },
    git: gitView(git, step.files),
    focus: focus ?? { via: null, workspaceId: null, candidates: [] },
    updatedAt: latest([github?.updatedAt, claude?.updatedAt, codex?.updatedAt, pulls?.updatedAt, limits?.updatedAt, codexLimits?.updatedAt]),
  };
}

export function buildSnapshot(input, maxBytes = MAX_BYTES) {
  let snapshot = null;
  for (const step of STEPS) {
    snapshot = build(input, step);
    if (JSON.stringify(snapshot).length <= maxBytes) return snapshot;
  }
  return snapshot;
}
