/**
 * Turns one-night search results into openings a person can read at a glance:
 * grouped by property, then accommodation, with consecutive nights joined into a single stay.
 * Shared by the dashboard (browser) and the tests (Node).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.YosemiteOpenings = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const addDay = iso => {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };

  /** Consecutive nights become one stay; a gap starts a new one. */
  function toStays(option, stay) {
    const nights = [...option.nights.keys()].sort();
    const stays = [];
    let from = 0;
    for (let i = 1; i <= nights.length; i++) {
      if (i < nights.length && addDay(nights[i - 1]) === nights[i]) continue;
      const run = nights.slice(from, i);
      from = i;
      const found = run.map(n => option.nights.get(n));
      const prices = found.map(m => m.pricePerNight).filter(Number.isFinite);
      const stamps = key => found.map(m => m[key]).filter(Boolean).sort();
      stays.push({
        checkIn: run[0],
        checkOut: addDay(run[run.length - 1]),
        nights: run,
        wholeStay: run[0] === stay.checkIn && addDay(run[run.length - 1]) === stay.checkOut,
        priceLow: prices.length ? Math.min(...prices) : null,
        priceHigh: prices.length ? Math.max(...prices) : null,
        priceText: found[0].priceText || '',
        firstSeenAt: stamps('firstSeenAt')[0] || null,
        seenAt: stamps('lastSeenAt').pop() || null,
        unknownSince: stamps('unknownSince')[0] || null,
        goneAt: stamps('goneAt').pop() || null
      });
    }
    return stays.sort((a, b) => b.nights.length - a.nights.length || a.checkIn.localeCompare(b.checkIn));
  }

  /**
   * @param matches  one-night matches ({ propertyCode, propertyName, roomName, checkIn, pricePerNight, ... })
   * @param options  { stay: { checkIn, checkOut }, propertyOrder: [codes], servesFor(match) -> [room labels] }
   */
  function groupOpenings(matches, { stay, propertyOrder = [], servesFor = () => [] }) {
    const bySpot = new Map();
    for (const match of matches) {
      const serves = servesFor(match);
      const key = JSON.stringify([match.propertyCode, match.roomName, match.partyKey || '', serves]);
      if (!bySpot.has(key)) bySpot.set(key, { match, serves, nights: new Map() });
      bySpot.get(key).nights.set(match.checkIn, match);
    }

    const properties = new Map();
    for (const spot of bySpot.values()) {
      const { match } = spot;
      const stays = toStays(spot, stay);
      const option = {
        roomName: match.roomName,
        partyKey: match.partyKey || '',
        serves: spot.serves,
        stays
      };
      if (!properties.has(match.propertyCode)) {
        properties.set(match.propertyCode, {
          propertyCode: match.propertyCode,
          propertyName: match.propertyName,
          bookingUrl: match.bookingUrl,
          options: []
        });
      }
      properties.get(match.propertyCode).options.push(option);
    }

    const lowest = option => Math.min(...option.stays.map(s => s.priceLow ?? Infinity));
    const longest = option => option.stays[0].nights.length;
    const order = code => {
      const at = propertyOrder.indexOf(code);
      return at === -1 ? propertyOrder.length : at;
    };

    const list = [...properties.values()].sort((a, b) => order(a.propertyCode) - order(b.propertyCode) || a.propertyName.localeCompare(b.propertyName));
    for (const property of list) {
      property.options.sort((a, b) =>
        Number(b.stays.some(s => s.wholeStay)) - Number(a.stays.some(s => s.wholeStay))
        || longest(b) - longest(a)
        || lowest(a) - lowest(b)
        || a.roomName.localeCompare(b.roomName));
    }

    const stays = list.flatMap(p => p.options.flatMap(o => o.stays));
    return {
      properties: list,
      stayCount: stays.length,
      wholeStayCount: stays.filter(s => s.wholeStay).length
    };
  }

  return { groupOpenings, addDay };
});
