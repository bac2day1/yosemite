const { chromium } = require('playwright');
const { PROPERTIES } = require('./config');
const { roomMatchesWatch, toUsDate, parsePrice, OUTAGE_PATTERN, detectSiteOutage } = require('./filter');
const { ALL_LODGING, searchKey, paramsFor, planWatch, planSearches } = require('./planner');

/** Thrown when Yosemite's reservation site is down. Aborts the whole check instead of timing out segment by segment. */
class SiteOfflineError extends Error {
  constructor(code) {
    super(`Yosemite’s reservation system is offline for maintenance right now (${code}). We’ll keep trying automatically.`);
    this.code = 'SITE_OFFLINE';
  }
}

class SiteRejectedError extends Error {
  constructor() {
    super('Yosemite’s booking site declined the automated search. Availability is unknown. We’ll retry automatically.');
    this.code = 'SITE_REJECTED';
  }
}

/** The hourly search budget is spent; the rest of the run waits instead of risking a block. */
class BudgetExhaustedError extends Error {
  constructor() {
    super('The hourly search budget is used up; the remaining nights will be checked when it frees up.');
    this.code = 'BUDGET';
  }
}

const SEARCH_LANDING_URL = 'https://reservations.ahlsmsworld.com/Yosemite/Plan-Your-Trip/Accommodations/Yosemite-Valley-Lodge';
const SEARCH_RESULT_DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
const PROPERTIES_BY_NAME = new Map(Object.values(PROPERTIES).map(prop => [prop.name.toLowerCase(), prop]));
const SEARCH_COOLDOWN_MS = 5000;
const SEARCH_CACHE_MS = 2 * 60 * 1000; // watches asking about the same night and guests share one search
const WARM_SESSION_MAX_MS = 30 * 60 * 1000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const BLOCKED_DOMAINS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'facebook.com',
  'facebook.net',
  'marinsm.com',
  'hotjar.com',
  'bing.com'
];

function outcomeOf(err) {
  if (err.code === 'SITE_REJECTED') return 'declined';
  if (err.code === 'SITE_OFFLINE') return 'offline';
  return /Timeout/i.test(err.message) ? 'timeout' : 'error';
}

class YosemiteScraper {
  constructor({ pacer = null } = {}) {
    this.pacer = pacer;
    this.browser = null;
    this.warm = null;
    this.cache = new Map();
    this.submittedAt = null;
    this.lastSearchFinishedAt = -Infinity;
  }

