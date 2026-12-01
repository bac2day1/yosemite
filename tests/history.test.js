const test = require('node:test');
const assert = require('node:assert/strict');
const { signatureOf, ensureEntry, applyCheck, markUnverified, carryForwardSkipped, prune, migrateOpenings } = require('../src/history');

const nextDay = iso => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
const watch = { id: 'w1', checkIn: '2027-06-07', checkOut: '2027-06-10', properties: ['Y', 'H'], roomSlots: [{ adults: 2, children: 2 }] };

const match = (night, roomName = 'King', code = 'Y') => ({
  key: `w1|2-2|${code}|${night}|${nextDay(night)}|${roomName}`,
  partyKey: '2-2', adults: 2, children: 2, propertyCode: code, propertyName: code, roomName,
  checkIn: night, checkOut: nextDay(night), pricePerNight: 300, priceText: '$300.00', bookingUrl: 'u'
});

function check(nights) {
  const segmentStatus = { Y: {} };
  const matches = [];
  for (const [night, outcome] of Object.entries(nights)) {
    const rooms = Array.isArray(outcome) ? outcome : [];
    segmentStatus.Y[`${night}:${nextDay(night)}`] = { checkIn: night, checkOut: nextDay(night), status: Array.isArray(outcome) ? (rooms.length ? 'available' : 'sold_out') : outcome };
    matches.push(...rooms.map(room => match(night, room)));
  }
  return { parties: [{ key: '2-2', segmentStatus }], matches };
}

const fresh = () => ensureEntry({}, watch);

test('a newly found opening is available and alerts once; seeing it again does not alert again', () => {
  const entry = fresh();
  assert.equal(applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T10:00:00Z').arrivals.length, 1);
  assert.equal(applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T10:10:00Z').arrivals.length, 0);
  const [record] = Object.values(entry.records);
  assert.equal(record.status, 'available');
  assert.equal(record.firstSeenAt, '2026-12-01T10:00:00Z');
  assert.equal(record.lastSeenAt, '2026-12-01T10:10:00Z');
});

test('nothing found leaves no records, so there is nothing to mistake for a sellout', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': [], '2027-06-08': [] }), '2026-12-01T10:00:00Z');
  assert.deepEqual(entry.records, {});
  assert.ok(entry.checked['2-2|2027-06-07'], 'but we do remember when the night was last verified');
});

test('a failed search makes an available opening unknown, never gone, and keeps when it was last seen', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T10:00:00Z');
  applyCheck(entry, check({ '2027-06-07': 'error' }), '2026-12-01T10:30:00Z');
  const [record] = Object.values(entry.records);
  assert.equal(record.status, 'unknown');
  assert.equal(record.lastSeenAt, '2026-12-01T10:00:00Z');
  assert.equal(record.unknownSince, '2026-12-01T10:30:00Z');
  assert.equal(entry.checked['2-2|2027-06-07'], '2026-12-01T10:00:00Z', 'a failure does not count as a verification');

  applyCheck(entry, check({ '2027-06-07': 'error' }), '2026-12-01T11:00:00Z');
  assert.equal(record.unknownSince, '2026-12-01T10:30:00Z', 'the first failure is the one we remember');
});

test('an opening is gone only after a successful search no longer lists it, and stays gone through later failures', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T10:00:00Z');
  applyCheck(entry, check({ '2027-06-07': 'error' }), '2026-12-01T10:30:00Z');
  applyCheck(entry, check({ '2027-06-07': [] }), '2026-12-01T11:00:00Z');
  const [record] = Object.values(entry.records);
  assert.equal(record.status, 'gone');
  assert.equal(record.goneAt, '2026-12-01T11:00:00Z');
  assert.equal(record.unknownSince, undefined);

  applyCheck(entry, check({ '2027-06-07': 'error' }), '2026-12-01T11:30:00Z');
  assert.equal(record.status, 'gone', 'a failure cannot bring it back or change when it went');
  assert.equal(record.goneAt, '2026-12-01T11:00:00Z');
});

