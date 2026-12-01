const test = require('node:test');
const assert = require('node:assert/strict');
const { YosemiteScraper } = require('../src/scraper');

test('each search returns to the booking form before submitting its dates', async t => {
  const scraper = new YosemiteScraper();
  const submittedDates = [];
  const submittedAt = [];
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  let url = 'about:blank';
  let fields;
  let resultText = 'Search results';
  let invalidFields = [];
  let summaryDate;
  let summaryProperty = 'Yosemite Valley Lodge';
  let cards = [{ roomName: 'Standard King', priceText: '$297.06' }];
  const form = {
    locator(selector) {
      return {
        async selectOption(value) {
          assert.match(url, /\/Accommodations\//, 'the results page sort menu is not the booking form');
          fields[selector] = value;
        },
        async fill(value) { fields[selector] = value; },
        async press() {}
      };
    },
    async evaluate() { return invalidFields; },
    getByRole() {
      return {
        async click() {
          const dates = [fields['#box-widget_ArrivalDate'], fields['#box-widget_DepartureDate']];
          submittedDates.push(dates);
          submittedAt.push(time);
          const display = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
          summaryDate = dates.map(date => display.format(new Date(`${date.slice(6)}-${date.slice(0, 2)}-${date.slice(3, 5)}`))).join(' - ');
          url = 'https://reservations.ahlsmsworld.com/Yosemite/Plan-Your-Trip/Accommodation-Search/Results';
        }
      };
    }
  };
  const page = {
    async goto(landing) {
      url = landing;
      fields = {};
    },
    async waitForFunction() {
      return { jsonValue: async () => 'form' };
    },
    locator(selector) {
      if (selector === 'form') return { filter: () => form };
      return {
        async waitFor() {},
        async innerText() { return resultText; },
        async allTextContents() { return [summaryProperty, summaryDate, '2 Adults, 0 Children']; }
      };
    },
    async waitForTimeout(ms) { time += ms; },
    async evaluate() { return cards; }
  };
  const search = { propertyCode: 'Y', rooms: 1, adults: 2, children: 0 };

  await scraper.searchOnce(page, { ...search, checkIn: '2027-06-07', checkOut: '2027-06-08' });
  const second = await scraper.searchOnce(page, { ...search, checkIn: '2027-06-08', checkOut: '2027-06-09' });

  assert.deepEqual(submittedDates, [
    ['06/07/2027', '06/08/2027'],
    ['06/08/2027', '06/09/2027']
  ]);
  assert.equal(second[0].roomName, 'Standard King');
  assert.ok(submittedAt[1] - submittedAt[0] >= 5000, 'consecutive searches are at least five seconds apart');

  invalidFields = ['DepartureDate'];
  await assert.rejects(scraper.searchOnce(page, { ...search, checkIn: '2027-06-08', checkOut: '2027-06-09' }), /requested values: DepartureDate/);
  assert.equal(submittedDates.length, 2, 'a form with mismatched criteria must not be submitted');
  invalidFields = [];

  await assert.rejects(scraper.searchOnce(page, { ...search, adults: 1, checkIn: '2027-06-08', checkOut: '2027-06-09' }), /different property, date range, or guest count/);

  resultText = 'Action not allowed';
  await assert.rejects(
    scraper.searchOnce(page, { ...search, checkIn: '2027-06-08', checkOut: '2027-06-09' }),
    { code: 'SITE_REJECTED', message: /Availability is unknown/ }
  );

  resultText = 'Search results';
  summaryProperty = 'All Yosemite Lodging';
  cards = [
    { propertyName: 'Curry Village', roomName: 'Cabin with bath' },
    { propertyName: 'Housekeeping Camp', roomName: 'Standard Unit' },
    { propertyName: 'Tuolumne Meadows Lodge', roomName: 'Tent' }
  ];
  const all = await scraper.searchOnce(page, { ...search, propertyCode: '_ALLPROPS_', checkIn: '2027-06-08', checkOut: '2027-06-09' });
  assert.equal(fields['#box-widget_ProductSelection'], '_ALLPROPS_');
  assert.deepEqual(all.map(room => [room.propertyCode, room.roomName]), [['D', 'Cabin with bath'], ['H', 'Standard Unit']]);
  assert.match(all[1].bookingUrl, /Housekeeping-Camp$/);
});

test('April 14–16 sends exactly two all-lodging searches and keeps rooms under their properties', async () => {
  const scraper = new YosemiteScraper();
  scraper.ensureBrowser = async () => ({
    newContext: async () => ({ async addInitScript() {}, async close() {} })
  });
  scraper.createConfiguredPage = async () => ({});
  const searches = [];
  scraper.searchOnce = async (_page, search) => {
    searches.push(search);
    if (search.checkIn === '2027-04-15') throw new Error('Booking site declined the search');
    return [
      { propertyCode: 'Y', propertyName: 'Yosemite Valley Lodge', roomName: 'Standard King' },
      { propertyCode: 'D', propertyName: 'Curry Village', roomName: 'Heated Canvas Tent Cabin' },
      { propertyCode: 'H', propertyName: 'Housekeeping Camp', roomName: 'Standard Unit' }
    ];
  };
  const watch = {
    id: 'w1', checkIn: '2027-04-14', checkOut: '2027-04-16', matchMode: 'both',
    properties: ['D', 'Y', 'M', 'H'], excludeTents: true,
    roomSlots: [{ id: 'r1', adults: 2, children: 2, bookedNights: [] }]
  };
  const progress = [];

  const result = await scraper.checkWatch(watch, step => progress.push([step.step, step.totalSteps]));

  assert.deepEqual(searches.map(s => [s.propertyCode, s.checkIn, s.checkOut]), [
    ['_ALLPROPS_', '2027-04-14', '2027-04-15'],
    ['_ALLPROPS_', '2027-04-15', '2027-04-16']
  ]);
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.deepEqual(result.matches.map(match => [match.propertyCode, match.roomName]), [['Y', 'Standard King'], ['H', 'Standard Unit']]);
  assert.ok(result.matches.every(match => match.segmentKind === 'night'));
  const party = result.parties[0];
  assert.equal(party.segmentStatus.M['2027-04-14:2027-04-15'].status, 'sold_out');
  assert.equal(party.segmentStatus.D['2027-04-14:2027-04-15'].excludedCount, 1);
  assert.equal(party.segmentStatus.Y['2027-04-14:2027-04-15'].matchCount, 1);
  for (const code of watch.properties) {
    assert.equal(party.segmentStatus[code]['2027-04-15:2027-04-16'].status, 'error');
  }
  assert.equal(result.errors.length, 1);

  searches.length = 0;
  const singleProperty = await scraper.checkWatch({ ...watch, properties: ['Y'], checkOut: '2027-04-15' });
  assert.deepEqual(searches, [], 'the same night and guests are answered from the search just made');
  assert.deepEqual(singleProperty.matches.map(m => m.propertyCode), ['Y']);

  scraper.cache.clear();
  await scraper.checkWatch({ ...watch, properties: ['Y'], checkOut: '2027-04-15' });
  assert.deepEqual(searches.map(s => s.propertyCode), ['_ALLPROPS_']);
});

function scriptedScraper({ pacer, rooms = () => [] } = {}) {
  const scraper = new YosemiteScraper({ pacer });
  const created = { contexts: 0, closed: 0 };
  scraper.ensureBrowser = async () => ({
    newContext: async () => {
      created.contexts += 1;
      return { async addInitScript() {}, async close() { created.closed += 1; } };
    }
  });
  scraper.createConfiguredPage = async () => ({});
  scraper.searched = [];
  scraper.searchOnce = async (_page, search) => {
    scraper.searched.push(search.checkIn);
    return rooms(search);
  };
  return { scraper, created };
}

function fakePacer({ budget = Infinity, mode = 'fresh' } = {}) {
  const pacer = {
    left: budget,
    recorded: [],
    finished: 0,
    budgetLeft() { return pacer.left; },
    nextGapMs: () => 0,
    startRun: () => ({ id: 'run', mode }),
    record(entry) { pacer.recorded.push(entry); pacer.left -= 1; },
    finishRun() { pacer.finished += 1; }
  };
  return pacer;
}

test('a short budget searches the most-needed, longest-unchecked nights first and defers the rest without calling them failures', async () => {
  const pacer = fakePacer({ budget: 2 });
  const { scraper } = scriptedScraper({ pacer });
  const watch = {
    id: 'w1', checkIn: '2027-06-07', checkOut: '2027-06-10', properties: ['Y'],
    roomSlots: [
      { id: 'a', adults: 2, children: 2, bookedNights: ['2027-06-08'] },
      { id: 'b', adults: 2, children: 2, bookedNights: [] }
    ]
  };

  const result = await scraper.checkWatch(watch, null, { lastCheckedAt: { '2-2|2027-06-09': '2027-06-01T00:00:00Z' } });

  assert.deepEqual(scraper.searched, ['2027-06-07', '2027-06-09'], 'June 8 is needed by one room only, and June 9 was checked more recently than June 7');
  assert.equal(result.parties[0].segmentStatus.Y['2027-06-08:2027-06-09'].status, 'skipped');
  assert.equal(result.errors.length, 0);
  assert.equal(result.budgetStopped, true);
  assert.deepEqual(pacer.recorded.map(r => [r.outcome, r.night]), [['ok', '2027-06-07'], ['ok', '2027-06-09']]);
  assert.equal(pacer.finished, 1);
});

test('an empty budget at the start sends nothing and says so', async () => {
  const { scraper } = scriptedScraper({ pacer: fakePacer({ budget: 0 }) });
  await assert.rejects(scraper.checkWatch({ id: 'w1', checkIn: '2027-06-07', checkOut: '2027-06-08', properties: ['Y'], roomSlots: [{ id: 'a', adults: 2, children: 2, bookedNights: [] }] }), { code: 'BUDGET' });
  assert.deepEqual(scraper.searched, []);
});

test('every live search is reported to the pacer with how it ended', async () => {
  const pacer = fakePacer();
  const { scraper } = scriptedScraper({ pacer });
  scraper.searchOnce = async () => { throw Object.assign(new Error('Action not allowed'), { code: 'SITE_REJECTED' }); };
  const watch = { id: 'w1', checkIn: '2027-06-07', checkOut: '2027-06-09', properties: ['Y'], roomSlots: [{ id: 'a', adults: 2, children: 2, bookedNights: [] }] };

  await assert.rejects(scraper.checkWatch(watch), { code: 'SITE_REJECTED' });

  assert.deepEqual(pacer.recorded.map(r => r.outcome), ['declined'], 'the round stops at the first decline');
});

test('a reused browser session is kept between runs, a fresh one is closed each time', async () => {
  const watch = { id: 'w1', checkIn: '2027-06-07', checkOut: '2027-06-08', properties: ['Y'], roomSlots: [{ id: 'a', adults: 2, children: 2, bookedNights: [] }] };

  const warm = scriptedScraper({ pacer: fakePacer({ mode: 'warm' }) });
  await warm.scraper.checkWatch(watch);
  warm.scraper.cache.clear();
  await warm.scraper.checkWatch(watch);
  assert.equal(warm.created.contexts, 1);
  assert.equal(warm.created.closed, 0);

  const fresh = scriptedScraper({ pacer: fakePacer({ mode: 'fresh' }) });
  await fresh.scraper.checkWatch(watch);
  fresh.scraper.cache.clear();
  await fresh.scraper.checkWatch(watch);
  assert.equal(fresh.created.contexts, 2);
  assert.equal(fresh.created.closed, 2);
});
