import fs from "node:fs/promises";
import path from "node:path";
import { clean } from "../lib/sanitize.mjs";

const EVERY_MS = 20 * 1000;
const MAX_WORKTREES = 50;
const INSPECT_AT_ONCE = 4;
const REMOVE_TIMEOUT_MS = 60 * 1000;
const SHA = /^[0-9a-f]{7,64}$/;

function problem(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorLine(text) {
  const lines = String(text ?? "").trim().split("\n").filter(Boolean);
  const reason = lines.find((line) => /^(fatal|error): /.test(line)) ?? lines.at(-1) ?? "command failed";
  return clean(reason.replace(/^(fatal|error): /, ""));
}

export function parseWorktreeList(raw) {
  const items = [];
  let item = null;
  for (const line of String(raw ?? "").split("\0")) {
    if (!line) {
      if (item) items.push(item);
      item = null;
      continue;
    }
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? "" : line.slice(space + 1);
    if (key === "worktree") {
      if (item) items.push(item);
      item = { path: value, head: null, branch: null, bare: false, locked: false, prunable: false };
    } else if (!item) {
      continue;
    } else if (key === "HEAD") {
      item.head = value;
    } else if (key === "branch") {
      item.branch = value.replace(/^refs\/heads\//, "");
    } else if (key === "bare") {
      item.bare = true;
    } else if (key === "locked") {
      item.locked = true;
    } else if (key === "prunable") {
      item.prunable = true;
    }
  }
  if (item) items.push(item);
  return items.filter((entry) => path.isAbsolute(entry.path));
}

async function birth(file) {
  try {
    const info = await fs.stat(file);
    return info.birthtimeMs > 0 ? Math.round(info.birthtimeMs) : null;
  } catch {
    return null;
  }
}

async function adminDirs(commonDir) {
  const found = new Map();
  let names = [];
  try {
    names = await fs.readdir(path.join(commonDir, "worktrees"));
  } catch {
    return found;
  }
  await Promise.all(
    names.slice(0, MAX_WORKTREES * 2).map(async (name) => {
      const admin = path.join(commonDir, "worktrees", name);
      try {
        const target = (await fs.readFile(path.join(admin, "gitdir"), "utf8")).trim();
        if (path.isAbsolute(target)) found.set(path.resolve(path.dirname(target)), admin);
      } catch {}
    }),
  );
  return found;
}

async function inBatches(items, size, work) {
  const results = [];
  for (let at = 0; at < items.length; at += size) {
    results.push(...(await Promise.all(items.slice(at, at + size).map(work))));
  }
  return results;
}

export function createWorktrees({ git, inspect, now = Date.now, everyMs = EVERY_MS } = {}) {
  let repo = null;
  let items = [];
  let more = 0;
  let error = null;
  let busy = null;
  let updatedAt = null;
  let loadedAt = -Infinity;
  let pending = null;
  let generation = 0;

  async function out(cwd, args, opts) {
    const result = await git(cwd, args, opts);
    if (result.code !== 0) throw new Error(errorLine(result.stderr || result.stdout));
    return result.stdout;
  }

  async function commitTimes(cwd, heads) {
    const shas = [...new Set(heads.filter((head) => SHA.test(head ?? "")))];
    const times = new Map();
    if (!shas.length) return times;
    try {
      const text = await out(cwd, ["show", "-s", "--format=%H %ct", ...shas]);
      for (const line of text.split("\n")) {
        const [sha, seconds] = line.trim().split(" ");
        if (sha && /^\d+$/.test(seconds ?? "")) times.set(sha, Number(seconds) * 1000);
      }
    } catch {}
    return times;
  }

  async function load(target, gen) {
    try {
      const listed = parseWorktreeList(await out(target, ["worktree", "list", "--porcelain", "-z"])).filter((entry) => !entry.bare);
      const common = path.resolve(target, (await out(target, ["rev-parse", "--git-common-dir"])).trim());
      const admins = await adminDirs(common);
      const kept = listed.slice(0, MAX_WORKTREES);
      const times = await commitTimes(target, kept.map((entry) => entry.head));
      const here = path.resolve(target);
      const detailed = await inBatches(kept, INSPECT_AT_ONCE, async (entry) => {
        const resolved = path.resolve(entry.path);
        const main = listed[0] === entry;
        const status = entry.prunable ? null : await inspect(entry.path);
        const committed = times.get(entry.head) ?? null;
        const changedAt = status?.activity > 0 ? Math.round(status.activity) : null;
        const modifiedAt = committed || changedAt ? Math.max(committed ?? 0, changedAt ?? 0) : null;
        const createdAt = main ? await birth(common) : admins.has(resolved) ? await birth(admins.get(resolved)) : null;
        return {
          ...entry,
          main,
          current: resolved === here,
          changed: entry.prunable ? 0 : status ? status.changed : null,
          createdAt,
          modifiedAt,
        };
      });
      if (gen !== generation) return;
      const [first, ...rest] = detailed;
      rest.sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));
      items = first ? [first, ...rest] : [];
      more = Math.max(0, listed.length - kept.length);
      error = null;
      updatedAt = new Date(now()).toISOString();
    } catch (failure) {
      if (gen !== generation) return;
      items = [];
      more = 0;
      error = clean(failure?.message ?? failure) || "could not list worktrees";
    }
  }

  function sync(force = false) {
    if (!repo) {
      items = [];
      more = 0;
      error = null;
      return Promise.resolve();
    }
    if (pending) return pending;
    if (!force && now() - loadedAt < everyMs) return Promise.resolve();
    loadedAt = now();
    const gen = generation;
    pending = load(repo, gen).finally(() => {
      pending = null;
    });
    return pending;
  }

  function find(target) {
    if (typeof target !== "string") return null;
    return items.find((item) => item.path === target || clean(item.path, 1000) === target) ?? null;
  }

  return {
    setRepo(value) {
      const next = typeof value === "string" && path.isAbsolute(value) ? path.resolve(value) : null;
      if (next === repo) return;
      generation++;
      repo = next;
      items = [];
      more = 0;
      error = null;
      updatedAt = null;
      loadedAt = -Infinity;
      pending = null;
    },

    sync,

    snapshot() {
      return {
        visible: Boolean(repo),
        repo: repo ? clean(path.basename(items.find((item) => item.main)?.path ?? repo)) : null,
        items: items.map((item) => ({
          path: clean(item.path, 1000),
          name: clean(path.basename(item.path)),
          branch: item.branch ? clean(item.branch, 255) : null,
          head: item.head ? clean(item.head.slice(0, 7), 7) : null,
          main: item.main,
          current: item.current,
          locked: item.locked,
          prunable: item.prunable,
          changed: item.changed,
          createdAt: item.createdAt,
          modifiedAt: item.modifiedAt,
        })),
        more,
        busy: busy ? clean(busy, 1000) : null,
        error,
        updatedAt,
      };
    },

    async remove(target, { force = false } = {}) {
      if (busy) throw problem("another worktree is being removed", "busy");
      const item = find(target);
      if (!item || !repo) throw problem("unknown worktree", "invalid_params");
      if (item.main) throw problem("the main worktree cannot be removed");
      if (item.current) throw problem("this is the worktree you are in: switch to another workspace first");
      if (item.locked) throw problem("this worktree is locked: unlock it with git worktree unlock first");
      const cwd = repo;
      const gen = generation;
      busy = item.path;
      try {
        if (!item.prunable && !force) {
          const status = await inspect(item.path);
          if (!status || status.changed > 0) throw problem("this worktree has uncommitted changes: confirm again to discard them", "dirty");
        }
        await out(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), item.path], { timeoutMs: REMOVE_TIMEOUT_MS });
      } finally {
        busy = null;
      }
      if (gen === generation) {
        await pending?.catch(() => {});
        await sync(true);
      }
      return { removed: true };
    },
  };
}
