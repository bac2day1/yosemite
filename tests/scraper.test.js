const test = require('node:test');
const assert = require('node:assert/strict');
const { YosemiteScraper } = require('../src/scraper');

test('each search returns to the booking form before submitting its dates', async () => {
  const scraper = new YosemiteScraper();
  const submittedDates = [];
  let url = 'about:blank';
  let fields;
  const page = {
    url: () => url,
    async goto(landing) {
      url = landing;
      fields = {};
    },
    async waitForFunction() {
      return { jsonValue: async () => 'form' };
    },
    locator(selector) {
      return {
        async waitFor() {},
        async selectOption() {
          assert.match(url, /\/Accommodations\//, 'the results page sort menu is not the booking form');
        },
        async fill(value) { fields[selector] = value; },
        async press() {},
        async innerText() { return 'Search results'; }
      };
    },
    async waitForTimeout() {},
    getByRole() {
      return {
        first: () => ({
          async click() {
            submittedDates.push([fields['#box-widget_ArrivalDate'], fields['#box-widget_DepartureDate']]);
            url = 'https://reservations.ahlsmsworld.com/Yosemite/Plan-Your-Trip/Accommodation-Search/Results';
          }
        })
      };
    },
    async evaluate() {
      return [{ roomName: 'Standard King', priceText: '$297.06' }];
    }
  };
  const search = { propertyCode: 'Y', rooms: 1, adults: 2, children: 0 };

  await scraper.searchOnce(page, { ...search, checkIn: '2027-06-07', checkOut: '2027-06-08' });
  const second = await scraper.searchOnce(page, { ...search, checkIn: '2027-06-08', checkOut: '2027-06-09' });

  assert.deepEqual(submittedDates, [
    ['06/07/2027', '06/08/2027'],
    ['06/08/2027', '06/09/2027']
  ]);
  assert.equal(second[0].roomName, 'Standard King');
});
