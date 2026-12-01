const { dispatchAlerts } = require('./notifier');
const { saveState } = require('./config');
const { roomsForMatch } = require('./filter');
const { ensureEntry, applyCheck, markUnverified, carryForwardSkipped, prune } = require('./history');
const { groupOpenings } = require('../public/openings');

const MAX_SITE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MIN_SITE_COOLDOWN_MS = 60 * 1000;

const dayLabel = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const stayRange = stay => `${dayLabel(stay.checkIn)} to ${dayLabel(stay.checkOut)} (${stay.nights.length} ${stay.nights.length === 1 ? 'night' : 'nights'})`;
const stayPrice = stay => {
  if (stay.priceLow === null) return stay.priceText ? ` (${stay.priceText}/night)` : '';
  return stay.priceLow === stay.priceHigh ? ` ($${stay.priceLow}/night)` : ` ($${stay.priceLow}-${stay.priceHigh}/night)`;
};

class WatchScheduler {
  constructor({ scraper, getConfig, getState, broadcast, pacer = null, random = Math.random }) {
    this.scraper = scraper;
    this.getConfig = getConfig;
    this.getState = getState;
    this.broadcast = broadcast;
    this.pacer = pacer;
    this.random = random;

    this.queue = [];
    this.running = null; // { watchId, step, totalSteps, propertyName, segmentLabel, startedAt }
    this.nextRunAt = {}; // { [watchId]: epochMs }
    this.timer = null;
  }

