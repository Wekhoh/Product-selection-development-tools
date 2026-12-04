/**
 * Shared ISO-8601 date and calendar-month window helpers.
 */
function hasIsoDateShape(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function validIsoDate(value) {
  if (!hasIsoDateShape(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function orderedWindow(win, acceptsDate) {
  return Boolean(win && acceptsDate(win.from) && acceptsDate(win.through) && win.from <= win.through);
}

export function validIsoWindow(win) {
  return orderedWindow(win, validIsoDate);
}

export function monthsIn(fromOrWindow, through) {
  const window = typeof fromOrWindow === 'string' ? { from: fromOrWindow, through } : fromOrWindow;
  return monthsInIsoWindow(window);
}

export function monthsInIsoWindow(win) {
  return validIsoWindow(win) ? enumerateMonths(win) : [];
}

// The historical storage floor reads month labels even when a ledger contains an invalid day.
// Exact fee schedules continue to require valid calendar dates.
export function storageMonthsForLedger(win, fallbackMonths) {
  return orderedWindow(win, hasIsoDateShape) ? enumerateMonths(win) : fallbackMonths;
}

function enumerateMonths(win) {
  const months = [];
  let year = Number(win.from.slice(0, 4));
  let month = Number(win.from.slice(5, 7));
  const endYear = Number(win.through.slice(0, 4));
  const endMonth = Number(win.through.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(month);
    if (months.length === 12) break;
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  return months;
}

export function calendarDaysBetweenIso(earlierIso, laterIso) {
  if (!validIsoDate(earlierIso) || !validIsoDate(laterIso)) return null;
  const a = Date.parse(`${earlierIso}T00:00:00Z`);
  const b = Date.parse(`${laterIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
