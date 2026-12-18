import assert from "node:assert/strict";
import test from "node:test";
import { createPaintLimit } from "../src/paint-limit.js";

test("fast effect frames paint at most once per interval and end on the newest frame", () => {
  let time = 0, frame = 0, timer = null;
  const painted = [];
  const request = createPaintLimit(() => painted.push([time, frame]), 100, {
    now: () => time,
    wait: (callback, delay) => { assert.equal(timer, null); timer = { callback, at: time + delay }; },
  });
  for (time = 0; time <= 400; time += 1) {
    if (timer && time >= timer.at) { const { callback } = timer; timer = null; callback(); }
    if (time % 40 === 0 && time <= 280) { frame += 1; request(); }
  }
  assert.deepEqual(painted, [[0, 1], [100, 3], [200, 5], [300, 8]]);
});

test("frames slower than the interval paint immediately", () => {
  let time = 0;
  const painted = [];
  const request = createPaintLimit(() => painted.push(time), 100, { now: () => time, wait: () => assert.fail("should not wait") });
  for (time = 0; time <= 1050; time += 350) request();
  assert.deepEqual(painted, [0, 350, 700, 1050]);
});
