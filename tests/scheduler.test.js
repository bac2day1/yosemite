const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'yos-sched-'));
const { WatchScheduler } = require('../src/scheduler');
const { YosemiteScraper } = require('../src/scraper');
const { loadState } = require('../src/config');

const watch = {
  id: 'w1',
  name: 'Test watch',
  enabled: true,
  checkIn: '2027-06-07',
  checkOut: '2027-06-11',
  intervalMinutes: 10,
  roomSlots: [{ id: 'r1', label: 'Family 1', adults: 2, children: 2, bookedNights: [] }]
};

function makeScheduler(scraper, { pacer = null } = {}) {
  const events = [];
  const state = { watchResults: {}, watchErrors: {}, openings: {}, alertHistory: [] };
  const alerts = { ntfyEnabled: false, desktopEnabled: false, browserEnabled: true, soundEnabled: false };
  const scheduler = new WatchScheduler({
    scraper,
    getConfig: () => ({ alerts, watches: [watch] }),
    getState: () => state,
    broadcast: (type, data) => events.push({ type, data }),
    pacer
  });
  return { scheduler, events, state };
}

/**
 * Stands in for the scraper's batch API with one function per watch: it returns that watch's result,
 * or throws for a failure. Watches that ride along are untouched, as they are when nothing overlaps.
 */
function perWatch(fn) {
  return {
    async checkWatches(entries, onProgress) {
      const outcomes = new Map();
      let rejected = false;
      for (const { watch: w, riding } of entries) {
        if (riding) { outcomes.set(w.id, { untouched: true }); continue; }
        try {
          outcomes.set(w.id, { result: await fn(w, onProgress), covered: true });
        } catch (error) {
          if (error.code === 'SITE_REJECTED') rejected = true;
          outcomes.set(w.id, { error });
        }
      }
      return { outcomes, rejected, answered: [...outcomes.values()].some(o => o.result) };
    }
  };
}
const nextDay = iso => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

const match = (night, roomName = 'Standard King') => ({
  key: `w1|2-2|Y|${night}|${nextDay(night)}|${roomName}`,
  propertyCode: 'Y',
  propertyName: 'Yosemite Valley Lodge',
  roomName,
  segmentKind: 'night',
  segmentLabel: `Night of ${night}`,
  bookingUrl: 'https://example.test/book',
  partyKey: '2-2',
  adults: 2,
  children: 2,
  checkIn: night,
  checkOut: nextDay(night),
  pricePerNight: 297.06,
  priceText: '$297.06'
});

/** What the scraper hands back: per searched night, the rooms found, or 'error' / 'skipped'. */
function resultFor(nights) {
  const segmentStatus = { Y: {} };
  const matches = [];
  for (const [night, outcome] of Object.entries(nights)) {
    const rooms = Array.isArray(outcome) ? outcome : [];
    segmentStatus.Y[`${night}:${nextDay(night)}`] = {
      kind: 'night',
      checkIn: night,
      checkOut: nextDay(night),
      status: Array.isArray(outcome) ? (rooms.length ? 'available' : 'sold_out') : outcome,
      matchCount: rooms.length,
      rooms: []
    };
    for (const room of rooms) matches.push(match(night, room));
  }
  return {
    watchId: 'w1',
    checkedAt: new Date().toISOString(),
    parties: [{ key: '2-2', segments: Object.keys(nights).map(checkIn => ({ checkIn })), segmentStatus }],
    matches,
    errors: []
  };
}

test('a successful check streams progress, the result, and an alert to live clients', async () => {
  const scraper = perWatch(async (_w, onProgress) => {
    onProgress({ step: 1, totalSteps: 1, propertyName: 'Yosemite Valley Lodge', segmentLabel: 'Night of Jun 7', watchIds: ['w1'] });
    return resultFor({ '2027-06-07': ['Standard King'] });
  });
  const { scheduler, events, state } = makeScheduler(scraper);
  scheduler.enqueueWatch('w1');
  await new Promise(resolve => setTimeout(resolve, 100));

  const types = events.map(e => e.type);
  assert.ok(types.includes('alert'), 'an alert is broadcast for the new opening');
  const result = events.find(e => e.type === 'watchResult');
  assert.equal(result.data.newMatchesCount, 1);
  assert.equal(result.data.result.matches.length, 1);
  assert.equal(Object.values(result.data.openings.records)[0].status, 'available');
  assert.equal(events.filter(e => e.type === 'progress').at(-1).data, null, 'progress is cleared when the check ends');
  assert.equal(state.alertHistory.length, 1);
});

