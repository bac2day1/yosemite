/**
 * Pure room filtering & date-range helpers for Yosemite Valley lodging.
 * Ensures canvas tents, tent cabins, and cabins without private baths
 * are strictly excluded when configured.
 */

const TENT_PATTERNS = [
  /\bcanvas\b/i,
  /\btent\b/i,
  /\btent\s+cabin\b/i
];

const NO_BATH_PATTERNS = [
  /\bwithout\s+bath\b/i,
  /\bno\s+bath\b/i,
  /\bshared\s+bath\b/i
];

/**
 * Decide whether a scraped room passes the watch's room-type and price filters.
 * Note: Housekeeping Camp ('H') is its own dedicated property and is never
 * rejected by tent/bath filters when explicitly selected in the watch.
 */
function roomMatchesWatch(room, watch) {
  const title = String(room.roomName || '');
  const desc = String(room.description || '');
  const propCode = String(room.propertyCode || '');
  const combined = `${title} ${desc}`;

  if (propCode !== 'H') {
    if (watch.excludeTents) {
      if (TENT_PATTERNS.some(re => re.test(title)) || /\bcanvas\s+tent\b/i.test(combined)) {
        return { matched: false, reason: 'Excluded tent / canvas cabin' };
      }
    }

    if (watch.requirePrivateBath) {
      if (NO_BATH_PATTERNS.some(re => re.test(title))) {
        return { matched: false, reason: 'Excluded room without private bath' };
      }
      // At Curry Village, explicitly ensure wooden cabins specify "with Bath" or are Stoneman hotel rooms
      if (propCode === 'D') {
        const isStoneman = /\bstoneman\b/i.test(title);
        const isCabinWithBath = /\bcabin\s+with\s+bath\b/i.test(title);
        if (!isStoneman && !isCabinWithBath) {
          return { matched: false, reason: 'Excluded non-bath Curry Village unit' };
        }
      }
    }
  }

  if (watch.maxPricePerNight && typeof room.pricePerNight === 'number' && room.pricePerNight > watch.maxPricePerNight) {
    return { matched: false, reason: `Above $${watch.maxPricePerNight}/night cap` };
  }

  return { matched: true, reason: null };
}

/** Search each unbooked night separately; checkout is not a night. */
function buildDateSegments(checkIn, checkOut, bookedNights = []) {
  const booked = new Set(bookedNights);
  return nightsOf(checkIn, checkOut).filter(night => !booked.has(night)).map(night => ({
    kind: 'night',
    label: `Night of ${formatShortDate(night)}`,
    checkIn: night,
    checkOut: addDays(night, 1),
    nights: 1
  }));
}

function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function toUsDate(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${m}/${d}/${y}`;
}

function formatShortDate(isoDate) {
  const d = new Date(isoDate + 'T00:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function parsePrice(priceText) {
  if (!priceText) return null;
  const cleaned = String(priceText).replace(/[^0-9.]/g, '');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

// ---------- Rooms needed ----------
// Every needed room has its own guests and its own booked nights. Rooms with the same guests share one search.

function nightsOf(checkIn, checkOut) {
  const out = [];
  for (let n = checkIn; n < checkOut; n = addDays(n, 1)) out.push(n);
  return out;
}

function partyKey(slot) {
  return `${slot.adults}-${slot.children}`;
}

/** Groups rooms by their guests so identical rooms are searched once, not once per room. */
function groupRoomParties(roomSlots) {
  const groups = new Map();
  for (const slot of roomSlots || []) {
    const key = partyKey(slot);
    if (!groups.has(key)) groups.set(key, { key, adults: slot.adults, children: slot.children, slots: [] });
    groups.get(key).slots.push(slot);
  }
  return [...groups.values()];
}

/** Nights that every one of these rooms has already booked, so they need no more searching. */
function bookedInAllRooms(slots) {
  if (!slots || slots.length === 0) return [];
  return (slots[0].bookedNights || []).filter(n => slots.every(s => (s.bookedNights || []).includes(n)));
}

function roomsFullyBooked(roomSlots, checkIn, checkOut) {
  const total = nightsOf(checkIn, checkOut).length;
  return roomSlots.length > 0 && roomSlots.every(s => (s.bookedNights || []).length >= total);
}

/** The rooms an opening could still serve: same guests, and none of its nights booked yet. */
function roomsForMatch(roomSlots, match) {
  const nights = match.segmentKind === 'night' ? [match.checkIn] : nightsOf(match.checkIn, match.checkOut);
  return (roomSlots || []).filter(s => {
    if (match.adults !== undefined && (s.adults !== match.adults || s.children !== match.children)) return false;
    return nights.every(n => !(s.bookedNights || []).includes(n));
  });
}

// Text Yosemite's reservation site shows instead of the search form during maintenance.
const OUTAGE_PATTERN = 'currently offline for maintenance|temporarily (?:offline|unavailable)|ERR:\\s*SCHM';

/** Returns the site's error code (or "maintenance") when the page is an outage notice, otherwise null. */
function detectSiteOutage(pageText) {
  const text = String(pageText || '');
  if (!new RegExp(OUTAGE_PATTERN, 'i').test(text)) return null;
  const code = text.match(/ERR:\s*([A-Z0-9]+)/i);
  return code ? code[1].toUpperCase() : 'maintenance';
}

module.exports = {
  roomMatchesWatch,
  buildDateSegments,
  addDays,
  toUsDate,
  formatShortDate,
  parsePrice,
  nightsOf,
  partyKey,
  groupRoomParties,
  bookedInAllRooms,
  roomsFullyBooked,
  roomsForMatch,
  OUTAGE_PATTERN,
  detectSiteOutage
};
