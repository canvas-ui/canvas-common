const day = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = 86400000;

// Find the first instant of each local day independently. DST transitions can
// change the length of a day or skip midnight itself.
export function calendarFilters(timezone = 'UTC') {
  let formatter;
  if (timezone !== 'UTC') {
    try {
      // Swedish short dates use sortable ISO year-month-day order.
      formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short' });
    } catch {
      throw new Error('Invalid timezone. Use an IANA name such as Europe/Bratislava.');
    }
  }

  function boundary(value, end) {
    if (!day.test(value)) return value;
    const date = Date.parse(value);
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== value) {
      throw new Error(`Invalid calendar date ${value}. Use YYYY-MM-DD.`);
    }
    const midnight = date + (end ? dayMs : 0);
    if (!formatter) return new Date(midnight - (end ? 1 : 0)).toISOString();
    const target = new Date(midnight).toISOString().slice(0, 10);
    let low = midnight - dayMs;
    let high = midnight + dayMs;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (formatter.format(mid) < target) low = mid + 1;
      else high = mid;
    }
    return new Date(low - (end ? 1 : 0)).toISOString();
  }

  return token => {
    const match = /^([+!]?\s*t:(?:crud:[^:]+|[^:]+):)(.+)$/.exec(token.trim());
    if (!match) return token;
    const [, prefix, interval] = match;
    const parts = interval.split('..');
    if (parts.length > 2 || !parts.some(value => day.test(value))) return token;
    const [start, end = start] = parts;
    if (day.test(start) && day.test(end) && start > end) {
      throw new Error('Invalid date range. Start must be on or before end.');
    }
    return prefix + boundary(start, false) + '..' + boundary(end, true);
  };
}