test('an opening moves through found, couldn’t re-check, gone, and back, alerting only when it newly appears', async () => {
  const script = [
    () => resultFor({ '2027-06-07': ['Standard King'], '2027-06-08': [] }),
    () => { throw new Error('Yosemite is offline'); },
    () => resultFor({ '2027-06-07': [], '2027-06-08': [] }),
    () => resultFor({ '2027-06-07': ['Standard King'], '2027-06-08': [] })
  ];
  const scraper = perWatch(async () => script.shift()());
  const { scheduler, events, state } = makeScheduler(scraper);
  const record = () => Object.values(state.openings.w1.records)[0];
  const alerts = () => events.filter(e => e.type === 'alert').length;
  const run = async () => { scheduler.queue.push('w1'); await scheduler.processQueue(); };

  await run();
  assert.equal(record().status, 'available', 'found');
  assert.equal(alerts(), 1);
  assert.equal(Object.keys(state.openings.w1.records).length, 1, 'the night with nothing found has no record');
  const seenAt = record().lastSeenAt;

  await run();
  assert.equal(record().status, 'unknown', 'a failed check must not look like it sold out');
  assert.equal(record().lastSeenAt, seenAt, 'the time it was last confirmed is kept');
  assert.ok(record().unknownSince);
  assert.equal(events.find(e => e.type === 'watchError').data.openings.records[record().key].status, 'unknown');

  await run();
  assert.equal(record().status, 'gone', 'a successful check that no longer lists it means it is gone');
  assert.ok(record().goneAt);
  assert.equal(alerts(), 1, 'going away is not an alert');

  await run();
  assert.equal(record().status, 'available', 'listed again');
  assert.equal(alerts(), 2, 'a room that comes back is worth another alert');
});

test('a partly failed check only marks the failed night unknown, and skipped nights keep their answer', async () => {
  const script = [
    () => resultFor({ '2027-06-07': ['Standard King'], '2027-06-08': ['Standard Queen'], '2027-06-09': ['Bunk Room'] }),
    () => resultFor({ '2027-06-07': 'error', '2027-06-08': ['Standard Queen'], '2027-06-09': 'skipped' })
  ];
  const scraper = perWatch(async () => script.shift()());
  const { scheduler, state } = makeScheduler(scraper);
  const statusOf = room => Object.values(state.openings.w1.records).find(r => r.roomName === room).status;

  scheduler.queue.push('w1');
  await scheduler.processQueue();
  scheduler.queue.push('w1');
  await scheduler.processQueue();

  assert.equal(statusOf('Standard King'), 'unknown');
  assert.equal(statusOf('Standard Queen'), 'available');
  assert.equal(statusOf('Bunk Room'), 'available', 'a night that was not searched is left as it was');
});

test('when the hourly budget is spent nothing starts, and a run that sent nothing is not a failure', async () => {
  let started = 0;
  const scraper = perWatch(async () => { started += 1; throw Object.assign(new Error('budget'), { code: 'BUDGET' }); });
  const pacer = { budgetLeft: () => 0, budgetResumeAt: () => Date.now() + 1000 };
  const held = makeScheduler(scraper, { pacer });
  held.scheduler.queue.push('w1');
  await held.scheduler.processQueue();
  assert.equal(started, 0);
  assert.equal(held.scheduler.queue.length, 1, 'the watch waits its turn');

  const open = makeScheduler(scraper, { pacer: { budgetLeft: () => 3, budgetResumeAt: () => Date.now() + 120000 } });
  open.scheduler.queue.push('w1');
  await open.scheduler.processQueue();
  assert.equal(started, 1);
  assert.ok(!open.events.some(e => e.type === 'watchError'), 'a budget pause is not an error');
  assert.ok(open.scheduler.nextRunAt.w1 > Date.now());
});

test('a failed check is broadcast as a watchError instead of staying silent', async () => {
  const scraper = perWatch(async () => { throw new Error('Yosemite is offline'); });
  const { scheduler, events } = makeScheduler(scraper);
  scheduler.enqueueWatch('w1');
  await new Promise(resolve => setTimeout(resolve, 100));

  const failure = events.find(e => e.type === 'watchError');
  assert.ok(failure);
  assert.match(failure.data.message, /offline/);
});