test('a room that returns after being gone is an arrival again, but one that was merely unknown is not', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': ['King'], '2027-06-08': ['Queen'] }), '2026-12-01T10:00:00Z');
  applyCheck(entry, check({ '2027-06-07': [], '2027-06-08': 'error' }), '2026-12-01T10:30:00Z');

  const { arrivals } = applyCheck(entry, check({ '2027-06-07': ['King'], '2027-06-08': ['Queen'] }), '2026-12-01T11:00:00Z');

  assert.deepEqual(arrivals.map(r => r.roomName), ['King']);
  assert.ok(Object.values(entry.records).every(r => r.status === 'available' && !r.goneAt && !r.unknownSince));
});

test('skipped searches change nothing', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T10:00:00Z');
  applyCheck(entry, check({ '2027-06-07': 'skipped' }), '2026-12-01T10:30:00Z');
  assert.equal(Object.values(entry.records)[0].status, 'available');
});

test('a wholly failed check makes everything available unknown, and leaves gone ones alone', () => {
  const entry = fresh();
  applyCheck(entry, check({ '2027-06-07': ['King'], '2027-06-08': ['Queen'] }), '2026-12-01T10:00:00Z');
  applyCheck(entry, check({ '2027-06-08': [] }), '2026-12-01T10:10:00Z');
  markUnverified(entry, '2026-12-01T10:20:00Z');
  const statuses = Object.fromEntries(Object.values(entry.records).map(r => [r.roomName, r.status]));
  assert.deepEqual(statuses, { King: 'unknown', Queen: 'gone' });
});

test('changing what counts as an opening starts a fresh memory; booking a night does not', () => {
  const state = {};
  const entry = ensureEntry(state, watch);
  entry.records.x = { status: 'available' };
  assert.equal(ensureEntry(state, { ...watch, roomSlots: [{ adults: 2, children: 2, bookedNights: ['2027-06-07'] }] }), entry);
  assert.notEqual(ensureEntry(state, { ...watch, excludeTents: true }), entry);
  assert.notEqual(signatureOf(watch), signatureOf({ ...watch, checkOut: '2027-06-11' }));
});

test('skipped nights keep the answer from the last time they actually ran', () => {
  const before = check({ '2027-06-07': ['King'] });
  const result = check({ '2027-06-07': 'skipped' });
  carryForwardSkipped(before, result);
  assert.equal(result.parties[0].segmentStatus.Y['2027-06-07:2027-06-08'].status, 'available');
});

test('old nights and long-gone openings are forgotten', () => {
  const entry = fresh();
  const now = Date.parse('2027-06-08T20:00:00Z');
  Object.assign(entry.records, {
    past: { checkIn: '2027-06-06', status: 'available' },
    today: { checkIn: '2027-06-08', status: 'available' },
    longGone: { checkIn: '2027-06-09', status: 'gone', goneAt: '2027-06-01T00:00:00Z' },
    recentlyGone: { checkIn: '2027-06-09', status: 'gone', goneAt: '2027-06-08T10:00:00Z' }
  });
  prune(entry, now);
  assert.deepEqual(Object.keys(entry.records).sort(), ['recentlyGone', 'today']);
});

test('upgrading keeps what was already found without re-alerting, and notes when the last check failed', () => {
  const found = match('2027-06-07');
  const openings = migrateOpenings(
    { w1: { checkedAt: '2026-12-01T10:00:00Z', matches: [found, { ...found, key: 'old', checkIn: '2027-06-07', checkOut: '2027-06-11' }] }, w2: { checkedAt: '2026-12-01T10:00:00Z', matches: [match('2027-06-08')] } },
    { w2: { at: '2026-12-01T10:30:00Z' } }
  );
  assert.deepEqual(Object.keys(openings.w1.records), [found.key], 'multi-night results from the old design are dropped');
  assert.equal(openings.w1.records[found.key].status, 'available');
  assert.equal(Object.values(openings.w2.records)[0].status, 'unknown');

  const entry = ensureEntry({ openings }, watch);
  assert.equal(applyCheck(entry, check({ '2027-06-07': ['King'] }), '2026-12-01T11:00:00Z').arrivals.length, 0);
});
