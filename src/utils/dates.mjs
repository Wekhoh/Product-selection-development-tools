const EVIDENCE_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

function hasIsoDateShape(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function validIsoDate(value) {
  if (!hasIsoDateShape(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export function validEvidenceDate(value) {
  if (typeof value !== 'string' || !EVIDENCE_DATE_RE.test(value)) return false;
  const day = value.slice(0, 10);
  const parsedDay = Date.parse(`${day}T00:00:00Z`);
  return (
    Number.isFinite(Date.parse(value)) &&
    Number.isFinite(parsedDay) &&
    new Date(parsedDay).toISOString().slice(0, 10) === day
  );
}

// A date names its source day. Only an explicit offset makes a timestamp
// an instant that can be compared with the UTC observation window.
export function evidenceDay(value) {
  if (validIsoDate(value)) return value;
  return validEvidenceDate(value) ? new Date(value).toISOString().slice(0, 10) : null;
}

export function calendarDaysBetweenIso(earlierIso, laterIso) {
  if (!validIsoDate(earlierIso) || !validIsoDate(laterIso)) return null;
  const a = Date.parse(`${earlierIso}T00:00:00Z`);
  const b = Date.parse(`${laterIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
