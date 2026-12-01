const test = require('node:test');
const assert = require('node:assert/strict');
const { YosemiteScraper } = require('../src/scraper');
const { planWatch, planSearches } = require('../src/planner');

const nextDay = iso => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

const family = (adults, children, bookedNights = [], id = `r${adults}${children}`) => ({ id, adults, children, bookedNights });
const watchOf = (id, checkIn, checkOut, extra = {}) => ({
  id, name: id, checkIn, checkOut, properties: ['Y'], roomSlots: [family(2, 2)], ...extra
});

const KING = { propertyCode: 'Y', propertyName: 'Yosemite Valley Lodge', roomName: 'Standard King', priceText: '$297.00', pricePerNight: 297 };
const CABIN = { propertyCode: 'D', propertyName: 'Curry Village', roomName: 'Heated Canvas Tent Cabin', priceText: '$240.00', pricePerNight: 240 };
const UNIT = { propertyCode: 'H', propertyName: 'Housekeeping Camp', roomName: 'Standard Unit', priceText: '$144.00', pricePerNight: 144 };

function scripted(rooms = () => [KING, CABIN, UNIT]) {
  const scraper = new YosemiteScraper();
  scraper.ensureBrowser = async () => ({ newContext: async () => ({ async addInitScript() {}, async close() {} }) });
  scraper.createConfiguredPage = async () => ({});
  scraper.sent = [];
  scraper.searchOnce = async (_page, search) => {
    scraper.sent.push(`${search.checkIn}/${search.adults}a${search.children}k`);
    return rooms(search);
  };
  return scraper;
}

test('overlapping watches share one search per night and guest group, and the order favors nights more rooms need', () => {
  const jobs = [
    planWatch({ watch: watchOf('a', '2027-04-14', '2027-04-16') }),
    planWatch({ watch: watchOf('b', '2027-04-15', '2027-04-18', { roomSlots: [family(2, 2, [], 'x'), family(2, 2, [], 'y')] }) })
  ];

  const searches = planSearches(jobs);

  assert.deepEqual(searches.map(s => s.params.checkIn).sort(), ['2027-04-14', '2027-04-15', '2027-04-16', '2027-04-17']);
  const shared = searches.find(s => s.params.checkIn === '2027-04-15');
  assert.deepEqual([...shared.watchIds].sort(), ['a', 'b']);
  assert.equal(shared.needed, 3, 'one room from a, two from b');
  assert.equal(searches[0].params.checkIn, '2027-04-15', 'the night the most rooms need goes first');
});

test('different guest groups are separate searches, even for the same night', () => {
  const jobs = [
    planWatch({ watch: watchOf('a', '2027-04-14', '2027-04-15', { roomSlots: [family(2, 2)] }) }),
    planWatch({ watch: watchOf('b', '2027-04-14', '2027-04-15', { roomSlots: [family(2, 0)] }) })
  ];
  assert.equal(planSearches(jobs).length, 2);
});

test('a watch that is not due rides along on searches that exist but never creates one', () => {
  const searches = planSearches([
    planWatch({ watch: watchOf('due', '2027-04-14', '2027-04-16') }),
    planWatch({ watch: watchOf('later', '2027-04-15', '2027-04-18'), riding: true })
  ]);

  assert.deepEqual(searches.map(s => s.params.checkIn), ['2027-04-14', '2027-04-15']);
  assert.deepEqual([...searches.find(s => s.params.checkIn === '2027-04-15').watchIds].sort(), ['due', 'later']);
  assert.deepEqual([...searches.find(s => s.params.checkIn === '2027-04-14').watchIds], ['due']);
});

test('nights booked in every room are never searched, and a watch with all nights booked asks for nothing', () => {
  const booked = watchOf('a', '2027-04-14', '2027-04-17', { roomSlots: [family(2, 2, ['2027-04-15'])] });
  assert.deepEqual(planSearches([planWatch({ watch: booked })]).map(s => s.params.checkIn), ['2027-04-14', '2027-04-16']);
  const done = watchOf('b', '2027-04-14', '2027-04-15', { roomSlots: [family(2, 2, ['2027-04-14'])] });
  assert.deepEqual(planSearches([planWatch({ watch: done })]), []);
});

