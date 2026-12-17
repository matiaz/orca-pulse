const PRIOR = 0.2;
const SETTLE = 0.25;
const OVER = 105;
const UNDER = 80;
const DAY_MS = 24 * 3600 * 1000;

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
}

function paceLabel(windowMs) {
  if (windowMs < DAY_MS) return "Session pace";
  if (windowMs === 7 * DAY_MS) return "Week pace";
  return "Pace";
}

export function paceOf(window, windowMs, now) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(window?.pct)) return null;
  const resetAt = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : NaN;
  const left = resetAt - (now instanceof Date ? now.getTime() : now);
  if (!Number.isFinite(left) || left <= 0) return null;
  const elapsed = Math.min(1, Math.max(0, 1 - left / windowMs));
  const used = Math.min(1, Math.max(0, window.pct / 100));
  const prior = PRIOR * Math.max(0, 1 - elapsed / SETTLE);
  const projected = prior + elapsed > 0 ? (used + prior) / (elapsed + prior) : used;
  const pct = Math.round(projected * 100);
  const status = used >= 1 || pct > OVER ? "over" : pct < UNDER ? "under" : "on";
  let text;
  if (used >= 1) text = "limit reached";
  else if (status === "over") {
    const rate = (projected - used) / (1 - elapsed);
    text = rate > 0 ? `slow down · out in ${duration(((1 - used) / rate) * windowMs)}` : "slow down";
  } else if (status === "under") text = `speed up · ~${Math.max(0, 100 - pct)}% unused`;
  else text = `on pace · ~${pct}% by reset`;
  return { label: paceLabel(windowMs), status, projected: pct, elapsed: Math.round(elapsed * 100), text };
}
