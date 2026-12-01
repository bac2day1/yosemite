const test = require('node:test');
const assert = require('node:assert/strict');
const { groupOpenings } = require('../public/openings');

const night = (propertyCode, roomName, checkIn, extra = {}) => ({
  propertyCode,
  propertyName: { Y: 'Yosemite Valley Lodge', H: 'Housekeeping Camp', D: 'Curry Village' }[propertyCode],
  bookingUrl: `https://example.test/${propertyCode}`,
  roomName,
  checkIn,
  checkOut: checkIn,
  pricePerNight: 300,
  priceText: '$300.00',
  ...extra
});

const stay = { checkIn: '2027-04-14', checkOut: '2027-04-17' };

test('back-to-back nights of one accommodation become a single stay, and a gap starts another', () => {
  const result = groupOpenings([
    night('Y', 'King', '2027-04-14'), night('Y', 'King', '2027-04-15'), night('Y', 'King', '2027-04-16'),
    night('Y', 'Queen', '2027-04-14'), night('Y', 'Queen', '2027-04-16')
  ], { stay });

  const [lodge] = result.properties;
  const king = lodge.options.find(o => o.roomName === 'King');
  const queen = lodge.options.find(o => o.roomName === 'Queen');
  assert.deepEqual(king.stays.map(s => [s.checkIn, s.checkOut, s.nights.length, s.wholeStay]), [['2027-04-14', '2027-04-17', 3, true]]);
  assert.deepEqual(queen.stays.map(s => [s.checkIn, s.checkOut]), [['2027-04-14', '2027-04-15'], ['2027-04-16', '2027-04-17']]);
  assert.equal(result.stayCount, 3);
  assert.equal(result.wholeStayCount, 1);
});

test('different accommodations and properties are never merged, and whole-stay options lead', () => {
  const result = groupOpenings([
    night('H', 'Standard Unit', '2027-04-14', { pricePerNight: 144 }),
    night('Y', 'King', '2027-04-14'), night('Y', 'King', '2027-04-15'), night('Y', 'King', '2027-04-16'),
    night('Y', 'Queen', '2027-04-14', { pricePerNight: 280 }),
    night('D', 'Cabin', '2027-04-14')
  ], { stay, propertyOrder: ['H', 'Y', 'D'] });

  assert.deepEqual(result.properties.map(p => p.propertyCode), ['H', 'Y', 'D'], 'follows the watch’s property order');
  assert.deepEqual(result.properties[1].options.map(o => o.roomName), ['King', 'Queen'], 'the whole-stay option comes first');
  assert.equal(result.stayCount, 4);
});

test('a month boundary still counts as consecutive and the price range covers every night', () => {
  const result = groupOpenings([
    night('Y', 'King', '2027-04-30', { pricePerNight: 300 }),
    night('Y', 'King', '2027-05-01', { pricePerNight: 340.5 }),
    night('Y', 'King', '2027-05-01', { pricePerNight: 340.5 })
  ], { stay: { checkIn: '2027-04-30', checkOut: '2027-05-02' } });

  const [only] = result.properties[0].options[0].stays;
  assert.deepEqual([only.checkIn, only.checkOut, only.nights.length], ['2027-04-30', '2027-05-02', 2]);
  assert.deepEqual([only.priceLow, only.priceHigh], [300, 340.5]);
  assert.equal(only.wholeStay, true);
});

test('with several rooms needed, nights only merge when they serve the same rooms', () => {
  const servesByNight = { '2027-04-14': ['Family 1', 'Family 2'], '2027-04-15': ['Family 2'] };
  const result = groupOpenings(
    [night('Y', 'King', '2027-04-14'), night('Y', 'King', '2027-04-15')],
    { stay, servesFor: match => servesByNight[match.checkIn] }
  );

  const options = result.properties[0].options;
  assert.equal(options.length, 2);
  assert.deepEqual(options.map(o => o.serves).sort(), [['Family 1', 'Family 2'], ['Family 2']]);
  assert.ok(options.every(o => o.stays.length === 1 && o.stays[0].nights.length === 1));
});

test('no matches means no openings', () => {
  assert.deepEqual(groupOpenings([], { stay }), { properties: [], stayCount: 0, wholeStayCount: 0 });
});