test('two watches for different properties and rules are served by one all-lodging search per night', async () => {
  const scraper = scripted();
  const valley = watchOf('valley', '2027-04-14', '2027-04-16', { properties: ['Y'] });
  const camp = watchOf('camp', '2027-04-14', '2027-04-16', { properties: ['D', 'H'], excludeTents: true });

  const { outcomes } = await scraper.checkWatches([{ watch: valley }, { watch: camp }]);

  assert.deepEqual(scraper.sent, ['2027-04-14/2a2k', '2027-04-15/2a2k'], 'two searches instead of four');
  const names = id => outcomes.get(id).result.matches.map(m => `${m.propertyCode}:${m.roomName}`);
  assert.deepEqual([...new Set(names('valley'))], ['Y:Standard King']);
  assert.deepEqual([...new Set(names('camp'))], ['H:Standard Unit'], 'the tent cabin is filtered out for this watch only');
  assert.equal(outcomes.get('camp').result.parties[0].segmentStatus.D['2027-04-14:2027-04-15'].excludedCount, 1);
  assert.ok(outcomes.get('valley').covered && outcomes.get('camp').covered);
});

test('a watch that rides along takes what was found for its shared nights and is told the rest was not checked', async () => {
  const scraper = scripted();
  const due = watchOf('due', '2027-04-14', '2027-04-16');
  const later = watchOf('later', '2027-04-15', '2027-04-18');

  const { outcomes } = await scraper.checkWatches([{ watch: due }, { watch: later, riding: true }]);

  assert.deepEqual(scraper.sent, ['2027-04-14/2a2k', '2027-04-15/2a2k'], 'the later watch asked for nothing extra');
  const ride = outcomes.get('later');
  assert.equal(ride.covered, false);
  const status = ride.result.parties[0].segmentStatus.Y;
  assert.equal(status['2027-04-15:2027-04-16'].status, 'available');
  assert.equal(status['2027-04-16:2027-04-17'].status, 'skipped');
  assert.equal(status['2027-04-17:2027-04-18'].status, 'skipped');
  assert.deepEqual(ride.result.matches.map(m => m.checkIn), ['2027-04-15']);
});

test('a riding watch with nothing in common is left completely alone', async () => {
  const scraper = scripted();
  const { outcomes } = await scraper.checkWatches([
    { watch: watchOf('due', '2027-04-14', '2027-04-15') },
    { watch: watchOf('elsewhere', '2027-06-01', '2027-06-03'), riding: true }
  ]);
  assert.deepEqual(outcomes.get('elsewhere'), { untouched: true });
  assert.deepEqual(scraper.sent, ['2027-04-14/2a2k']);
});

test('a decline fails every watch that needed that search, and the rest of the round stops', async () => {
  const scraper = scripted();
  scraper.searchOnce = async (_page, search) => {
    scraper.sent.push(search.checkIn);
    throw Object.assign(new Error('Action not allowed'), { code: 'SITE_REJECTED' });
  };

  const { outcomes, rejected } = await scraper.checkWatches([
    { watch: watchOf('a', '2027-04-14', '2027-04-16') },
    { watch: watchOf('b', '2027-04-14', '2027-04-16') }
  ]);

  assert.equal(scraper.sent.length, 1);
  assert.equal(rejected, true);
  assert.equal(outcomes.get('a').error.code, 'SITE_REJECTED');
  assert.equal(outcomes.get('b').error.code, 'SITE_REJECTED');
});

test('a short budget defers searches for every watch at once and still reports what it did answer', async () => {
  const scraper = scripted();
  let left = 1;
  scraper.pacer = {
    budgetLeft: () => left,
    nextGapMs: () => 0,
    startRun: () => ({ mode: 'fresh' }),
    record: () => { left -= 1; },
    finishRun() {}
  };

  const { outcomes } = await scraper.checkWatches([
    { watch: watchOf('a', '2027-04-14', '2027-04-16') },
    { watch: watchOf('b', '2027-04-15', '2027-04-17') }
  ]);

  assert.deepEqual(scraper.sent, ['2027-04-15/2a2k'], 'the night both watches need is the one worth spending the last search on');
  for (const id of ['a', 'b']) {
    assert.equal(outcomes.get(id).covered, false);
    assert.equal(outcomes.get(id).result.budgetStopped, true);
  }
  assert.equal(outcomes.get('a').result.parties[0].segmentStatus.Y['2027-04-14:2027-04-15'].status, 'skipped');
});

test('a watch with no supported property fails on its own without stopping the others', async () => {
  const scraper = scripted();
  const { outcomes } = await scraper.checkWatches([
    { watch: watchOf('bad', '2027-04-14', '2027-04-15', { properties: ['nowhere'] }) },
    { watch: watchOf('good', '2027-04-14', '2027-04-15') }
  ]);
  assert.match(outcomes.get('bad').error.message, /No supported lodging properties/);
  assert.ok(outcomes.get('good').result);
});
