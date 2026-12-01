/**
 * A permanent record of every search we send Yosemite and how it went, plus the analysis
 * that turns it into answers: how often is too often, and what makes declines more likely?
 */
const fs = require('fs');

const HOUR_MS = 60 * 60 * 1000;

class RequestLog {
  constructor({ file = null, max = 3000 } = {}) {
    this.file = file;
    this.max = max;
    this.entries = [];
    this.sinceCompact = 0;
    if (file && fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try { this.entries.push(JSON.parse(line)); } catch { /* skip a torn line */ }
      }
      this.entries = this.entries.slice(-max);
    }
  }

  add(entry) {
    this.entries.push(entry);
    if (this.entries.length > this.max * 1.2) this.entries.splice(0, this.entries.length - this.max);
    if (!this.file) return;
    try {
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
      this.sinceCompact += 1;
      if (this.sinceCompact >= this.max) {
        fs.writeFileSync(this.file, this.entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        this.sinceCompact = 0;
      }
    } catch {
      // Losing a log line must never break a check
    }
  }

  /** Requests started within the window ending at `now`. */
  within(windowMs, now) {
    const out = [];
    for (let i = this.entries.length - 1; i >= 0 && this.entries[i].t >= now - windowMs; i--) out.push(this.entries[i]);
    return out.reverse();
  }

  countSince(windowMs, now) {
    return this.within(windowMs, now).length;
  }
}

const RATE_BUCKETS = [[0, 2, '0–2 per hour'], [3, 5, '3–5 per hour'], [6, 10, '6–10 per hour'], [11, 20, '11–20 per hour'], [21, Infinity, '21+ per hour']];
const GAP_BUCKETS = [[0, 5000, 'under 5s'], [5000, 15000, '5–15s'], [15000, 60000, '15–60s'], [60000, 600000, '1–10 min'], [600000, Infinity, 'over 10 min']];

function bucketize(entries, buckets, pick) {
  return buckets.map(([from, to, label]) => {
    const inBucket = entries.filter(e => { const v = pick(e); return v !== null && v !== undefined && v >= from && v <= to; });
    const declined = inBucket.filter(e => e.outcome === 'declined').length;
    return { label, n: inBucket.length, declined, rate: inBucket.length ? declined / inBucket.length : null };
  });
}

function group(entries, key, labels) {
  return labels.map(label => {
    const inGroup = entries.filter(e => String(key(e)) === label.value);
    const declined = inGroup.filter(e => e.outcome === 'declined').length;
    return { label: label.text, n: inGroup.length, declined, rate: inGroup.length ? declined / inGroup.length : null };
  });
}

/** Only accepted vs declined says anything about rate limits; offline pages and timeouts are noise. */
function analyze(entries, now = Date.now()) {
  const decisive = entries.filter(e => e.outcome === 'ok' || e.outcome === 'declined');
  const count = list => ({
    total: list.length,
    ok: list.filter(e => e.outcome === 'ok').length,
    declined: list.filter(e => e.outcome === 'declined').length
  });
  const overall = count(entries);

  let currentStreak = 0;
  for (let i = decisive.length - 1; i >= 0 && decisive[i].outcome === 'declined'; i--) currentStreak++;
  let longest = 0;
  let run = 0;
  for (const e of decisive) { run = e.outcome === 'declined' ? run + 1 : 0; longest = Math.max(longest, run); }

  const lastOf = outcome => [...entries].reverse().find(e => e.outcome === outcome)?.t || null;

  return {
    ...overall,
    okRate: decisive.length ? overall.ok / decisive.length : null,
    last24h: count(entries.filter(e => e.t >= now - 24 * HOUR_MS)),
    currentDeclineStreak: currentStreak,
    longestDeclineStreak: longest,
    lastSuccessAt: lastOf('ok'),
    lastDeclineAt: lastOf('declined'),
    byRate: bucketize(decisive, RATE_BUCKETS, e => e.last60),
    byGap: bucketize(decisive, GAP_BUCKETS, e => e.gapMs),
    byPosition: group(decisive, e => Math.min(e.pos || 1, 4), [{ value: '1', text: 'First of a run' }, { value: '2', text: 'Second' }, { value: '3', text: 'Third' }, { value: '4', text: 'Fourth or later' }]),
    byMode: group(decisive, e => e.mode || 'fresh', [{ value: 'fresh', text: 'New browser each run' }, { value: 'warm', text: 'Reused browser session' }]),
    timeline: entries.slice(-60).map(e => ({ t: e.t, outcome: e.outcome }))
  };
}

const pct = rate => `${Math.round(rate * 100)}%`;

/** Plain-language findings. Only says what the numbers support. */
function insights(a) {
  const decisive = a.ok + a.declined;
  if (decisive < 8) return [`Still learning: ${decisive} checks so far. Patterns show up after about 20.`];
  const lines = [`${pct(a.okRate)} of the ${decisive} checks so far were accepted.`];

  const rates = a.byRate.filter(b => b.n >= 5);
  if (rates.length >= 2) {
    const low = rates[0];
    const high = rates[rates.length - 1];
    if (high.rate - low.rate >= 0.25) lines.push(`Volume matters: ${pct(low.rate)} declined at ${low.label}, ${pct(high.rate)} at ${high.label}.`);
    else if (Math.abs(high.rate - low.rate) < 0.15) lines.push(`Volume doesn’t seem to matter: about ${pct(Math.max(low.rate, high.rate))} are declined whether we ask a little or a lot.`);
  }

  const first = a.byPosition[0];
  const later = a.byPosition.slice(1);
  const laterN = later.reduce((s, p) => s + p.n, 0);
  if (first.n >= 5 && laterN >= 5) {
    const laterRate = later.reduce((s, p) => s + p.declined, 0) / laterN;
    if (Math.abs(first.rate - laterRate) >= 0.25) lines.push(first.rate > laterRate ? `The first search of a run is declined more often (${pct(first.rate)} vs ${pct(laterRate)}).` : `Back-to-back searches are declined more often (${pct(laterRate)} vs ${pct(first.rate)} for the first).`);
  }

  const modes = a.byMode.filter(m => m.n >= 5);
  if (modes.length === 2 && Math.abs(modes[0].rate - modes[1].rate) >= 0.2) {
    const better = modes[0].rate < modes[1].rate ? modes[0] : modes[1];
    lines.push(`${better.label} works better (${pct(better.rate)} declined).`);
  }

  if (a.currentDeclineStreak >= 3) lines.push(`${a.currentDeclineStreak} declines in a row right now.`);
  return lines;
}

module.exports = { RequestLog, analyze, insights, HOUR_MS };