  async ensureBrowser() {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }
    try {
      this.browser = await chromium.launch({
        channel: 'chromium',
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage'
        ]
      });
    } catch (err) {
      throw new Error(`Could not start the browser: ${String(err.message).split('\n')[0]}`);
    }
    return this.browser;
  }

  async close() {
    await this.closeWarm();
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }

  async closeWarm() {
    if (!this.warm) return;
    const { context } = this.warm;
    this.warm = null;
    await context.close().catch(() => {});
  }

  /** A fresh browser session per run, or (when the pacer is experimenting) one reused for a while. */
  async openSession(mode) {
    const browser = await this.ensureBrowser();
    if (mode === 'warm' && this.warm && Date.now() - this.warm.createdAt < WARM_SESSION_MAX_MS) return this.warm;
    await this.closeWarm();
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      userAgent: USER_AGENT,
      viewport: { width: 1366, height: 900 }
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    const session = { context, page: await this.createConfiguredPage(context), createdAt: Date.now(), mode };
    if (mode === 'warm') this.warm = session;
    return session;
  }

  async endSession(session, healthy) {
    if (session.mode !== 'warm') await session.context.close().catch(() => {});
    else if (!healthy) await this.closeWarm();
  }

  async createConfiguredPage(context) {
    const page = await context.newPage();
    await page.route('**/*', route => {
      const url = route.request().url();
      if (BLOCKED_DOMAINS.some(d => url.includes(d))) {
        return route.abort();
      }
      return route.continue();
    });
    return page;
  }

  /**
   * Perform a single live search for one date range at one or all properties.
   */
  async searchOnce(page, search) {
    const gap = this.pacer ? this.pacer.nextGapMs() : SEARCH_COOLDOWN_MS;
    const wait = gap - (performance.now() - this.lastSearchFinishedAt);
    if (wait > 0) await page.waitForTimeout(Math.ceil(wait));
    try {
      return await this.submitSearch(page, search);
    } finally {
      this.lastSearchFinishedAt = performance.now();
    }
  }

  async submitSearch(page, { propertyCode, checkIn, checkOut, rooms, adults, children }) {
    const allLodging = propertyCode === ALL_LODGING.code;
    const prop = allLodging ? ALL_LODGING : PROPERTIES[propertyCode];
    if (!prop) {
      throw new Error(`Unknown property code: ${propertyCode}`);
    }

    // The results page has its own selects and hides the booking widget.
    await page.goto(SEARCH_LANDING_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // The search form appears when the site is up; a maintenance notice appears when it is not.
    const pageState = await page.waitForFunction(pattern => {
      if (document.querySelector('#box-widget_ProductSelection')?.offsetParent) return 'form';
      if (new RegExp(pattern, 'i').test(document.body ? document.body.innerText : '')) return 'offline';
      return false;
    }, OUTAGE_PATTERN, { timeout: 25000 }).then(handle => handle.jsonValue());
    if (pageState === 'offline') {
      throw new SiteOfflineError(detectSiteOutage(await page.locator('body').innerText()) || 'maintenance');
    }
    // Wait for loading overlay to clear if present
    await page.locator('.wxa-loading-overlay, .blockUI').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});

    const form = page.locator('form').filter({ has: page.locator('#box-widget_ProductSelection') });
    const fields = {
      ProductSelection: propertyCode,
      UnitCount: String(rooms),
      Adults: String(adults),
      Children: String(children),
      ArrivalDate: toUsDate(checkIn),
      DepartureDate: toUsDate(checkOut)
    };

    await form.locator('#box-widget_ProductSelection').selectOption(fields.ProductSelection);
    await page.waitForTimeout(350);
    await form.locator('#box-widget_UnitCount').selectOption(fields.UnitCount);
    await form.locator('#box-widget_Adults').selectOption(fields.Adults);
    await form.locator('#box-widget_Children').selectOption(fields.Children);

    await form.locator('#box-widget_ArrivalDate').fill(fields.ArrivalDate);
    const departure = form.locator('#box-widget_DepartureDate');
    await departure.fill(fields.DepartureDate);
    await departure.press('Tab');
    await page.waitForTimeout(250);

    const invalid = await form.evaluate((element, expected) => {
      const data = new FormData(element);
      return Object.entries(expected).filter(([key, value]) => {
        const values = data.getAll(key);
        return values.length !== 1 || values[0] !== value;
      }).map(([key]) => key);
    }, fields);
    if (invalid.length) {
      throw new Error(`Yosemite’s booking form did not keep the requested values: ${invalid.join(', ')}.`);
    }

    this.submittedAt = Date.now();
    await form.getByRole('button', { name: 'Check Availability', exact: true }).click();

    // Wait through PleaseWait -> Results (or detect temporary rejection / outage fast)
    await page.waitForFunction(pattern => {
      const href = location.href;
      if (href.includes('/PleaseWait')) return false;
      const bodyText = document.body ? document.body.innerText : '';
      if (/Action not allowed/i.test(bodyText) || new RegExp(pattern, 'i').test(bodyText)) return true;
      const hasResults = document.querySelectorAll('.panel-rate-result-item').length > 0;
      const hasNoResults = /couldn't find any results|no availability|not available/i.test(bodyText);
      return href.includes('/Accommodation-Search/Results') && (hasResults || hasNoResults);
    }, OUTAGE_PATTERN, { timeout: 35000 });

    const resultText = await page.locator('body').innerText();
    const outage = detectSiteOutage(resultText);
    if (outage) throw new SiteOfflineError(outage);
    if (/Action not allowed/i.test(resultText)) {
      throw new SiteRejectedError();
    }

    // Extract all room cards across all DataTables pages
    const rawRooms = await page.evaluate(() => {
      let containers = [];
      try {
        if (window.jQuery && window.jQuery('.dataTable').length && window.jQuery.fn.DataTable) {
          const dt = window.jQuery('.dataTable').DataTable();
          const nodes = dt.rows().nodes().toArray();
          containers = nodes
            .map(row => row.querySelector('.panel-rate-result-item'))
            .filter(Boolean);
        }
      } catch {
        // fallback to DOM query
      }
      if (containers.length === 0) {
        containers = [...document.querySelectorAll('.panel-rate-result-item')];
      }

      return containers.map(panel => {
        const propName = panel.querySelector('h4.rate-result-prop-name')?.textContent?.trim() || '';
        const roomName = panel.querySelector('h3:not(.rate-result-item-price)')?.textContent?.trim() || '';
        const priceText = panel.querySelector('h3.rate-result-item-price')?.textContent?.trim() || '';
        const description = panel.querySelector('.body-copy')?.textContent?.trim() || '';
        return {
          propertyName: propName,
          roomName,
          priceText,
          description
        };
      });
    });

    if (rawRooms.length) {
      const summary = (await page.locator('.panel-search-details .panel-heading h4').allTextContents())
        .map(text => text.trim());
      const dateRange = [checkIn, checkOut].map(date => SEARCH_RESULT_DATE.format(new Date(date))).join(' - ');
      const guests = new RegExp(`^${adults} Adults?, ${children} (?:Child|Children)$`, 'i');
      if (!summary.includes(prop.name) || !summary.includes(dateRange) || !summary.some(text => guests.test(text))) {
        throw new Error('Yosemite returned results for a different property, date range, or guest count.');
      }
    }

    return rawRooms.flatMap(room => {
      if (allLodging && !room.propertyName) {
        throw new Error('Yosemite returned a room without a property name.');
      }
      const location = allLodging ? PROPERTIES_BY_NAME.get(room.propertyName.toLowerCase()) : prop;
      if (!location) return []; // The all-lodging search includes properties the watcher does not track.
      return [{
        ...room,
        propertyCode: location.code,
        propertyName: location.name,
        pricePerNight: parsePrice(room.priceText),
        bookingUrl: location.bookingUrl
      }];
    });
  }

  cachedSearch(params) {
    const hit = this.cache.get(searchKey(params));
    if (!hit) return null;
    if (Date.now() - hit.at >= SEARCH_CACHE_MS) {
      this.cache.delete(searchKey(params));
      return null;
    }
    return hit.rooms.map(room => ({ ...room }));
  }

  /** One live search, logged and fed to the pacer so it can learn from the answer. */
  async search(page, params) {
    const began = Date.now();
    this.submittedAt = null;
    try {
      const rooms = await this.searchOnce(page, params);
      this.pacer?.record({ outcome: 'ok', startedAt: this.submittedAt ?? began, night: params.checkIn });
      this.cache.set(searchKey(params), { at: Date.now(), rooms });
      return rooms.map(room => ({ ...room }));
    } catch (err) {
      this.pacer?.record({ outcome: outcomeOf(err), startedAt: this.submittedAt ?? began, night: params.checkIn });
      throw err;
    }
  }

  /**
   * Checks every watch in one go. `entries` are { watch, hints, riding }: due watches ask for their
   * nights, riding watches only take what those searches already found (see planner.js).
   * Returns { outcomes: Map<watchId, { result, covered } | { error } | { untouched }>, rejected, answered }.
   * `hints.lastCheckedAt` ({ "party|night": iso }) lets the stalest nights go first when the budget runs short.
   */
  async checkWatches(entries, onProgress) {
    const outcomes = new Map();
    const jobs = [];
    for (const entry of entries) {
      const job = planWatch(entry);
      if (!job.properties.length) outcomes.set(job.watch.id, { error: new Error('No supported lodging properties are selected for this watch.') });
      else jobs.push(job);
    }
    const ordered = planSearches(jobs);

    const answers = new Map(); // search key -> { rooms } | { error, synthetic } | { skipped }
    let stopped = null; // 'declined' | 'budget'
    let step = 0;
    let answered = false;

    const run = this.pacer?.startRun();
    const session = await this.openSession(run?.mode || 'fresh');
    let healthy = true;
    try {
      const { page } = session;
      for (const search of ordered) {
        let rooms = this.cachedSearch(search.params);
        if (!rooms) {
          if (!stopped && this.pacer && this.pacer.budgetLeft() <= 0) stopped = 'budget';
          if (stopped === 'declined') {
            answers.set(search.key, { error: new Error('Not checked because Yosemite declined an earlier search.'), synthetic: true });
            continue;
          }
          if (stopped === 'budget') {
            answers.set(search.key, { skipped: true });
            continue;
          }
        }

        step += 1;
        if (typeof onProgress === 'function') {
          const guests = search.multiParty ? ` (${search.params.adults} adults, ${search.params.children} kids)` : '';
          onProgress({
            step,
            totalSteps: ordered.length,
            propertyCode: ALL_LODGING.code,
            propertyName: ALL_LODGING.name,
            segmentLabel: search.segment.label + guests,
            watchIds: [...search.watchIds]
          });
        }

        if (rooms) {
          answers.set(search.key, { rooms });
          answered = true;
          continue;
        }
        try {
          answers.set(search.key, { rooms: await this.search(page, search.params) });
          answered = true;
        } catch (err) {
          if (err.code === 'SITE_OFFLINE') throw err;
          if (err.code === 'SITE_REJECTED') stopped = 'declined';
          answers.set(search.key, { error: err });
        }
      }
    } catch (err) {
      healthy = false;
      throw err;
    } finally {
      this.pacer?.finishRun();
      await this.endSession(session, healthy);
    }

    for (const job of jobs) outcomes.set(job.watch.id, this.distribute(job, answers, stopped));
    return { outcomes, rejected: stopped === 'declined', answered };
  }

  /** Teases one watch's rooms, properties and filters out of the shared answers. */
  distribute(job, answers, stopped) {
    const { watch, properties, plans } = job;
    const matches = [];
    const partyResults = [];
    let ok = 0;
    let failed = 0;
    let skipped = 0;
    let rejectedHere = false;
    let firstError = null;

    for (const { party, segments } of plans) {
      const partyResult = {
        key: party.key,
        adults: party.adults,
        children: party.children,
        roomIds: party.slots.map(slot => slot.id),
        segments,
        segmentStatus: {}, // { [propertyCode]: { [checkIn:checkOut]: { status, matchCount, excludedCount, rooms } } }
        excludedCountByProperty: {},
        errors: []
      };
      partyResults.push(partyResult);
      for (const prop of properties) {
        partyResult.segmentStatus[prop.code] = {};
        partyResult.excludedCountByProperty[prop.code] = 0;
      }

      for (const seg of segments) {
        const segKey = `${seg.checkIn}:${seg.checkOut}`;
        const segment = { kind: seg.kind, label: seg.label, checkIn: seg.checkIn, checkOut: seg.checkOut };
        const mark = (status, message) => {
          for (const { code } of properties) {
            partyResult.segmentStatus[code][segKey] = {
              ...segment, status, matchCount: 0, excludedCount: 0, error: message, rooms: []
            };
          }
        };
        const answer = answers.get(searchKey(paramsFor(party, seg)));

        if (!answer || answer.skipped) {
          skipped += 1;
          mark('skipped', answer ? 'Not checked yet: the hourly search budget is used up.' : 'Waiting for this watch’s own turn.');
          continue;
        }
        if (answer.error) {
          failed += 1;
          firstError = firstError || answer.error;
          if (answer.synthetic || answer.error.code === 'SITE_REJECTED') rejectedHere = true;
          if (!answer.synthetic) {
            partyResult.errors.push({
              propertyCode: ALL_LODGING.code,
              propertyName: ALL_LODGING.name,
              segmentLabel: seg.label,
              message: answer.error.message,
              code: answer.error.code
            });
          }
          mark('error', answer.error.message);
          continue;
        }

        ok += 1;
        for (const { code: propCode } of properties) {
          const matchedRooms = [];
          let excludedCount = 0;
          for (const room of answer.rooms) {
            if (room.propertyCode !== propCode) continue;
            if (roomMatchesWatch(room, watch).matched) {
              matchedRooms.push({ ...room });
              matches.push({
                key: `${watch.id}|${party.key}|${propCode}|${seg.checkIn}|${seg.checkOut}|${room.roomName}`,
                watchId: watch.id,
                watchName: watch.name,
                partyKey: party.key,
                adults: party.adults,
                children: party.children,
                propertyCode: propCode,
                propertyName: room.propertyName,
                roomName: room.roomName,
                priceText: room.priceText,
                pricePerNight: room.pricePerNight,
                description: room.description,
                bookingUrl: room.bookingUrl,
                segmentKind: seg.kind,
                segmentLabel: seg.label,
                checkIn: seg.checkIn,
                checkOut: seg.checkOut,
                nights: seg.nights
              });
            } else {
              excludedCount += 1;
            }
          }

          partyResult.excludedCountByProperty[propCode] += excludedCount;
          partyResult.segmentStatus[propCode][segKey] = {
            ...segment,
            status: matchedRooms.length > 0 ? 'available' : 'sold_out',
            matchCount: matchedRooms.length,
            excludedCount,
            rooms: matchedRooms
          };
        }
      }
    }

    if (ok === 0) {
      if (failed === 0) return job.riding ? { untouched: true } : { error: new BudgetExhaustedError() };
      if (rejectedHere) return { error: new SiteRejectedError() };
      return { error: new Error(`Yosemite returned no usable search results. ${ALL_LODGING.name}: ${firstError.message}`) };
    }

    return {
      covered: failed === 0 && skipped === 0,
      result: {
        watchId: watch.id,
        checkedAt: new Date().toISOString(),
        parties: partyResults,
        matches,
        errors: partyResults.flatMap(p => p.errors),
        budgetStopped: stopped === 'budget'
      }
    };
  }

  /** One watch on its own: the same planning, with nobody to share searches with. */
  async checkWatch(watch, onProgress, hints = {}) {
    const { outcomes } = await this.checkWatches([{ watch, hints }], onProgress);
    const outcome = outcomes.get(watch.id);
    if (outcome.error) throw outcome.error;
    return outcome.result;
  }
}

module.exports = { YosemiteScraper, BudgetExhaustedError };
