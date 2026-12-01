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

const SEARCH_LANDING_URL = 'https://reservations.ahlsmsworld.com/Yosemite/Plan-Your-Trip/Accommodations/Yosemite-Valley-Lodge';
const SEARCH_RESULT_DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
const ALL_LODGING = { code: '_ALLPROPS_', name: 'All Yosemite Lodging' };
const PROPERTIES_BY_NAME = new Map(Object.values(PROPERTIES).map(prop => [prop.name.toLowerCase(), prop]));
const SEARCH_COOLDOWN_MS = 5000;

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

class YosemiteScraper {
  constructor() {
    this.browser = null;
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
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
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
    const wait = SEARCH_COOLDOWN_MS - (performance.now() - this.lastSearchFinishedAt);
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

  /**
   * Search all lodging once per unbooked night and guest group, then filter the results.
   */
  async checkWatch(watch, onProgress) {
    // Each distinct group of guests is its own search (always for one room); identical rooms share it
    const plans = groupRoomParties(watch.roomSlots).map(party => ({
      party,
      segments: buildDateSegments(watch.checkIn, watch.checkOut, bookedInAllRooms(party.slots))
    }));
    const multipleParties = plans.length > 1;
    const properties = watch.properties.map(code => PROPERTIES[code]).filter(Boolean);
    if (!properties.length) throw new Error('No supported lodging properties are selected for this watch.');
    const totalSteps = plans.reduce((sum, plan) => sum + plan.segments.length, 0);
    let completedSteps = 0;

    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 900 }
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const matches = [];
    const partyResults = [];

    try {
      const page = await this.createConfiguredPage(context);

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

          const segKey = `${seg.checkIn}:${seg.checkOut}`;
          const segment = { kind: seg.kind, label: seg.label, checkIn: seg.checkIn, checkOut: seg.checkOut };
          let rawRooms;
          try {
            rawRooms = await this.searchOnce(page, {
              propertyCode: ALL_LODGING.code,
              checkIn: seg.checkIn,
              checkOut: seg.checkOut,
              rooms: 1,
              adults: party.adults,
              children: party.children
            });
          } catch (err) {
            if (err.code === 'SITE_OFFLINE') throw err;
            partyResult.errors.push({
              propertyCode: ALL_LODGING.code,
              propertyName: ALL_LODGING.name,
              segmentLabel: seg.label,
              message: err.message,
              code: err.code
            });
            for (const { code } of properties) {
              partyResult.segmentStatus[code][segKey] = {
                ...segment, status: 'error', matchCount: 0, excludedCount: 0, error: err.message, rooms: []
              };
            }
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
    } finally {
      await context.close().catch(() => {});
    }

    const errors = partyResults.flatMap(p => p.errors);
    if (errors.length > 0 && errors.length === totalSteps) {
      if (errors.every(err => err.code === 'SITE_REJECTED')) throw new SiteRejectedError();
      const { propertyName, message } = errors[0];
      throw new Error(`Yosemite returned no usable search results. ${propertyName}: ${message}`);
    }

    return {
      watchId: watch.id,
      checkedAt: new Date().toISOString(),
      parties: partyResults,
      matches,
      errors
    };
  }
}

module.exports = { YosemiteScraper };
