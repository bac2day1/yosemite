const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RequestLog, analyze, insights, HOUR_MS } = require('../src/request-log');
const { Pacer, MIN_BUDGET, MIN_GAP_MS } = require('../src/pacer');

function makePacer({ start = Date.UTC(2026, 11, 1), random = () => 0.5 } = {}) {
  const clock = { now: start };
  const state = {};
  const log = new RequestLog();
  const pacer = new Pacer({ getState: () => state, log, now: () => clock.now, random });
  /** Sends `outcomes` as one run, `gapMs` apart. */
  const run = (outcomes, gapMs = 6000) => {
    pacer.startRun();
    for (const outcome of outcomes) {
      pacer.record({ outcome, startedAt: clock.now, night: '2027-06-07' });
      clock.now += gapMs;
    }
    pacer.finishRun();
  };
  return { pacer, log, state, clock, run };
}

test('every search is logged with the conditions it was sent under', () => {
  const { log, run, clock } = makePacer();
  run(['ok', 'declined']);
  assert.deepEqual(log.entries.map(e => [e.outcome, e.pos, e.last60, e.gapMs]), [['ok', 1, 0, null], ['declined', 2, 1, 6000]]);
  assert.equal(log.entries[1].mode, 'fresh');
  assert.equal(log.entries[1].spacing, 5000);
  assert.equal(clock.now - log.entries[0].t, 12000);
});

test('the log survives a restart and keeps only the most recent entries', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yos-log-')), 'requests.jsonl');
  const log = new RequestLog({ file, max: 5 });
  for (let t = 1; t <= 8; t++) log.add({ t, outcome: 'ok' });
  fs.appendFileSync(file, '{"torn');
  const reloaded = new RequestLog({ file, max: 5 });
  assert.deepEqual(reloaded.entries.map(e => e.t), [4, 5, 6, 7, 8]);
});

test('the hourly budget counts the searches in the last hour and says when it frees up', () => {
  const { pacer, run, clock, state } = makePacer();
  state.pacing = { budgetPerHour: 3 };
  run(['ok', 'ok', 'ok']);
  assert.equal(pacer.budgetLeft(), 0);
  const firstSentAt = pacer.log.entries[0].t;
  assert.equal(pacer.budgetResumeAt(), firstSentAt + HOUR_MS);
  clock.now = firstSentAt + HOUR_MS + 1;
  assert.equal(pacer.budgetLeft(), 1, 'the oldest search has aged out of the hour');
});

