import { codex as codexRpc } from "../lib/exec.mjs";
import { createPlanUsage } from "./plan-usage.mjs";

const INTERVAL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 20 * 1000;
const READ_ID = 2;
const REQUESTS = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "orca-pulse", version: "1" } } },
  { jsonrpc: "2.0", method: "initialized" },
  { jsonrpc: "2.0", id: READ_ID, method: "account/rateLimits/read" },
];

export function windowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return "Usage";
  if (minutes === 10080) return "Current week (7 days)";
  if (minutes < 1440) {
    const hours = Math.round(minutes / 60);
    return `Current session (${hours} ${hours === 1 ? "hour" : "hours"})`;
  }
  const days = Math.round(minutes / 1440);
  return `Usage (${days} ${days === 1 ? "day" : "days"})`;
}

export function parseCodexLimits(result) {
  const limits = result?.rateLimits;
  const windows = [];
  for (const key of ["primary", "secondary"]) {
    const entry = limits?.[key];
    if (!entry || typeof entry !== "object" || !Number.isFinite(entry.usedPercent)) continue;
    windows.push({
      label: windowLabel(entry.windowDurationMins),
      pct: entry.usedPercent,
      windowMins: Number.isFinite(entry.windowDurationMins) && entry.windowDurationMins > 0 ? entry.windowDurationMins : null,
      resetsAt: Number.isFinite(entry.resetsAt) && entry.resetsAt > 0 ? new Date(entry.resetsAt * 1000).toISOString() : null,
    });
  }
  return windows;
}

function pick(message) {
  if (message?.id !== READ_ID) return undefined;
  return message.error ? { error: true } : (message.result ?? null);
}

export function createCodexLimits({ enabled, codex = codexRpc, now = Date.now, readJson, writeJson }) {
  async function fetchUsage() {
    let result;
    try {
      result = await codex(["app-server"], { requests: REQUESTS, pick, timeoutMs: TIMEOUT_MS });
    } catch (failure) {
      if (failure?.code === "ENOENT") return {};
      return { error: failure?.timedOut ? "Codex usage request timed out" : "Codex usage request failed" };
    }
    if (result?.error) return { error: "Codex usage unavailable" };
    return { windows: parseCodexLimits(result) };
  }
  return createPlanUsage({ name: "codex", enabled, intervalMs: INTERVAL_MS, fetchUsage, now, readJson, writeJson });
}
