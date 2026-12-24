// js/lib/format.js: clock, date and day-heading text. The headings are
// checked in several time zones (by switching process.env.TZ) and across
// every day of a year, so daylight-saving changes cannot hide.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fmtClock, fmtDate, fmtDateTime, fmtDayHeading } from '../../js/lib/format.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ZONES = [
  'UTC',
  'America/New_York', // DST in March and November
  'Europe/London', // DST in March and October
  'Asia/Kolkata', // +05:30, no DST
  'Pacific/Auckland', // southern-hemisphere DST
  'Australia/Lord_Howe', // a 30-minute DST shift
  'America/St_Johns', // -03:30 with DST
  'America/Havana', // DST starts at local midnight, so that midnight does not exist
  'Pacific/Kiritimati', // +14:00
  'Pacific/Pago_Pago', // -11:00
];

const ORIGINAL_TZ = process.env.TZ;

/**
 * Run `fn` with the process in another time zone. Returns false, without
 * running it, when this runtime ignores TZ changes or lacks the zone data.
 */
function inZone(zone, fn) {
  process.env.TZ = zone;
  try {
    const winter = new Date(2026, 0, 15, 12).getTimezoneOffset();
    const summer = new Date(2026, 6, 15, 12).getTimezoneOffset();
    if (zone !== 'UTC' && winter === 0 && summer === 0) return false;
    fn();
    return true;
  } finally {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ;
    else process.env.TZ = ORIGINAL_TZ;
  }
}

const at = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();

describe('fmtClock, fmtDate, fmtDateTime', () => {
  test('24-hour clock with leading zeros', () => {
    assert.equal(fmtClock(at(2026, 1, 5, 9, 7)), '09:07');
    assert.equal(fmtClock(at(2026, 1, 5, 0, 0)), '00:00');
    assert.equal(fmtClock(at(2026, 1, 5, 23, 59, 59, 999)), '23:59');
    assert.equal(fmtClock(at(2026, 1, 5, 12, 30)), '12:30');
    assert.equal(fmtClock(new Date(2026, 0, 5, 18, 5)), '18:05');
  });

  test('day and short month, with the year only on request', () => {
    assert.equal(fmtDate(at(2026, 1, 5)), '5 Jan');
    assert.equal(fmtDate(at(2026, 12, 31, 23, 59)), '31 Dec');
    assert.equal(fmtDate(at(2026, 1, 5), { year: true }), '5 Jan 2026');
    assert.equal(fmtDate(at(2024, 2, 29), { year: true }), '29 Feb 2024');
    for (let m = 1; m <= 12; m++) assert.equal(fmtDate(at(2026, m, 15)), `15 ${MONTHS[m - 1]}`);
  });

  test('date and time together', () => {
    assert.equal(fmtDateTime(at(2026, 1, 5, 9, 7)), '5 Jan, 09:07');
    assert.equal(fmtDateTime(at(2026, 11, 30, 23, 1)), '30 Nov, 23:01');
  });
});

