'use strict';

// Forgetting Stop & Save: the sleep watch that saves a recording when the
// computer wakes, the elapsed time measured up to the moment of sleep, and
// interrupted meetings getting their length back from the transcript.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function load(file, name, context) {
  vm.createContext(context);
  vm.runInContext(`${fs.readFileSync(path.join(ROOT, 'js', file), 'utf8')}\n;globalThis.__module = ${name};`, context);
  return context.__module;
}

// A sleep watch driven by a fake clock and a manually fired interval.
function sleepWatchHarness() {
  const clock = { now: 1_000_000 };
  const timer = { tick: null, cleared: 0 };
  const watch = load('sleep-watch.js', 'SleepWatch', {
    Date: { now: () => clock.now },
    setInterval: callback => { timer.tick = callback; return 1; },
    clearInterval: () => { timer.cleared += 1; timer.tick = null; }
  });
  const advance = ms => { clock.now += ms; timer.tick?.(); };
  return { watch, clock, timer, advance };
}

test('normal heartbeats and a throttled background tab do not count as sleep', () => {
  const { watch, advance } = sleepWatchHarness();
  const wakes = [];
  watch.start(event => wakes.push(event));
  for (let i = 0; i < 100; i += 1) advance(watch.INTERVAL_MS);
  advance(70 * 1000); // a hidden tab's timer can be held back about a minute
  assert.deepStrictEqual(wakes, []);
});

test('a long gap is reported once, with the last moment the page was awake', () => {
  const { watch, clock, timer, advance } = sleepWatchHarness();
  const wakes = [];
  watch.start(event => wakes.push(event));
  advance(watch.INTERVAL_MS);
  const lastAwake = clock.now;
  advance(2 * 60 * 60 * 1000); // lid closed for two hours
  assert.strictEqual(wakes.length, 1);
  assert.strictEqual(wakes[0].sleptAt, lastAwake);
  assert.strictEqual(wakes[0].wokeAt, clock.now);
  assert.strictEqual(timer.tick, null, 'the watch stops after reporting');
});

test('stopping the watch (Stop & Save, discard) cancels it', () => {
  const { watch, timer } = sleepWatchHarness();
  watch.start(() => assert.fail('should not fire'));
  watch.stop();
  assert.strictEqual(timer.tick, null);
  assert.ok(timer.cleared >= 1);
});

test('elapsed time can be measured up to the moment of sleep, excluding pauses', () => {
  const recorder = load('recorder.js', 'Recorder', {});
  const start = Date.parse('2026-12-04T09:00:00Z');
  Object.assign(recorder, { startTime: start, pausedDuration: 5 * 60 * 1000, isPaused: false, pauseStart: null });

  const sleptAt = start + 50 * 60 * 1000;
  assert.strictEqual(recorder.getElapsedSeconds(sleptAt), 45 * 60);

  // Paused before the lid closed: the clock stays at the pause.
  Object.assign(recorder, { isPaused: true, pauseStart: start + 30 * 60 * 1000 });
  assert.strictEqual(recorder.getElapsedSeconds(sleptAt), 25 * 60);
});

function storageWith(meetings) {
  const storage = load('storage.js', 'Storage', { Utils: { uuid: () => 'u' } });
  const saved = [];
  storage._meetings = meetings;
  storage._saveMeetings = list => saved.push(list);
  return { storage, saved };
}

const transcript = (...times) => times.map(time => ({ time, speaker: 'Lan', text: `at ${time}` }));

test('a recording found at startup becomes interrupted with its length from the transcript', () => {
  const { storage, saved } = storageWith([
    { id: 'a', status: 'recording', duration: 0, transcript: transcript(5, 3000, 4583.4), sonioxUsage: null }
  ]);
  storage._recoverInterruptedRecordings();
  assert.strictEqual(saved.length, 1);
  assert.strictEqual(saved[0][0].status, 'interrupted');
  assert.strictEqual(saved[0][0].duration, 4584);
  assert.ok(saved[0][0].interruptedAt);
});

test('meetings already interrupted with 0 minutes get their length back; others are left alone', () => {
  const { storage, saved } = storageWith([
    { id: 'old', status: 'interrupted', duration: 0, transcript: transcript(10, 1830) },
    { id: 'ok', status: 'interrupted', duration: 900, transcript: transcript(10, 1830) },
    { id: 'empty', status: 'interrupted', duration: 0, transcript: [] },
    { id: 'done', status: 'completed', duration: 0, transcript: transcript(60) },
    { id: 'job', status: 'processing', duration: 0, transcript: transcript(60) }
  ]);
  storage._recoverInterruptedRecordings();
  const byId = Object.fromEntries(saved[0].map(meeting => [meeting.id, meeting]));
  assert.strictEqual(byId.old.duration, 1830);
  assert.strictEqual(byId.old.status, 'interrupted');
  assert.strictEqual(byId.ok.duration, 900);
  assert.strictEqual(byId.empty.duration, 0);
  assert.strictEqual(byId.done.duration, 0);
  assert.strictEqual(byId.job.status, 'processing');
});

test('nothing to recover means nothing is written', () => {
  const { storage, saved } = storageWith([
    { id: 'done', status: 'completed', duration: 600, transcript: transcript(5) },
    { id: 'ok', status: 'interrupted', duration: 900, transcript: transcript(5) }
  ]);
  storage._recoverInterruptedRecordings();
  assert.strictEqual(saved.length, 0);
});
