import { clean } from "../lib/sanitize.mjs";

const BACKOFF_MS = 10 * 60 * 1000;
const MAX_WINDOWS = 6;

export function usageWindow(entry) {
  if (!entry || typeof entry !== "object" || !Number.isFinite(entry.pct)) return null;
  const label = clean(entry.label, 60);
  if (!label) return null;
  const parsed = typeof entry.resetsAt === "string" ? new Date(entry.resetsAt) : null;
  const window = {
    label,
    pct: Math.min(100, Math.max(0, entry.pct)),
    resetsAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
  };
  if (Number.isFinite(entry.windowMins) && entry.windowMins > 0) window.windowMins = entry.windowMins;
  return window;
}

const windowsOf = (list) => (Array.isArray(list) ? list.map(usageWindow).filter(Boolean).slice(0, MAX_WINDOWS) : []);

export function createPlanUsage({ name, enabled, intervalMs, fetchUsage, now = Date.now, readJson, writeJson }) {
  const cacheFile = `${name}-limits.json`;
  const isEnabled = () => {
    try {
      return Boolean(enabled());
    } catch {
      return false;
    }
  };
  let loaded = false;
  let windows = [];
  let fetchedAt = 0;
  let attemptedAt = 0;
  let backoffUntil = 0;
  let error = null;
  let hint = null;
  let pending = null;

  function load() {
    if (loaded) return;
    loaded = true;
    let stored = null;
    try {
      stored = readJson(cacheFile, null);
    } catch {
      error = "cache unreadable";
    }
    windows = windowsOf(stored?.windows);
    fetchedAt = Number.isFinite(stored?.fetchedAt) ? stored.fetchedAt : 0;
    backoffUntil = Number.isFinite(stored?.backoffUntil) ? stored.backoffUntil : 0;
    attemptedAt = Number.isFinite(stored?.attemptedAt) ? stored.attemptedAt : fetchedAt;
    if (typeof stored?.error === "string") error = clean(stored.error, 120) || null;
    if (typeof stored?.hint === "string") hint = clean(stored.hint, 120) || null;
  }

  function persist() {
    try {
      writeJson(cacheFile, { windows, fetchedAt, attemptedAt, backoffUntil, error, hint });
    } catch {}
  }

  async function fetchOnce() {
    attemptedAt = now();
    let result;
    try {
      result = await fetchUsage();
    } catch {
      result = { error: "usage request failed" };
    }
    const next = windowsOf(result?.windows);
    if (next.length > 0) {
      windows = next;
      fetchedAt = now();
      error = null;
      hint = null;
    } else if (!result?.error) {
      windows = [];
      fetchedAt = 0;
      error = null;
      hint = null;
    } else {
      error = clean(result.error, 120) || "usage request failed";
      hint = typeof result.hint === "string" ? clean(result.hint, 120) || null : null;
      if (result.backoff) backoffUntil = now() + BACKOFF_MS;
    }
    persist();
  }

  function snapshot() {
    if (!isEnabled()) return { enabled: false };
    load();
    return {
      enabled: true,
      available: windows.length > 0,
      windows,
      updatedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null,
      backoffUntil: backoffUntil > now() ? new Date(backoffUntil).toISOString() : null,
      error,
      hint,
    };
  }

  return {
    async sync(force = false) {
      if (!isEnabled()) return { enabled: false };
      load();
      if (pending) {
        await pending;
        return snapshot();
      }
      if (now() < backoffUntil || (!force && now() - attemptedAt < intervalMs)) return snapshot();
      pending = fetchOnce().finally(() => {
        pending = null;
      });
      await pending;
      return snapshot();
    },
    snapshot,
  };
}
