/**
 * Plans the searches for every active watch together, so Yosemite is asked as little as possible.
 *
 * One search to the booking site is "All Yosemite Lodging, one night, one group of guests".
 * Everything a watch cares about beyond that (which property, which room types, price, bath rules)
 * is teased out of the answer afterwards, so:
 *   - two watches that need the same night for the same guests share one search
 *   - a watch for one property is served by the all-lodging search another watch already needs
 *   - a watch that isn't due yet "rides along": it takes what the due watches' searches already
 *     found for its nights, at no extra cost, but never causes a search of its own
 *
 * A wider date range can't stand in for single nights (it only lists rooms free every night),
 * and a smaller party's search can't stand in for a bigger party's (we can't tell from the
 * answer which rooms still fit), so nights and guest groups stay separate searches.
 */
const { PROPERTIES } = require('./config');
const { buildDateSegments, groupRoomParties, bookedInAllRooms } = require('./filter');

const ALL_LODGING = { code: '_ALLPROPS_', name: 'All Yosemite Lodging' };

function searchKey({ checkIn, checkOut, rooms, adults, children }) {
  return [checkIn, checkOut, rooms, adults, children].join('|');
}

function paramsFor(party, segment) {
  return { propertyCode: ALL_LODGING.code, checkIn: segment.checkIn, checkOut: segment.checkOut, rooms: 1, adults: party.adults, children: party.children };
}

/** What one watch needs: the nights to search for each group of guests, and the properties it shows. */
function planWatch(entry) {
  const { watch } = entry;
  const properties = (watch.properties || []).map(code => PROPERTIES[code]).filter(Boolean);
  const plans = groupRoomParties(watch.roomSlots).map(party => ({
    party,
    segments: buildDateSegments(watch.checkIn, watch.checkOut, bookedInAllRooms(party.slots))
  }));
  return { entry, watch, properties, plans, riding: Boolean(entry.riding), lastChecked: entry.hints?.lastCheckedAt || {} };
}

/**
 * The distinct searches worth sending, most valuable first: nights needed by the most rooms
 * (nights booked in every room are already gone), then whichever was verified longest ago.
 * Only watches that are due create searches; riders just join the ones that exist.
 */
function planSearches(jobs) {
  const searches = new Map();

  for (const job of jobs.filter(j => !j.riding)) {
    for (const { party, segments } of job.plans) {
      for (const segment of segments) {
        const params = paramsFor(party, segment);
        const key = searchKey(params);
        if (!searches.has(key)) {
          searches.set(key, { key, params, segment, needed: 0, checked: null, watchIds: new Set(), multiParty: false });
        }
        const search = searches.get(key);
        const last = job.lastChecked[`${party.key}|${segment.checkIn}`] || '';
        search.needed += party.slots.filter(slot => !(slot.bookedNights || []).includes(segment.checkIn)).length;
        search.checked = search.checked === null || last < search.checked ? last : search.checked;
        search.watchIds.add(job.watch.id);
        if (job.plans.length > 1) search.multiParty = true;
      }
    }
  }

  for (const job of jobs.filter(j => j.riding)) {
    for (const { party, segments } of job.plans) {
      for (const segment of segments) searches.get(searchKey(paramsFor(party, segment)))?.watchIds.add(job.watch.id);
    }
  }

  return [...searches.values()].sort((a, b) =>
    b.needed - a.needed
    || a.checked.localeCompare(b.checked)
    || a.params.checkIn.localeCompare(b.params.checkIn));
}

module.exports = { ALL_LODGING, searchKey, paramsFor, planWatch, planSearches };