test('the first rejection stops the round, keeps previous results, and leaves earlier openings as couldn’t re-check', async () => {
  const scraper = new YosemiteScraper();
  scraper.ensureBrowser = async () => ({
    newContext: async () => ({ async addInitScript() {}, async close() {} })
  });
  scraper.createConfiguredPage = async () => ({});
  let requests = 0;
  scraper.searchOnce = async () => {
    requests += 1;
    throw Object.assign(new Error('Action not allowed'), { code: 'SITE_REJECTED' });
  };
  const { scheduler, events, state } = makeScheduler(scraper);
  const previous = resultFor({ '2027-06-07': ['Standard King'] });
  state.watchResults.w1 = previous;
  state.openings.w1 = {
    signature: null,
    checked: {},
    records: { [previous.matches[0].key]: { ...previous.matches[0], status: 'available', firstSeenAt: previous.checkedAt, lastSeenAt: previous.checkedAt } }
  };
  scheduler.getConfig = () => ({ watches: [{ ...watch, properties: ['Y'] }] });
  scheduler.queue.push(watch.id);

  await scheduler.processQueue();

  assert.equal(requests, 1);
  assert.match(state.watchErrors.w1.message, /Availability is unknown/);
  assert.equal(state.watchResults.w1, previous);
  assert.equal(Object.values(state.openings.w1.records)[0].status, 'unknown');
  assert.equal(events.find(e => e.type === 'watchError').data.code, 'SITE_REJECTED');
  assert.ok(!events.some(e => e.type === 'watchResult' || e.type === 'alert'));
});

test('a persisted site cooldown holds scheduled and manual work, and one round backs off once however many watches it held', async t => {
  const hour = 60 * 60 * 1000;
  let now = Date.UTC(2026, 11, 1);
  t.mock.method(Date, 'now', () => now);
  const first = { ...watch, intervalMinutes: 60 };
  const second = { ...watch, id: 'w2' };
  const rounds = [];
  let accepted = false;
  const scraper = {
    async checkWatches(entries) {
      rounds.push(entries.filter(e => !e.riding).map(e => e.watch.id));
      const outcomes = new Map();
      for (const { watch: w } of entries) {
        outcomes.set(w.id, accepted
          ? { result: resultFor({ '2027-06-07': [] }), covered: true }
          : { error: Object.assign(new Error('Action not allowed'), { code: 'SITE_REJECTED' }) });
      }
      return { outcomes, rejected: !accepted, answered: accepted };
    }
  };
  const { scheduler } = makeScheduler(scraper);
  const config = () => ({ watches: [first, second] });
  scheduler.getConfig = config;
  scheduler.queue.push(first.id);
  await scheduler.processQueue();
  const firstUntil = now + hour;
  assert.equal(scheduler.getRuntimeStatus().siteCooldownUntil, firstUntil);

  const restored = loadState();
  const restarted = new WatchScheduler({ scraper, getConfig: config, getState: () => restored, broadcast() {} });
  restarted.syncSchedules();
  now += 5 * 60 * 1000;
  restarted.tick();
  restarted.enqueueWatch(second.id, { priority: true });
  await restarted.processQueue();
  assert.deepEqual(rounds, [['w1']], 'nothing is sent while the cooldown holds, scheduled or manual');
  assert.equal(restarted.getRuntimeStatus().siteCooldownUntil, firstUntil);

  now = firstUntil;
  await restarted.processQueue();
  assert.deepEqual(rounds, [['w1'], ['w1', 'w2']], 'both held watches go out together in one round');
  assert.equal(restarted.getRuntimeStatus().siteCooldownUntil, now + 2 * hour, 'two rejected watches still double the cooldown only once');

  now += 2 * hour;
  accepted = true;
  restarted.enqueueWatch(first.id, { start: false });
  restarted.enqueueWatch(second.id, { start: false });
  await restarted.processQueue();
  assert.equal(rounds.length, 3);
  assert.equal(restarted.getRuntimeStatus().siteCooldownUntil, 0);
});
test('a later rejection keeps confirmed openings and leaves unsearched nights unknown', async () => {
  const scraper = new YosemiteScraper();
  scraper.ensureBrowser = async () => ({
    newContext: async () => ({ async addInitScript() {}, async close() {} })
  });
  scraper.createConfiguredPage = async () => ({});
  const searched = [];
  scraper.searchOnce = async (_page, { checkIn }) => {
    searched.push(checkIn);
    if (searched.length > 1) throw Object.assign(new Error('Action not allowed'), { code: 'SITE_REJECTED' });
    return [{ propertyCode: 'Y', propertyName: 'Yosemite Valley Lodge', roomName: 'Standard King' }];
  };
  const { scheduler, events, state } = makeScheduler(scraper);
  const config = scheduler.getConfig();
  scheduler.getConfig = () => ({ ...config, watches: [{ ...watch, properties: ['Y'] }] });
  scheduler.queue.push(watch.id);

  await scheduler.processQueue();

  assert.deepEqual(searched, ['2027-06-07', '2027-06-08']);
  const result = state.watchResults.w1;
  assert.equal(result.matches.length, 1);
  assert.equal(result.parties[0].segmentStatus.Y['2027-06-09:2027-06-10'].status, 'error');
  assert.equal(events.find(e => e.type === 'watchResult').data.siteCooldownUntil, state.siteCooldown.until);
  assert.equal(state.alertHistory[0].matchCount, 1);
  assert.equal(Object.values(state.openings.w1.records).filter(r => r.status === 'available').length, 1);
});

