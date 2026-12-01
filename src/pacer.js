/**
 * Decides how hard we may push Yosemite's booking site, and learns from every answer.
 *
 * We don't know what the site tolerates, so we start cautious and adapt:
 *  - a decline while we were sending a real volume (4+ an hour) cuts the hourly budget to 60% of
 *    what we were actually sending, and a mid-run decline slows back-to-back searches
 *  - every 8 accepted searches in a row earn a little budget back and tighten the spacing
 *  - if whole runs keep being declined at a low request rate, the rate isn't the problem,
 *    so we alternate between a fresh browser each run and one reused session
 * Every request is logged with the conditions it was sent under, so the dashboard can show
 * what actually works.
 */
const { HOUR_MS } = require('./request-log');

const DEFAULTS = { budgetPerHour: 30, gapMs: 5000, mode: 'fresh', okStreak: 0, declinedRuns: 0, modeSince: null };
const MIN_BUDGET = 4;
const MAX_BUDGET = 120;
const MIN_GAP_MS = 3000;
const MAX_GAP_MS = 60000;
const OK_STREAK_REWARD = 8;
const MODE_FLIP_AFTER_RUNS = 4;

class Pacer {
  constructor({ getState, log, now = Date.now, random = Math.random }) {
    this.getState = getState;
    this.log = log;
    this.now = now;
    this.random = random;
    this.run = null;
  }

  get settings() {
    const state = this.getState();
    state.pacing = state.pacing || {};
    for (const [key, value] of Object.entries(DEFAULTS)) {
      if (state.pacing[key] === undefined) state.pacing[key] = value;
    }
    return state.pacing;
  }

  get mode() { return this.settings.mode; }

  used() { return this.log.countSince(HOUR_MS, this.now()); }

  budgetLeft() { return Math.max(0, Math.floor(this.settings.budgetPerHour) - this.used()); }

  /** When the hourly budget frees up again (0 if it isn't exhausted). */
  budgetResumeAt() {
    if (this.budgetLeft() > 0) return 0;
    return this.log.within(HOUR_MS, this.now())[0].t + HOUR_MS;
  }

  /** The pause before the next search, varied a little so we don't tick like a clock. */
  nextGapMs() {
    return Math.round(this.settings.gapMs * (0.8 + 0.4 * this.random()));
  }

  startRun() {
    this.run = { id: `${this.now()}`, pos: 0, anyOk: false, firstDeclined: false, lightLoad: false };
    return { id: this.run.id, mode: this.mode };
  }

  /** Logs one finished search and adapts to the answer. */
  record({ outcome, startedAt, night }) {
    const now = this.now();
    const settings = this.settings;
    const run = this.run || { id: 'adhoc', pos: 0, anyOk: false, firstDeclined: false, lightLoad: false };
    run.pos += 1;
    const last = this.log.entries[this.log.entries.length - 1];
    const sentLastHour = this.log.countSince(HOUR_MS, startedAt);

    this.log.add({
      t: startedAt,
      outcome,
      ms: now - startedAt,
      night,
      run: run.id,
      pos: run.pos,
      gapMs: last ? startedAt - last.t : null,
      last60: sentLastHour,
      budget: Math.floor(settings.budgetPerHour),
      spacing: settings.gapMs,
      mode: settings.mode
    });

    if (run.pos === 1) {
      run.firstDeclined = outcome === 'declined';
      run.lightLoad = sentLastHour < MIN_BUDGET;
    }
    if (outcome === 'ok') {
      run.anyOk = true;
      settings.okStreak += 1;
      if (settings.okStreak % OK_STREAK_REWARD === 0) {
        settings.budgetPerHour = Math.min(MAX_BUDGET, settings.budgetPerHour + 2);
        settings.gapMs = Math.max(MIN_GAP_MS, Math.round(settings.gapMs * 0.9));
      }
    } else if (outcome === 'declined') {
      settings.okStreak = 0;
      // A decline at a low request rate says the rate isn't the problem, so don't starve ourselves over it
      if (sentLastHour >= MIN_BUDGET) {
        settings.budgetPerHour = Math.max(MIN_BUDGET, Math.floor(Math.min(settings.budgetPerHour, sentLastHour + 1) * 0.6));
      }
      if (run.pos > 1) settings.gapMs = Math.min(MAX_GAP_MS, Math.round(settings.gapMs * 1.5));
    }
  }

  /** At the end of a run, decide whether to try the other browser-session style. */
  finishRun() {
    const run = this.run;
    this.run = null;
    if (!run || run.pos === 0) return;
    const settings = this.settings;
    if (run.anyOk) {
      settings.declinedRuns = 0;
    } else if (run.firstDeclined && run.lightLoad) {
      settings.declinedRuns += 1;
      if (settings.declinedRuns >= MODE_FLIP_AFTER_RUNS) {
        settings.mode = settings.mode === 'fresh' ? 'warm' : 'fresh';
        settings.modeSince = new Date(this.now()).toISOString();
        settings.declinedRuns = 0;
      }
    }
  }

  snapshot() {
    const settings = this.settings;
    const resumeAt = this.budgetResumeAt();
    return {
      budgetPerHour: Math.floor(settings.budgetPerHour),
      usedLastHour: this.used(),
      budgetLeft: this.budgetLeft(),
      budgetResumeAt: resumeAt,
      gapSeconds: Math.round(settings.gapMs / 1000),
      mode: settings.mode,
      modeSince: settings.modeSince,
      okStreak: settings.okStreak
    };
  }
}

module.exports = { Pacer, DEFAULTS, MIN_BUDGET, MAX_BUDGET, MIN_GAP_MS, MAX_GAP_MS };
