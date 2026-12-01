const { chromium } = require('playwright');
const { PROPERTIES } = require('./config');
const { buildDateSegments, roomMatchesWatch, toUsDate, parsePrice, groupRoomParties, bookedInAllRooms, OUTAGE_PATTERN, detectSiteOutage } = require('./filter');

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
const ALL_LODGING = { code: '_ALLPROPS_', name: 'All Yosemite Lodging' };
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

  /** Most-needed nights first (nights booked in every room are already dropped), then whichever was checked longest ago. */
  prioritize(party, segments, lastCheckedAt = {}) {
    const needed = night => party.slots.filter(slot => !(slot.bookedNights || []).includes(night)).length;
    const checked = seg => lastCheckedAt[`${party.key}|${seg.checkIn}`] || '';
    return [...segments].sort((a, b) =>
      needed(b.checkIn) - needed(a.checkIn)
      || checked(a).localeCompare(checked(b))
      || a.checkIn.localeCompare(b.checkIn));
  }

  searchKey({ checkIn, checkOut, rooms, adults, children }) {
    return [checkIn, checkOut, rooms, adults, children].join('|');
  }

  cachedSearch(params) {
    const hit = this.cache.get(this.searchKey(params));
    if (!hit) return null;
    if (Date.now() - hit.at >= SEARCH_CACHE_MS) {
      this.cache.delete(this.searchKey(params));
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
      this.cache.set(this.searchKey(params), { at: Date.now(), rooms });
      return rooms.map(room => ({ ...room }));
    } catch (err) {
      this.pacer?.record({ outcome: outcomeOf(err), startedAt: this.submittedAt ?? began, night: params.checkIn });
      throw err;
    }
  }

  /**
   * Search all lodging once per unbooked night and guest group, then filter the results.
   * `hints.lastCheckedAt` ({ "party|night": iso }) lets the stalest nights go first when the budget runs short.
   */
  async checkWatch(watch, onProgress, hints = {}) {
    // Each distinct group of guests is its own search (always for one room); identical rooms share it
    const plans = groupRoomParties(watch.roomSlots).map(party => ({
      party,
      segments: this.prioritize(party, buildDateSegments(watch.checkIn, watch.checkOut, bookedInAllRooms(party.slots)), hints.lastCheckedAt)
    }));
    const multipleParties = plans.length > 1;
    const properties = watch.properties.map(code => PROPERTIES[code]).filter(Boolean);
    if (!properties.length) throw new Error('No supported lodging properties are selected for this watch.');
    const totalSteps = plans.reduce((sum, plan) => sum + plan.segments.length, 0);
    let completedSteps = 0;

    const run = this.pacer?.startRun();
    const session = await this.openSession(run?.mode || 'fresh');
    let healthy = true;

    const matches = [];
    const partyResults = [];
    let stopped = null; // 'declined' | 'budget'

    try {
      const { page } = session;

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
        const guests = multipleParties ? ` (${party.adults} adults, ${party.children} kids)` : '';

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
          const params = {
            propertyCode: ALL_LODGING.code,
            checkIn: seg.checkIn,
            checkOut: seg.checkOut,
            rooms: 1,
            adults: party.adults,
            children: party.children
          };

          let rawRooms = this.cachedSearch(params);
          if (!stopped && !rawRooms && this.pacer && this.pacer.budgetLeft() <= 0) stopped = 'budget';
          if (stopped === 'declined') {
            mark('error', 'Not checked because Yosemite declined an earlier search.');
            continue;
          }
          if (stopped === 'budget') {
            mark('skipped', 'Not checked yet: the hourly search budget is used up.');
            continue;
          }

          completedSteps += 1;
          if (typeof onProgress === 'function') {
            onProgress({
              watchId: watch.id,
              step: completedSteps,
              totalSteps,
              propertyCode: ALL_LODGING.code,
              propertyName: ALL_LODGING.name,
              segmentLabel: seg.label + guests
            });
          }

          try {
            rawRooms = rawRooms || await this.search(page, params);
          } catch (err) {
            if (err.code === 'SITE_OFFLINE') throw err;
            if (err.code === 'SITE_REJECTED') stopped = 'declined';
            partyResult.errors.push({
              propertyCode: ALL_LODGING.code,
              propertyName: ALL_LODGING.name,
              segmentLabel: seg.label,
              message: err.message,
              code: err.code
            });
            mark('error', err.message);
            continue;
          }

          for (const { code: propCode } of properties) {
            const matchedRooms = [];
            let excludedCount = 0;
            for (const room of rawRooms) {
              if (room.propertyCode !== propCode) continue;
              if (roomMatchesWatch(room, watch).matched) {
                matchedRooms.push(room);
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
    } catch (err) {
      healthy = false;
      throw err;
    } finally {
      this.pacer?.finishRun();
      await this.endSession(session, healthy);
    }

    const errors = partyResults.flatMap(p => p.errors);
    if (completedSteps === 0) throw new BudgetExhaustedError();
    if (errors.length > 0 && errors.length === completedSteps) {
      if (stopped === 'declined') throw new SiteRejectedError();
      const { propertyName, message } = errors[0];
      throw new Error(`Yosemite returned no usable search results. ${propertyName}: ${message}`);
    }

    return {
      watchId: watch.id,
      checkedAt: new Date().toISOString(),
      parties: partyResults,
      matches,
      errors,
      budgetStopped: stopped === 'budget'
    };
  }
}

module.exports = { YosemiteScraper, BudgetExhaustedError };
