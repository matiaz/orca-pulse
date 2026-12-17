import assert from "node:assert/strict";
import test from "node:test";
import { paceOf } from "../src/worker/pace.mjs";

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const SESSION = 5 * HOUR;
const WEEK = 7 * 24 * HOUR;
const at = (msFromNow) => new Date(NOW + msFromNow).toISOString();

test("pace needs a reset time, a window length and a window that has not reset", () => {
  assert.equal(paceOf({ pct: 50, resetsAt: null }, SESSION, NOW), null);
  assert.equal(paceOf({ pct: 50, resetsAt: at(HOUR) }, null, NOW), null);
  assert.equal(paceOf({ pct: 50, resetsAt: at(-1) }, SESSION, NOW), null);
});

test("usage matching the elapsed time is on pace and projects close to 100%", () => {
  const pace = paceOf({ pct: 50, resetsAt: at(2.5 * HOUR) }, SESSION, NOW);
  assert.equal(pace.status, "on");
  assert.equal(pace.label, "Session pace");
  assert.equal(pace.elapsed, 50);
  assert.equal(pace.projected, 100);
  assert.match(pace.text, /on pace/);
});

test("burning faster than time says slow down and when the limit runs out", () => {
  const pace = paceOf({ pct: 80, resetsAt: at(2.5 * HOUR) }, SESSION, NOW);
  assert.equal(pace.status, "over");
  assert.ok(pace.projected > 100);
  assert.match(pace.text, /^slow down · out in (\d+h )?\d+m$/);
});

test("using less than time says speed up and how much would be left", () => {
  const pace = paceOf({ pct: 20, resetsAt: at(3.5 * 24 * HOUR) }, WEEK, NOW);
  assert.equal(pace.status, "under");
  assert.equal(pace.label, "Week pace");
  assert.ok(pace.projected < 80);
  assert.match(pace.text, /^speed up · ~\d+% unused$/);
});

test("the first minutes of a window are damped instead of extrapolated wildly", () => {
  const pace = paceOf({ pct: 3, resetsAt: at(SESSION - 6 * 60 * 1000) }, SESSION, NOW);
  assert.equal(pace.status, "on");
  assert.ok(pace.projected < 130);
});

test("a hot start is still flagged early", () => {
  const pace = paceOf({ pct: 40, resetsAt: at(SESSION - 15 * 60 * 1000) }, SESSION, NOW);
  assert.equal(pace.status, "over");
});

test("near the reset the projection converges on real usage", () => {
  const pace = paceOf({ pct: 60, resetsAt: at(60 * 1000) }, SESSION, NOW);
  assert.equal(pace.projected, 60);
  assert.equal(pace.status, "under");
});

test("a spent limit says it is reached", () => {
  const pace = paceOf({ pct: 100, resetsAt: at(HOUR) }, SESSION, NOW);
  assert.equal(pace.status, "over");
  assert.equal(pace.text, "limit reached");
});

test("past the first quarter the projection is plain linear", () => {
  const pace = paceOf({ pct: 10, resetsAt: at(3 * HOUR) }, SESSION, NOW);
  assert.equal(pace.projected, 25);
});