  start() {
    this.syncSchedules();
    this.timer = setInterval(() => this.tick(), 5000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  syncSchedules() {
    const cfg = this.getConfig();
    const now = Date.now();
    const validIds = new Set(cfg.watches.map(w => w.id));

    for (const id of Object.keys(this.nextRunAt)) {
      if (!validIds.has(id)) delete this.nextRunAt[id];
    }

    for (const w of cfg.watches) {
      if (!w.enabled) {
        delete this.nextRunAt[w.id];
      } else if (!this.nextRunAt[w.id]) {
        // Schedule shortly after startup so first check begins automatically
        this.nextRunAt[w.id] = now + 3000;
      }
    }
  }

  /** Adds a watch to the next round. `start: false` lets callers queue several before one round begins. */
  enqueueWatch(watchId, { priority = false, start = true } = {}) {
    if (this.running?.dueIds?.includes(watchId)) {
      return false;
    }
    if (this.queue.includes(watchId)) {
      return false;
    }
    if (priority) {
      this.queue.unshift(watchId);
    } else {
      this.queue.push(watchId);
    }
    if (start) this.processQueue();
    return true;
  }

  enqueueAllActive() {
    const cfg = this.getConfig();
    let count = 0;
    for (const w of cfg.watches) {
      if (w.enabled) {
        if (this.enqueueWatch(w.id, { start: false })) count += 1;
      }
    }
    this.processQueue();
    return count;
  }

  tick() {
    const cfg = this.getConfig();
    const now = Date.now();
    for (const w of cfg.watches) {
      if (!w.enabled) continue;
      const due = this.nextRunAt[w.id] || 0;
      if (now >= due) {
        this.nextRunAt[w.id] = now + w.intervalMinutes * 60 * 1000;
        this.enqueueWatch(w.id, { start: false });
      }
    }
    this.processQueue();
  }

  getRuntimeStatus() {
    return {
      running: this.running,
      queue: [...this.queue],
      nextRunAt: { ...this.nextRunAt },
      siteCooldownUntil: this.getState().siteCooldown?.until || 0,
      budgetResumeAt: this.pacer ? this.pacer.budgetResumeAt() : 0
    };
  }

  jittered(ms) {
    return Math.round(ms * (0.9 + 0.2 * this.random()));
  }

  backOff(watch, state) {
    const interval = watch.intervalMinutes * 60 * 1000;
    const delayMs = Math.max(interval, Math.min(MAX_SITE_COOLDOWN_MS, (state.siteCooldown?.delayMs || 0) * 2));
    const until = Date.now() + delayMs;
    state.siteCooldown = { until, delayMs };
    return until;
  }

  /** A successful search ends the pause and halves the next one, so a single lucky answer can't reset the caution. */
  easeCooldown(state) {
    if (!state.siteCooldown) return;
    const delayMs = Math.floor(state.siteCooldown.delayMs / 2);
    if (delayMs < MIN_SITE_COOLDOWN_MS) delete state.siteCooldown;
    else state.siteCooldown = { until: 0, delayMs };
  }

  /**
   * One round: every watch that is due is checked together, and every other active watch rides along,
   * taking whatever the due watches' searches already found for its nights. Yosemite is asked once
   * for each distinct night and guest group, however many watches want it.
   */
  async processQueue() {
    if (this.running || this.queue.length === 0) return;
    const state = this.getState();
    if (Date.now() < state.siteCooldown?.until) return;
    if (this.pacer && this.pacer.budgetLeft() <= 0) return;

    const cfg = this.getConfig();
    const due = this.queue.splice(0).map(id => cfg.watches.find(w => w.id === id)).filter(Boolean);
    if (due.length === 0) return;
    const dueIds = new Set(due.map(w => w.id));
    const riders = cfg.watches.filter(w => w.enabled && !dueIds.has(w.id));
    const everyone = [...due, ...riders];
    const names = ids => {
      const first = cfg.watches.find(w => w.id === ids[0])?.name || '';
      return ids.length > 1 ? `${first} + ${ids.length - 1} more` : first;
    };

    this.running = {
      watchId: due[0].id,
      watchIds: due.map(w => w.id),
      dueIds: [...dueIds],
      watchName: names(due.map(w => w.id)),
      step: 0,
      totalSteps: 0,
      propertyName: '',
      segmentLabel: 'Starting search...',
      startedAt: new Date().toISOString()
    };
    this.broadcast('progress', this.running);

    const entries = new Map(everyone.map(w => [w.id, ensureEntry(state, w)]));
    let batch;
    try {
      batch = await this.scraper.checkWatches(
        everyone.map(w => ({ watch: w, riding: !dueIds.has(w.id), hints: { lastCheckedAt: entries.get(w.id).checked } })),
        progress => {
          const { watchIds, ...rest } = progress;
          this.running = { ...this.running, ...rest, watchIds, watchName: names(watchIds) };
          this.broadcast('progress', this.running);
        }
      );
    } catch (err) {
      // The round itself failed (browser, site offline): the due watches share the failure, riders were never asked
      batch = { outcomes: new Map(due.map(w => [w.id, { error: err }])), rejected: false, answered: false };
    }

    try {
      const now = Date.now();
      const outcomes = batch.outcomes;
      const rejected = batch.rejected || [...outcomes.values()].some(o =>
        o.error?.code === 'SITE_REJECTED' || o.result?.errors.some(e => e.code === 'SITE_REJECTED'));

      // One decline pauses everything once, however many watches were in the round
      if (rejected) this.backOff(due.reduce((a, b) => (b.intervalMinutes > a.intervalMinutes ? b : a)), state);
      else if (batch.answered) this.easeCooldown(state);

      for (const watch of everyone) {
        const outcome = outcomes.get(watch.id);
        if (!outcome || outcome.untouched) continue;
        const isDue = dueIds.has(watch.id);
        const entry = entries.get(watch.id);
        if (outcome.error) await this.applyFailure(watch, outcome.error, state, entry, isDue);
        else await this.applyResult(watch, outcome, state, entry, isDue, now);
      }
    } finally {
      this.running = null;
      this.broadcast('progress', null);
      this.processQueue();
    }
  }

  /** A check finished with answers: remember what was found, alert on arrivals, and schedule the next check. */
  async applyResult(watch, { result, covered }, state, entry, isDue, now) {
    // This must see the raw result: skipped nights have no answer yet, so they must not read as "gone".
    const { arrivals } = applyCheck(entry, result, new Date(now).toISOString());
    prune(entry, now);

    carryForwardSkipped(state.watchResults[watch.id], result);
    state.watchResults[watch.id] = result;
    delete state.watchErrors[watch.id];

    if (arrivals.length > 0) {
      await this.notifyNewMatches(watch, arrivals, state);
    }

    saveState(state);
    // A watch that rode along is only rescheduled if the round covered everything it needs
    if (isDue || covered) this.nextRunAt[watch.id] = now + this.jittered(watch.intervalMinutes * 60 * 1000);

    this.broadcast('watchResult', {
      watchId: watch.id,
      result,
      openings: entry,
      newMatchesCount: arrivals.length,
      nextRunAt: this.nextRunAt[watch.id],
      siteCooldownUntil: state.siteCooldown?.until || 0
    });
  }

  /** A check finished without usable answers: nothing found can be confirmed any more, but nothing is called gone. */
  async applyFailure(watch, err, state, entry, isDue) {
    if (err.code === 'BUDGET') {
      // Nothing was sent, so nothing changed; wait for the hourly budget to free up
      if (isDue) this.nextRunAt[watch.id] = Math.max(Date.now() + MIN_SITE_COOLDOWN_MS, this.pacer?.budgetResumeAt() || 0);
      return;
    }
    console.error(`[scheduler] Check failed for "${watch.name}":`, err.message);
    const failure = { message: String(err.message || 'Check failed').split('\n')[0].slice(0, 240), at: new Date().toISOString() };
    if (err.code === 'SITE_REJECTED') {
      failure.code = err.code;
      if (isDue) this.nextRunAt[watch.id] = state.siteCooldown?.until || Date.now() + MIN_SITE_COOLDOWN_MS;
    } else if (isDue) {
      this.nextRunAt[watch.id] = Date.now() + Math.min(watch.intervalMinutes, 5) * 60 * 1000;
    }
    markUnverified(entry, failure.at);
    state.watchErrors[watch.id] = failure;
    saveState(state);
    this.broadcast('watchError', {
      watchId: watch.id, ...failure, openings: entry, nextRunAt: this.nextRunAt[watch.id], siteCooldownUntil: state.siteCooldown?.until || 0
    });
  }
  async notifyNewMatches(watch, arrivals, state) {
    const cfg = this.getConfig();
    const multiRoom = (watch.roomSlots || []).length > 1;
    const grouped = groupOpenings(arrivals, {
      stay: { checkIn: watch.checkIn, checkOut: watch.checkOut },
      propertyOrder: watch.properties,
      servesFor: match => (multiRoom ? roomsForMatch(watch.roomSlots, match).map(room => room.label) : [])
    });
    const stays = grouped.properties.flatMap(property => property.options.flatMap(option => option.stays.map(stay => ({ property, option, stay }))));
    const wholeStays = stays.filter(item => item.stay.wholeStay);
    const top = wholeStays[0] || stays[0];

    const headline = wholeStays.length > 0
      ? `WHOLE STAY OPEN: ${top.property.propertyName}`
      : `Yosemite opening: ${top.property.propertyName}, ${stayRange(top.stay)}`;

    const lines = stays.slice(0, 6).map(({ property, option, stay }) => {
      const serves = option.serves.length ? ` · for ${option.serves.join(', ')}` : '';
      return `• ${property.propertyName}: ${option.roomName}${stayPrice(stay)} — ${stayRange(stay)}${serves}`;
    });
    if (stays.length > 6) {
      lines.push(`...and ${stays.length - 6} more opening(s).`);
    }

    const payload = {
      title: headline,
      message: lines.join('\n'),
      clickUrl: top.property.bookingUrl,
      priority: wholeStays.length > 0 ? 'urgent' : 'high',
      tags: wholeStays.length > 0 ? 'rotating_light,national_park' : 'national_park,bed',
      watchId: watch.id,
      watchName: watch.name
    };

    const delivery = await dispatchAlerts(cfg.alerts, payload, this.broadcast);

    state.alertHistory.unshift({
      id: 'alert-' + Date.now(),
      timestamp: new Date().toISOString(),
      watchId: watch.id,
      watchName: watch.name,
      title: payload.title,
      message: payload.message,
      bookingUrl: payload.clickUrl,
      matchCount: stays.length,
      delivery
    });
    state.alertHistory = state.alertHistory.slice(0, 100);
  }
}

module.exports = { WatchScheduler };
