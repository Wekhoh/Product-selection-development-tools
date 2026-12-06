import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVerifiedComparableDemandMetric } from '../src/comparable-demand.mjs';
import { calendarMonthWindow, selectionObservationWindow, trailing30DayWindow } from '../src/observations.mjs';
import { checkProperty } from './helpers/property.mjs';

const monthKey = (year, month) => `${year}-${String(month).padStart(2, '0')}`;
const isoTime = millis => new Date(millis).toISOString();

function shiftDay(day, days) {
  const [year, month, date] = day.split('-').map(Number);
  return isoTime(Date.UTC(year, month - 1, date + days)).slice(0, 10);
}

function daysInMonth(year, month) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

test('marketplace batch windows preserve local calendar days and exact instant boundaries', async () => {
  // UTC instants of historical local midnights, including both sides of Pacific DST changes.
  const midnights = [
    '2024-02-29T08:00:00Z', '2024-03-10T08:00:00Z', '2024-03-11T07:00:00Z',
    '2024-11-03T07:00:00Z', '2024-11-04T08:00:00Z', '2026-12-05T08:00:00Z', '2027-01-01T08:00:00Z',
  ].map(instant => ({ instant, offset: 'Z', offsetHours: 0, day: instant.slice(0, 10) }));
  // A historical import explicitly pinned its recorded cutoff to the batch's Beijing offset.
  midnights.push({ instant: '2026-11-27T16:00:00Z', offset: '+08:00', offsetHours: 8, day: '2026-11-28' });
  let nextBoundary = 0;
  await checkProperty({
    name: 'marketplace batch calendar and instant inclusion',
    generate: rng => ({ boundary: midnights[nextBoundary++ % midnights.length], span: rng.int(1, 3_600_000) }),
    shrink: ({ boundary, span }) => span === 1 ? [] : [{ boundary, span: 1 }],
    check: ({ boundary: { instant, offset, offsetHours, day }, span }) => {
      const midnight = Date.parse(instant);
      const previousDay = shiftDay(day, -1);
      const atRecordedOffset = time => isoTime(time + offsetHours * 3_600_000).replace('Z', offset);
      const before = isoTime(midnight - span);
      const after = isoTime(midnight + span);
      const now = isoTime(midnight + 2 * span);
      const window = selectionObservationWindow({
        startedAt: atRecordedOffset(midnight - span), completedAt: atRecordedOffset(midnight + span), now,
      });
      assert.equal(window.observationDay(isoTime(midnight - 1)), previousDay);
      assert.equal(window.observationDay(isoTime(midnight)), day);
      assert.equal(window.containsObservation(isoTime(midnight - span - 1)), false);
      assert.equal(window.containsObservation(before, previousDay), true);
      assert.equal(window.containsObservation(after, previousDay), false);
      assert.equal(window.containsObservation(after, day), true);
      assert.equal(window.containsObservation(isoTime(midnight + span + 1)), false);
      assert.equal(window.cardAsOfDate({ observed_at: before, quotes_1688: [{ observed_at: after }] }, previousDay), day);
    },
  });
});

test('Gregorian months and trailing 30 marketplace days cover leap, short and year-end months', async () => {
  const edgeMonths = [[2024, 2], [2026, 2], [2026, 11], [2026, 12], [2100, 2]];
  await checkProperty({
    name: 'Gregorian month and trailing 30-day windows',
    generate: rng => {
      const [year, month] = rng.pick(edgeMonths);
      return { year, month, endOffset: rng.int(-3, 3) };
    },
    shrink: ({ year, month, endOffset }) => endOffset === 0 ? [] : [{ year, month, endOffset: 0 }],
    check: ({ year, month, endOffset }) => {
      const key = monthKey(year, month);
      const start = `${key}-01`;
      const end = `${key}-${daysInMonth(year, month)}`;
      const expectedMonth = { start, end, period: `${start}/${end}`, key: key.replace('-', '') };
      assert.deepEqual(calendarMonthWindow(key), expectedMonth);
      assert.deepEqual(calendarMonthWindow(expectedMonth.key), expectedMonth);
      const cardDay = shiftDay(end, endOffset);
      const first = shiftDay(cardDay, -29);
      const window = trailing30DayWindow(cardDay);
      assert.equal(window.period, `${first}/${cardDay}`);
      assert.equal(window.includes(first, cardDay), true);
      assert.equal(window.includes(shiftDay(first, -1), cardDay), false);
      assert.equal(window.includes(first, shiftDay(cardDay, 1)), false);
      assert.equal(window.includes(cardDay, first), false);
    },
  });
});

test('comparable demand admits equivalent US dates and timestamps only for current complete windows', async () => {
  await checkProperty({
    name: 'SellerSprite comparable demand windows',
    generate: rng => ({ year: rng.int(2023, 2028), month: rng.int(1, 12), units: rng.int(1, 1000) }),
    shrink: ({ year, month, units }) => units === 1 ? [] : [{ year, month, units: 1 }],
    check: ({ year, month, units }) => {
      const monthLabel = monthKey(year, month);
      const days = daysInMonth(year, month);
      const monthStart = `${monthLabel}-01`;
      const cardDay = `${monthLabel}-${days}`;
      // 04:00 UTC belongs to the previous US-marketplace calendar day throughout this date range.
      const asTimestamp = day => `${shiftDay(day, 1)}T04:00:00Z`;
      const base = { cursor: 0, hasMore: false, sort: 'monthly_sales_desc', items: [{ asin: 'B0SYNTEST1', units }] };
      const demand = pages => buildVerifiedComparableDemandMetric({ pages, cardDay });
      const archive = {
        ...base, dataMode: 'MONTHLY', dataMonth: monthLabel,
        periodStart: asTimestamp(monthStart), periodEnd: asTimestamp(cardDay),
      };
      const archivedDemand = demand([archive]);
      assert.equal(archivedDemand.supported, days === 30);
      assert.equal(archivedDemand.value, days === 30 ? units : null);

      const rollingStart = shiftDay(cardDay, -29);
      const rolling = { ...base, keyword: 'first', dataMode: 'NEAR_30_DAYS', periodStart: rollingStart, periodEnd: cardDay };
      const equivalent = {
        ...rolling, keyword: 'second', periodStart: asTimestamp(rollingStart), periodEnd: asTimestamp(cardDay),
        items: [{ asin: 'B0SYNTEST2', units }],
      };
      const current = demand([rolling, equivalent]);
      assert.equal(current.value, 2 * units);
      assert.equal(current.period, `${rollingStart}/${cardDay}`);
      const partial = { ...equivalent, periodStart: asTimestamp(shiftDay(rollingStart, 1)) };
      assert.equal(demand([partial]).supported, false);
    },
  });
});