describe('fmtDayHeading', () => {
  test('Today, Yesterday, then a date', () => {
    const now = at(2026, 6, 15, 14, 30);
    assert.equal(fmtDayHeading(at(2026, 6, 15, 14, 29), now), 'Today');
    assert.equal(fmtDayHeading(at(2026, 6, 15, 0, 0, 0, 0), now), 'Today');
    assert.equal(fmtDayHeading(at(2026, 6, 14, 23, 59, 59, 999), now), 'Yesterday');
    assert.equal(fmtDayHeading(at(2026, 6, 14, 0, 0), now), 'Yesterday');
    assert.equal(fmtDayHeading(at(2026, 6, 13, 23, 59, 59, 999), now), '13 Jun');
    assert.equal(fmtDayHeading(at(2026, 3, 3, 12), now), '3 Mar');
    assert.equal(fmtDayHeading(at(2026, 1, 1, 0, 0), now), '1 Jan');
  });

  test('it is the calendar day that counts, not 24 hours', () => {
    // two minutes apart, different days
    assert.equal(fmtDayHeading(at(2026, 6, 14, 23, 59), at(2026, 6, 15, 0, 1)), 'Yesterday');
    // almost 48 hours apart, still only "yesterday"
    assert.equal(fmtDayHeading(at(2026, 6, 14, 0, 0, 1), at(2026, 6, 15, 23, 59, 59)), 'Yesterday');
    // almost 24 hours apart, same day
    assert.equal(fmtDayHeading(at(2026, 6, 15, 0, 0, 1), at(2026, 6, 15, 23, 59, 59)), 'Today');
    // just over 24 hours apart but two calendar days back
    assert.equal(fmtDayHeading(at(2026, 6, 13, 23, 59), at(2026, 6, 15, 0, 1)), '13 Jun');
  });

  test('across a month boundary and a leap day', () => {
    assert.equal(fmtDayHeading(at(2026, 5, 31, 22), at(2026, 6, 1, 1)), 'Yesterday');
    assert.equal(fmtDayHeading(at(2026, 5, 30, 22), at(2026, 6, 1, 1)), '30 May');
    assert.equal(fmtDayHeading(at(2028, 2, 29, 12), at(2028, 3, 1, 12)), 'Yesterday');
    assert.equal(fmtDayHeading(at(2028, 2, 28, 12), at(2028, 3, 1, 12)), '28 Feb');
    assert.equal(fmtDayHeading(at(2027, 2, 28, 12), at(2027, 3, 1, 12)), 'Yesterday');
  });

  test('across a year boundary: still Yesterday, and older dates gain their year', () => {
    const newYear = at(2027, 1, 1, 0, 30);
    assert.equal(fmtDayHeading(at(2027, 1, 1, 0, 5), newYear), 'Today');
    assert.equal(fmtDayHeading(at(2026, 12, 31, 23, 50), newYear), 'Yesterday');
    assert.equal(fmtDayHeading(at(2026, 12, 30, 23, 50), newYear), '30 Dec 2026');
    assert.equal(fmtDayHeading(at(2026, 1, 2, 12), newYear), '2 Jan 2026');
    assert.equal(fmtDayHeading(at(2025, 6, 15, 12), newYear), '15 Jun 2025');
    // within the same year there is no year, however long ago
    assert.equal(fmtDayHeading(at(2027, 1, 1, 12), at(2027, 12, 31, 12)), '1 Jan');
    assert.equal(fmtDayHeading(at(2026, 12, 31, 12), at(2027, 1, 2, 12)), '31 Dec 2026');
  });

  test('a timestamp from the future (a skewed clock) gets a date, never Today or Yesterday', () => {
    const now = at(2026, 6, 15, 23, 59);
    assert.equal(fmtDayHeading(at(2026, 6, 16, 0, 1), now), '16 Jun');
    assert.equal(fmtDayHeading(at(2026, 6, 17, 12), now), '17 Jun');
    assert.equal(fmtDayHeading(at(2027, 1, 1, 12), now), '1 Jan 2027');
    assert.equal(fmtDayHeading(at(2026, 6, 15, 23, 59, 30), now), 'Today'); // later the same day is still today
  });

  test('"now" defaults to the current time', () => {
    assert.equal(fmtDayHeading(Date.now()), 'Today');
    const yesterdayNoon = new Date();
    yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
    yesterdayNoon.setHours(12, 0, 0, 0);
    // (run a hair after local midnight on a DST day this is still yesterday's calendar date)
    assert.equal(fmtDayHeading(yesterdayNoon.getTime()), 'Yesterday');
  });

  test('accepts Date objects as well as millisecond timestamps', () => {
    assert.equal(fmtDayHeading(new Date(2026, 5, 14, 9), new Date(2026, 5, 15, 9)), 'Yesterday');
  });

  test('daylight-saving days in New York: the 23-hour and 25-hour days are still one day', (t) => {
    const ran = inZone('America/New_York', () => {
      // sanity: the zone really is in effect and really shifts
      assert.equal(new Date(2026, 0, 15, 12).getTimezoneOffset(), 300);
      assert.equal(new Date(2026, 6, 15, 12).getTimezoneOffset(), 240);
      // clocks go forward on 8 March 2026 (a 23-hour day)
      assert.equal(fmtDayHeading(at(2026, 3, 8, 0, 10), at(2026, 3, 9, 0, 30)), 'Yesterday');
      assert.equal(fmtDayHeading(at(2026, 3, 8, 0, 30), at(2026, 3, 8, 23, 0)), 'Today');
      assert.equal(fmtDayHeading(at(2026, 3, 7, 23, 59), at(2026, 3, 8, 3, 30)), 'Yesterday');
      assert.equal(fmtDayHeading(at(2026, 3, 7, 12), at(2026, 3, 9, 12)), '7 Mar');
      assert.equal(fmtDayHeading(at(2026, 3, 8, 12), at(2026, 3, 10, 0, 0)), '8 Mar');
      // clocks go back on 1 November 2026 (a 25-hour day)
      assert.equal(fmtDayHeading(at(2026, 11, 1, 0, 10), at(2026, 11, 2, 0, 30)), 'Yesterday');
      assert.equal(fmtDayHeading(at(2026, 11, 1, 0, 30), at(2026, 11, 1, 23, 59)), 'Today');
      assert.equal(fmtDayHeading(at(2026, 10, 31, 23, 59), at(2026, 11, 1, 1, 30)), 'Yesterday');
      assert.equal(fmtDayHeading(at(2026, 10, 31, 12), at(2026, 11, 2, 0, 0)), '31 Oct');
      assert.equal(fmtDayHeading(at(2026, 11, 1, 23, 59), at(2026, 11, 3, 0, 0)), '1 Nov');
    });
    if (!ran) t.skip('this runtime does not apply process.env.TZ changes');
  });

  for (const zone of ZONES) {
    test(`every day of 2026 and 2027 in ${zone}: Today, Yesterday and dated headings`, (t) => {
      const ran = inZone(zone, () => {
        for (let n = 0; n < 730; n++) {
          const day = new Date(2026, 0, 1 + n); // local calendar day D
          const [y, mo, d] = [day.getFullYear(), day.getMonth() + 1, day.getDate()];
          const prev = new Date(2026, 0, n);
          const prev2 = new Date(2026, 0, n - 1);
          const ctx = `${zone} ${y}-${mo}-${d}`;

          // the first and last instants of D are both "Today" from anywhere within D
          assert.equal(fmtDayHeading(at(y, mo, d, 0, 0, 0), at(y, mo, d, 23, 59, 59, 999)), 'Today', ctx);
          assert.equal(fmtDayHeading(at(y, mo, d, 23, 59, 59), at(y, mo, d, 12)), 'Today', ctx);

          // the last instant of D-1 is "Yesterday" at the first instant of D, and so is its first at D's last
          const [py, pmo, pd] = [prev.getFullYear(), prev.getMonth() + 1, prev.getDate()];
          assert.equal(fmtDayHeading(at(py, pmo, pd, 23, 59, 59, 999), at(y, mo, d, 0, 0, 1)), 'Yesterday', ctx);
          assert.equal(fmtDayHeading(at(py, pmo, pd, 0, 0, 1), at(y, mo, d, 23, 59, 59)), 'Yesterday', ctx);
          assert.equal(fmtDayHeading(at(py, pmo, pd, 12), at(y, mo, d, 12)), 'Yesterday', ctx);

          // D-2 is a date, with its year only when that differs from the year of "now"
          const [qy, qmo, qd] = [prev2.getFullYear(), prev2.getMonth() + 1, prev2.getDate()];
          const want = `${qd} ${MONTHS[qmo - 1]}` + (qy !== y ? ` ${qy}` : '');
          assert.equal(fmtDayHeading(at(qy, qmo, qd, 23, 59, 59), at(y, mo, d, 0, 0, 1)), want, ctx);
          assert.equal(fmtDayHeading(at(qy, qmo, qd, 12), at(y, mo, d, 12)), want, ctx);

          // tomorrow is never Today or Yesterday
          const next = new Date(2026, 0, 2 + n);
          const heading = fmtDayHeading(at(next.getFullYear(), next.getMonth() + 1, next.getDate(), 0, 0, 1), at(y, mo, d, 23, 59, 59));
          assert.match(heading, /^\d{1,2} [A-Z][a-z]{2}( \d{4})?$/, ctx);
        }
      });
      if (!ran) t.skip('this runtime does not apply process.env.TZ changes');
    });
  }

  test('the same instant is grouped by the LOCAL day of whoever is looking', (t) => {
    const instant = Date.UTC(2026, 5, 15, 3, 0); // 03:00 UTC on 15 June
    const now = Date.UTC(2026, 5, 15, 20, 0); // 20:00 UTC the same day
    const seen = {};
    const zones = { UTC: 'Today', 'America/New_York': 'Yesterday', 'Pacific/Kiritimati': 'Yesterday', 'Asia/Kolkata': 'Yesterday' };
    // New York: 23:00 on the 14th vs 16:00 on the 15th. Kiritimati: 17:00 on the 15th vs 10:00 on the 16th.
    // Kolkata: 08:30 on the 15th vs 01:30 on the 16th.
    let applied = 0;
    for (const zone of Object.keys(zones)) {
      if (inZone(zone, () => (seen[zone] = fmtDayHeading(instant, now)))) applied++;
    }
    if (applied < Object.keys(zones).length) {
      t.skip('this runtime does not apply process.env.TZ changes');
      return;
    }
    assert.deepEqual(seen, zones);
  });
});
