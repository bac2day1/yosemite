/**
 * Remembers every opening a watch has found, so a failed check can never erase what was seen.
 *
 * Each opening (one room type, one property, one night) is always in exactly one state:
 *   available - the latest successful search listed it
 *   unknown   - it was available, but searches since then failed, so we can't say either way
 *   gone      - a successful search no longer listed it (most likely booked by someone else)
 * A night with no records at all is the fourth state: nothing found.
 */
const { addDays } = require('./filter');

const GONE_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 400;

/** Changing anything that decides what counts as an opening starts a fresh memory. */
function signatureOf(watch) {
  return JSON.stringify([
    watch.checkIn,
    watch.checkOut,
    [...(watch.properties || [])].sort(),
    Boolean(watch.excludeTents),
    Boolean(watch.requirePrivateBath),
    watch.maxPricePerNight || null,
    (watch.roomSlots || []).map(room => `${room.adults}-${room.children}`).sort()
  ]);
}

function ensureEntry(state, watch) {
  state.openings = state.openings || {};
  const signature = signatureOf(watch);
  let entry = state.openings[watch.id];
  if (!entry || (entry.signature && entry.signature !== signature)) {
    entry = { signature, records: {}, checked: {} };
    state.openings[watch.id] = entry;
  } else if (!entry.signature) {
    entry.signature = signature; // adopted from an older save
  }
  return entry;
}

function toRecord(match, before, nowIso) {
  const record = {
    key: match.key,
    partyKey: match.partyKey,
    adults: match.adults,
    children: match.children,
    propertyCode: match.propertyCode,
    propertyName: match.propertyName,
    roomName: match.roomName,
    checkIn: match.checkIn,
    checkOut: match.checkOut,
    segmentKind: 'night',
    pricePerNight: match.pricePerNight,
    priceText: match.priceText,
    bookingUrl: match.bookingUrl,
    status: 'available',
    firstSeenAt: before?.firstSeenAt || nowIso,
    lastSeenAt: nowIso
  };
  return record;
}

/** For each searched night of a party: did a search actually answer, fail, or never run? */
function nightOutcomes(party) {
  const outcomes = new Map();
  for (const byNight of Object.values(party.segmentStatus || {})) {
    for (const seg of Object.values(byNight)) {
      const outcome = seg.status === 'error' ? 'failed' : seg.status === 'skipped' ? 'skipped' : 'verified';
      outcomes.set(seg.checkIn, outcomes.get(seg.checkIn) === 'verified' ? 'verified' : outcome);
    }
  }
  return outcomes;
}

/**
 * Folds one finished check into the memory.
 * Returns the openings worth an alert: brand new ones, and ones that came back after being gone.
 */
function applyCheck(entry, result, nowIso) {
  const arrivals = [];
  for (const party of result.parties || []) {
    for (const [night, outcome] of nightOutcomes(party)) {
      if (outcome === 'skipped') continue;
      const mine = Object.values(entry.records).filter(r => r.partyKey === party.key && r.checkIn === night);

      if (outcome === 'failed') {
        for (const record of mine) {
          if (record.status === 'available') {
            record.status = 'unknown';
            record.unknownSince = nowIso;
          }
        }
        continue;
      }

      entry.checked[`${party.key}|${night}`] = nowIso;
      const listed = new Set();
      for (const match of (result.matches || []).filter(m => m.partyKey === party.key && m.checkIn === night)) {
        listed.add(match.key);
        const before = entry.records[match.key];
        const record = toRecord(match, before, nowIso);
        entry.records[match.key] = record;
        if (!before || before.status === 'gone') arrivals.push(record);
      }
      for (const record of mine) {
        if (!listed.has(record.key) && record.status !== 'gone') {
          record.status = 'gone';
          record.goneAt = nowIso;
          delete record.unknownSince;
        }
      }
    }
  }
  return { arrivals };
}

/** A whole check failed: nothing on the books can be confirmed any more. */
function markUnverified(entry, nowIso) {
  for (const record of Object.values(entry.records)) {
    if (record.status === 'available') {
      record.status = 'unknown';
      record.unknownSince = nowIso;
    }
  }
}

/** Searches that were skipped keep the answer from the last time they actually ran. */
function carryForwardSkipped(previous, result) {
  for (const party of result.parties || []) {
    const before = previous?.parties?.find(p => p.key === party.key);
    for (const [code, byNight] of Object.entries(party.segmentStatus || {})) {
      for (const [segKey, seg] of Object.entries(byNight)) {
        if (seg.status !== 'skipped') continue;
        const old = before?.segmentStatus?.[code]?.[segKey];
        if (old) byNight[segKey] = old;
      }
    }
  }
}

/** Drops nights that have passed and openings that have been gone for days. */
function prune(entry, nowMs) {
  const today = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const [key, record] of Object.entries(entry.records)) {
    const expired = record.status === 'gone' && nowMs - Date.parse(record.goneAt) > GONE_KEEP_MS;
    if (record.checkIn < today || expired) delete entry.records[key];
  }
  const keys = Object.keys(entry.records);
  if (keys.length > MAX_RECORDS) {
    const oldestGone = keys.filter(k => entry.records[k].status === 'gone').sort((a, b) => entry.records[a].goneAt.localeCompare(entry.records[b].goneAt));
    for (const key of oldestGone.slice(0, keys.length - MAX_RECORDS)) delete entry.records[key];
  }
}

/** Builds the memory from results saved before it existed, so an upgrade doesn't re-alert. */
function migrateOpenings(watchResults = {}, watchErrors = {}) {
  const openings = {};
  for (const [id, result] of Object.entries(watchResults)) {
    const failure = watchErrors[id];
    const stale = failure && Date.parse(failure.at) > Date.parse(result.checkedAt);
    const records = {};
    for (const match of result.matches || []) {
      if (match.checkOut !== addDays(match.checkIn, 1)) continue;
      const record = toRecord(match, null, result.checkedAt);
      if (stale) {
        record.status = 'unknown';
        record.unknownSince = failure.at;
      }
      records[match.key] = record;
    }
    openings[id] = { signature: null, records, checked: {} };
  }
  return openings;
}

module.exports = { signatureOf, ensureEntry, applyCheck, markUnverified, carryForwardSkipped, prune, migrateOpenings };