test('a decline at a real volume cuts the budget to 60% of what was sent; one at a trickle does not', () => {
  const busy = makePacer();
  busy.run(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok']); // 10 in the hour
  busy.run(['declined']);
  assert.equal(busy.state.pacing.budgetPerHour, 6, '60% of the 11 searches sent');
  assert.equal(busy.state.pacing.okStreak, 0);

  const quiet = makePacer();
  quiet.run(['declined']);
  assert.equal(quiet.state.pacing.budgetPerHour, 30, 'a decline when we barely asked says rate is not the cause');
});

test('the budget never drops below the floor and spacing widens only when a decline follows another search', () => {
  const { pacer, run, state } = makePacer();
  run(Array(MIN_BUDGET + 2).fill('ok'));
  run(['ok', 'declined']);
  assert.equal(state.pacing.gapMs, 7500, 'declined mid-run: 5000 x 1.5');
  for (let i = 0; i < 6; i++) run(['ok', 'declined']);
  assert.ok(pacer.settings.budgetPerHour >= MIN_BUDGET);
});

test('a streak of accepted searches earns budget back and tightens the spacing', () => {
  const { run, state } = makePacer();
  run(Array(8).fill('ok'));
  assert.equal(state.pacing.budgetPerHour, 32);
  assert.equal(state.pacing.gapMs, 4500);
  for (let i = 0; i < 6; i++) run(Array(8).fill('ok'));
  assert.ok(state.pacing.gapMs >= MIN_GAP_MS);
});

test('spacing is varied around the setting', () => {
  assert.equal(makePacer({ random: () => 0 }).pacer.nextGapMs(), 4000);
  assert.equal(makePacer({ random: () => 1 }).pacer.nextGapMs(), 6000);
});

test('runs declined from their first search at a trickle flip the browser-session style, and any success resets the count', () => {
  const { pacer, run, state, clock } = makePacer();
  const idle = () => { clock.now += 2 * HOUR_MS; };
  for (let i = 0; i < 3; i++) { run(['declined']); idle(); }
  assert.equal(pacer.mode, 'fresh');
  run(['ok']);
  idle();
  assert.equal(state.pacing.declinedRuns, 0);
  for (let i = 0; i < 4; i++) { run(['declined']); idle(); }
  assert.equal(pacer.mode, 'warm');
  assert.ok(state.pacing.modeSince);
  for (let i = 0; i < 4; i++) { run(['declined']); idle(); }
  assert.equal(pacer.mode, 'fresh', 'it keeps alternating while the declines continue');
});

test('declines while we were sending plenty are blamed on volume, so the browser style is left alone', () => {
  const { pacer, run, state } = makePacer();
  run(Array(6).fill('ok'));
  for (let i = 0; i < 6; i++) run(['declined']);
  assert.equal(pacer.mode, 'fresh');
  assert.equal(state.pacing.declinedRuns, 0);
});

test('offline pages and timeouts are logged but teach the pacer nothing', () => {
  const { run, state } = makePacer();
  run(['offline', 'timeout', 'error']);
  assert.equal(state.pacing.budgetPerHour, 30);
  assert.equal(state.pacing.gapMs, 5000);
});

test('analysis shows how often searches are declined at each volume, position, spacing and session style', () => {
  const entries = [];
  const add = (n, outcome, extra) => { for (let i = 0; i < n; i++) entries.push({ t: entries.length * 1000, outcome, pos: 1, last60: 1, gapMs: 600000, mode: 'fresh', ...extra }); };
  add(8, 'ok', { last60: 1 });
  add(1, 'declined', { last60: 1 });
  add(2, 'ok', { last60: 15, pos: 3, gapMs: 3000 });
  add(8, 'declined', { last60: 15, pos: 3, gapMs: 3000 });
  add(3, 'offline', {});

  const a = analyze(entries, entries.length * 1000);

  assert.equal(a.total, 22);
  assert.equal(a.ok, 10);
  assert.equal(a.declined, 9);
  assert.equal(a.okRate, 10 / 19, 'offline pages are not counted as answers');
  assert.equal(a.currentDeclineStreak, 8, 'the trailing offline pages say nothing either way');
  assert.equal(a.longestDeclineStreak, 8);
  const rate = label => a.byRate.find(b => b.label === label);
  assert.equal(rate('0–2 per hour').rate, 1 / 9);
  assert.equal(rate('11–20 per hour').rate, 0.8);
  assert.equal(a.byPosition[0].n, 9);
  assert.equal(a.byPosition[2].declined, 8);
  assert.equal(a.byGap.find(b => b.label === 'under 5s').rate, 0.8);
  assert.equal(a.timeline.length, 22);
});

test('insights only claim what the numbers support', () => {
  assert.match(insights(analyze([{ t: 1, outcome: 'ok' }], 1000))[0], /Still learning/);

  const entries = [];
  const add = (n, outcome, extra) => { for (let i = 0; i < n; i++) entries.push({ t: entries.length, outcome, pos: 1, last60: 1, gapMs: 600000, mode: 'fresh', ...extra }); };
  add(9, 'ok', { last60: 1 });
  add(1, 'declined', { last60: 1 });
  add(2, 'ok', { last60: 12 });
  add(8, 'declined', { last60: 12 });
  const lines = insights(analyze(entries, 1000));
  assert.ok(lines.some(line => /Volume matters/.test(line)), lines.join(' | '));
  assert.ok(lines.some(line => /declines in a row/.test(line)));

  const flat = [];
  for (let i = 0; i < 40; i++) flat.push({ t: i, outcome: i % 2 ? 'declined' : 'ok', pos: 1, last60: i < 20 ? 1 : 12, gapMs: 600000, mode: 'fresh' });
  assert.ok(insights(analyze(flat, 1000)).some(line => /doesn’t seem to matter/.test(line)));
});
