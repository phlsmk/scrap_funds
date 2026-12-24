'use strict';
// Screenshots of the app's connected states, driven by the mock exchange.
//
//   node tests/screens.cjs [output directory]
//
// Phone viewport (390 x 844) at device scale factor 1, then three of the
// tightest screens again on a small phone (320 x 568). Nothing touches the network.

const fs = require('node:fs');
const path = require('node:path');
const { serve } = require('./serve.cjs');
const h = require('./helpers.cjs');
const { BTC, ETH, SOL, MockExchange, screen, marketPage, sheet, sleep } = h;

const SMALL = { width: 320, height: 568 };

const OUT = path.resolve(process.argv[2] || process.env.SHOTS_DIR || path.join(require('os').tmpdir(), 'punt-screens'));
const MIN = 60000;
const HOUR = 60 * MIN;

/** An account that has been trading for a few days. */
function seededExchange() {
  const mock = new MockExchange({ balance: 12500 });
  mock.setPrice(BTC, 50000, { bid: 49999.5, ask: 50000 });
  mock.setPrice(ETH, 2000, { bid: 1999.9, ask: 2000 });
  mock.setPrice(SOL, 60, { bid: 59.99, ask: 60 });
  mock.seedPosition(ETH, -1.5, 2068.4); // a short in profit
  mock.seedPosition(SOL, 40, 61.25); // a long under water
  mock.placeOrder('buy', { instrument_name: SOL, amount: 25, type: 'limit', price: 57.5, label: 'punt-seed1' });
  mock.addTrades([
    { instrument_name: SOL, direction: 'buy', amount: 40, price: 61.25, ageMs: 50 * MIN },
    { instrument_name: ETH, direction: 'sell', amount: 1.5, price: 2068.4, ageMs: 3 * HOUR },
    { instrument_name: BTC, direction: 'sell', amount: 0.015, price: 50420, ageMs: 7 * HOUR, profit_loss: 18.3, reduce_only: true },
    { instrument_name: BTC, direction: 'buy', amount: 0.015, price: 49200, ageMs: 11 * HOUR },
    { instrument_name: 'NVDA_USDC-PERPETUAL', direction: 'buy', amount: 2, price: 136.9, ageMs: 27 * HOUR, profit_loss: -6.42, reduce_only: true },
    { instrument_name: 'NVDA_USDC-PERPETUAL', direction: 'sell', amount: 2, price: 133.69, ageMs: 31 * HOUR },
    { instrument_name: 'GOLD_USDC-PERPETUAL', direction: 'sell', amount: 0.2, price: 3642.5, ageMs: 52 * HOUR, profit_loss: 9.9, reduce_only: true },
    { instrument_name: 'GOLD_USDC-PERPETUAL', direction: 'buy', amount: 0.2, price: 3593, ageMs: 58 * HOUR },
  ]);
  return mock;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const browser = await h.launchBrowser();
  const written = [];
  try {
    const mock = seededExchange();
    const app = await h.openApp(browser, server.url, { mock, deviceScaleFactor: 1 });
    const { page } = app;
    const shot = async (name) => {
      await page.evaluate(() => document.fonts && document.fonts.ready);
      await h.settle(page);
      await sleep(450); // sheets and pages ease into place
      const file = path.join(OUT, name + '.png');
      await page.screenshot({ path: file });
      written.push(file);
    };

    await h.waitConnected(app);
    await h.expectText(screen(page).locator('.wallet'), 'open P&L');
    await shot('01-markets-with-wallet');

    // ---- ticket and fill
    await h.openMarket(app, 'BTC');
    await h.openTicket(page, 'Long');
    await h.typeKeys(page, '1500');
    await h.expectText(sheet(page).locator('.ticket-lines'), 'needs $30.00');
    await shot('02-ticket-connected');
    await h.slideTouch(page);
    await sheet(page).locator('.result').waitFor();
    await shot('03-fill-result');
    await h.closeResult(page);

    // ---- market page with the position card
    mock.setPrice(BTC, 50640, { bid: 50639.5, ask: 50640 });
    const card = marketPage(page).locator('.card-press');
    await h.expectText(card, '+$19.20');
    await card.scrollIntoViewIfNeeded();
    await marketPage(page).locator('.page-scroll').evaluate((el) => (el.scrollTop = Math.max(0, el.scrollTop - 40)));
    await shot('04-market-with-position');

    // ---- take profit and stop loss
    await card.tap();
    await sheet(page).getByRole('button', { name: 'Add Take profit' }).tap();
    await sheet(page).locator('.keypad').waitFor();
    await h.settle(page);
    await h.typeKeys(page, '52500');
    await h.expectText(sheet(page).locator('.amount-sub'), 'Closes the position for about');
    await shot('05-trigger-sheet');
    await sheet(page).locator('.sheet-foot button').tap();
    await h.expectText(sheet(page), 'Take profit Closes at market');
    await sheet(page).getByRole('button', { name: 'Add Stop loss' }).tap();
    await sheet(page).locator('.keypad').waitFor();
    await h.settle(page);
    await sheet(page).locator('.quick').getByRole('button', { name: '−2%' }).tap();
    await sheet(page).locator('.sheet-foot button').tap();
    await h.expectText(sheet(page), 'Stop loss Closes at market');
    await h.expectGone(page.locator('.toasts .toast'), { timeout: 12000 });
    await shot('06-position-sheet-with-tp-sl');

    // ---- close sheet
    await h.openCloseSheet(page);
    await sheet(page).locator('.quick').getByRole('button', { name: '50%', exact: true }).tap();
    await shot('07-close-sheet');
    await h.pressEscape(page);
    await h.expectGone(page.locator('.sheet-layer'));

    // ---- tabs
    await page.goBack();
    await h.expectGone(page.locator('.page'));
    await h.switchTab(page, 'Portfolio');
    await h.expectText(screen(page), 'Open orders 3');
    await shot('08-portfolio-positions-and-orders');
    await screen(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await shot('09-portfolio-open-orders');
    await page.evaluate(() => window.scrollTo(0, 0));
    await h.switchTab(page, 'Activity');
    await screen(page).locator('[role="listitem"]').first().waitFor();
    await shot('10-activity');
    await h.switchTab(page, 'Account');
    await h.expectText(screen(page), 'Connected');
    await shot('11-account');

    h.assertNoErrors(app);
    await app.close();

    // ---- the same account on a small phone: the screens with the least room to spare
    const smallMock = seededExchange();
    smallMock.placeOrder('buy', { instrument_name: ETH, amount: 1.5, type: 'stop_market', trigger: 'mark_price', trigger_price: 2150, reduce_only: true, label: 'punt-sl-seed1' });
    const small = await h.openApp(browser, server.url, { mock: smallMock, deviceScaleFactor: 1, viewport: SMALL });
    const shotSmall = async (name) => {
      await small.page.evaluate(() => document.fonts && document.fonts.ready);
      await h.settle(small.page);
      await sleep(450);
      const file = path.join(OUT, name + '.png');
      await small.page.screenshot({ path: file });
      written.push(file);
    };
    await h.waitConnected(small);
    await h.openMarket(small, 'BTC');
    await h.openTicket(small.page, 'Long');
    await h.typeKeys(small.page, '1500');
    await sheet(small.page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    await h.expectText(sheet(small.page).locator('.field'), 'Limit price $49,999.5');
    await h.expectText(sheet(small.page).locator('.ticket-lines'), 'needs $30.00');
    await shotSmall('12-small-ticket-limit');
    await h.pressEscape(small.page);
    await h.expectGone(small.page.locator('.sheet-layer'));
    await small.page.goto(small.url('#/portfolio'));
    await h.expectText(screen(small.page), 'Open orders 2');
    await shotSmall('13-small-portfolio');
    await screen(small.page).locator('.card-press').filter({ has: small.page.locator('.pos-name', { hasText: /^ETH\b/ }) }).tap();
    await h.expectText(sheet(small.page), 'Stop loss Closes at market when mark hits $2,150.00');
    await shotSmall('14-small-position-sheet');
    h.assertNoErrors(small);
    await small.close();
  } finally {
    await browser.close();
    await server.close();
  }
  for (const f of written) console.log(f);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