function twoWatchScheduler(scraper, watches) {
  const events = [];
  const state = { watchResults: {}, watchErrors: {}, openings: {}, alertHistory: [] };
  const alerts = { ntfyEnabled: false, desktopEnabled: false, browserEnabled: true, soundEnabled: false };
  const scheduler = new WatchScheduler({
    scraper,
    getConfig: () => ({ alerts, watches }),
    getState: () => state,
    broadcast: (type, data) => events.push({ type, data })
  });
  return { scheduler, events, state };
}

test('every watch that is due in the same tick goes out in one round, with the others riding along', async () => {
  const rounds = [];
  const scraper = {
    async checkWatches(entries) {
      rounds.push(entries.map(e => `${e.watch.id}${e.riding ? ' (rides)' : ''}`));
      return { outcomes: new Map(entries.map(e => [e.watch.id, { untouched: true }])), rejected: false, answered: false };
    }
  };
  const watches = ['a', 'b', 'c'].map(id => ({ ...watch, id, name: id }));
  const { scheduler } = twoWatchScheduler(scraper, watches);
  scheduler.syncSchedules();
  scheduler.nextRunAt.a = 0;
  scheduler.nextRunAt.b = 0;
  scheduler.nextRunAt.c = Date.now() + 60 * 60 * 1000;

  scheduler.tick();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.deepEqual(rounds, [['a', 'b', 'c (rides)']]);
});

test('a watch that rode along is rescheduled only when the round covered everything it needs', async () => {
  const scraper = {
    async checkWatches(entries) {
      const outcomes = new Map();
      for (const { watch: w } of entries) outcomes.set(w.id, { result: resultFor({ '2027-06-07': [] }), covered: w.id === 'full' });
      return { outcomes, rejected: false, answered: true };
    }
  };
  const watches = ['due', 'full', 'partial'].map(id => ({ ...watch, id, name: id }));
  const { scheduler } = twoWatchScheduler(scraper, watches);
  const hour = 10 * 60 * 1000;
  const soon = Date.now() + 2 * 60 * 1000;
  Object.assign(scheduler.nextRunAt, { due: 0, full: soon, partial: soon });

  scheduler.queue.push('due');
  await scheduler.processQueue();

  assert.ok(scheduler.nextRunAt.due > Date.now() + hour * 0.85, 'the due watch is rescheduled');
  assert.ok(scheduler.nextRunAt.full > Date.now() + hour * 0.85, 'a rider that was fully served does not need its own round');
  assert.equal(scheduler.nextRunAt.partial, soon, 'a rider with nights still unchecked keeps its own schedule');
});

test('a shared opening reaches every watch that wants it, and each watch remembers it on its own', async () => {
  const scraper = new YosemiteScraper();
  scraper.ensureBrowser = async () => ({ newContext: async () => ({ async addInitScript() {}, async close() {} }) });
  scraper.createConfiguredPage = async () => ({});
  const sent = [];
  scraper.searchOnce = async (_page, { checkIn }) => {
    sent.push(checkIn);
    return [{ propertyCode: 'Y', propertyName: 'Yosemite Valley Lodge', roomName: 'Standard King', priceText: '$297.00' }];
  };
  const a = { ...watch, id: 'a', name: 'a', properties: ['Y'], checkIn: '2027-06-07', checkOut: '2027-06-09' };
  const b = { ...watch, id: 'b', name: 'b', properties: ['Y'], checkIn: '2027-06-08', checkOut: '2027-06-10' };
  const { scheduler, events, state } = twoWatchScheduler(scraper, [a, b]);
  scheduler.queue.push('a', 'b');

  await scheduler.processQueue();

  assert.deepEqual(sent.sort(), ['2027-06-07', '2027-06-08', '2027-06-09'], 'three searches for four needed nights');
  const sharedNight = records => Object.values(records).filter(r => r.checkIn === '2027-06-08');
  assert.equal(sharedNight(state.openings.a.records).length, 1);
  assert.equal(sharedNight(state.openings.b.records).length, 1);
  assert.equal(events.filter(e => e.type === 'watchResult').length, 2);
  assert.equal(events.filter(e => e.type === 'alert').length, 2, 'each watch alerts for its own openings');
  const progress = events.filter(e => e.type === 'progress' && e.data && e.data.watchIds);
  assert.ok(progress.some(e => e.data.watchIds.length === 2), 'the progress banner shows the shared search serving both');
});