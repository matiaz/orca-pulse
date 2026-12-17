import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { git as realGit } from "../src/lib/exec.mjs";
import { createGit } from "../src/sources/git.mjs";
import { createWorktrees, parseWorktreeList } from "../src/sources/worktrees.mjs";

async function tmp() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orca-pulse-wt-")));
}

async function setup() {
  const base = await tmp();
  const home = await tmp();
  const env = { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const dir = path.join(base, "repo");
  await fs.mkdir(dir);
  const git = (cwd, args, opts) => realGit(cwd, args, { ...opts, env: { ...opts?.env, ...env } });
  const run = async (cwd, ...args) => {
    const result = await git(cwd, args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  await run(dir, "init", "-b", "main");
  await run(dir, "config", "user.name", "Test");
  await run(dir, "config", "user.email", "test@example.com");
  await run(dir, "config", "commit.gpgsign", "false");
  await fs.writeFile(path.join(dir, "a.txt"), "a\n");
  await run(dir, "add", "a.txt");
  await run(dir, "commit", "-m", "init");
  const linked = path.join(base, "feature");
  await run(dir, "worktree", "add", "-b", "feature", linked);
  const status = createGit({ git, gh: async () => ({ code: 1, stdout: "", stderr: "offline" }), claude: async () => assert.fail("no claude") });
  const source = createWorktrees({ git, inspect: (cwd) => status.inspect(cwd) });
  source.setRepo(dir);
  return { base, dir, linked, git, run, source };
}

const byName = (snapshot, name) => snapshot.items.find((item) => item.name === name);

test("parseWorktreeList reads branches, detached heads, locks and missing folders", () => {
  const raw = [
    "worktree /r", "HEAD aaa", "branch refs/heads/main", "",
    "worktree /w1", "HEAD bbb", "detached", "",
    "worktree /w2", "HEAD ccc", "branch refs/heads/b2", "locked keep me", "",
    "worktree /w3", "HEAD ddd", "branch refs/heads/b3", "prunable gitdir file points to non-existent location", "",
  ].join("\0");
  assert.deepEqual(parseWorktreeList(raw), [
    { path: "/r", head: "aaa", branch: "main", bare: false, locked: false, prunable: false },
    { path: "/w1", head: "bbb", branch: null, bare: false, locked: false, prunable: false },
    { path: "/w2", head: "ccc", branch: "b2", bare: false, locked: true, prunable: false },
    { path: "/w3", head: "ddd", branch: "b3", bare: false, locked: false, prunable: true },
  ]);
});

test("lists the repo's worktrees with created and modified times and uncommitted changes", async () => {
  const { dir, linked, source } = await setup();
  await fs.writeFile(path.join(linked, "new.txt"), "x\n");
  await source.sync(true);
  const snapshot = source.snapshot();
  assert.equal(snapshot.visible, true);
  assert.equal(snapshot.items.length, 2);
  const main = byName(snapshot, "repo");
  const feature = byName(snapshot, "feature");
  assert.equal(snapshot.repo, "repo");
  assert.deepEqual([main.path, main.branch, main.main, main.current, main.changed], [dir, "main", true, true, 0]);
  assert.deepEqual([feature.path, feature.branch, feature.main, feature.current, feature.changed], [linked, "feature", false, false, 1]);
  for (const item of [main, feature]) {
    assert.equal(typeof item.createdAt, "number");
    assert.equal(typeof item.modifiedAt, "number");
    assert.ok(Math.abs(item.modifiedAt - Date.now()) < 120000);
  }
});

test("no repo means nothing to show", async () => {
  const source = createWorktrees({ git: async () => assert.fail("no git"), inspect: async () => null });
  await source.sync(true);
  assert.deepEqual(source.snapshot().items, []);
  assert.equal(source.snapshot().visible, false);
});

test("remove deletes a clean worktree folder and keeps its branch", async () => {
  const { dir, linked, run, source } = await setup();
  await source.sync(true);
  assert.deepEqual(await source.remove(linked, { force: false }), { removed: true });
  await assert.rejects(fs.stat(linked), { code: "ENOENT" });
  assert.match(await run(dir, "branch", "--list", "feature"), /feature/);
  assert.deepEqual(source.snapshot().items.map((item) => item.name), ["repo"]);
});

test("remove refuses uncommitted changes until forced", async () => {
  const { linked, source } = await setup();
  await source.sync(true);
  await fs.writeFile(path.join(linked, "a.txt"), "changed\n");
  await assert.rejects(source.remove(linked, { force: false }), (error) => error.code === "dirty" && /uncommitted/.test(error.message));
  await fs.stat(linked);
  assert.deepEqual(await source.remove(linked, { force: true }), { removed: true });
  await assert.rejects(fs.stat(linked), { code: "ENOENT" });
});

test("remove refuses the main worktree, the one you are in, locked ones and unknown paths", async () => {
  const { base, dir, linked, run, source } = await setup();
  const locked = path.join(base, "locked");
  await run(dir, "worktree", "add", "-b", "locked", locked);
  await run(dir, "worktree", "lock", locked);
  source.setRepo(linked);
  await source.sync(true);
  assert.equal(source.snapshot().repo, "repo");
  await assert.rejects(source.remove(dir, { force: true }), /main worktree/);
  await assert.rejects(source.remove(linked, { force: true }), /you are in/);
  await assert.rejects(source.remove(locked, { force: true }), /locked/);
  await assert.rejects(source.remove(path.join(base, "nope"), { force: true }), (error) => error.code === "invalid_params");
  for (const target of [dir, linked, locked]) await fs.stat(target);
});

test("remove clears a worktree whose folder is already gone", async () => {
  const { linked, source } = await setup();
  await fs.rm(linked, { recursive: true, force: true });
  await source.sync(true);
  assert.equal(byName(source.snapshot(), "feature").prunable, true);
  assert.deepEqual(await source.remove(linked, { force: false }), { removed: true });
  assert.deepEqual(source.snapshot().items.map((item) => item.name), ["repo"]);
});

test("sync waits between automatic refreshes", async () => {
  let clock = 0;
  let lists = 0;
  const git = async (_cwd, args) => {
    if (args[0] === "worktree") lists++;
    return { code: 0, stdout: args[0] === "worktree" ? "worktree /r\0HEAD aaa\0branch refs/heads/main\0\0" : "", stderr: "" };
  };
  const source = createWorktrees({ git, inspect: async () => ({ changed: 0, activity: 0 }), now: () => clock, everyMs: 1000 });
  source.setRepo("/r");
  await source.sync(false);
  await source.sync(false);
  assert.equal(lists, 1);
  clock = 1500;
  await source.sync(false);
  assert.equal(lists, 2);
  await source.sync(true);
  assert.equal(lists, 3);
});
