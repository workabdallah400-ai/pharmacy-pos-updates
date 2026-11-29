/**
 * Business-day attribution helpers for PharmacyPOS.
 *
 * Core pharmacy rule:
 * - A shift NEVER auto-closes at midnight (00:00).
 * - A shift's business day is ALWAYS the Cairo calendar date on which the shift
 *   was OPENED (`opened_at`), even if it stays open past midnight and closes
 *   the next morning (e.g. opened Nov 29 17:00, closed Nov 30 02:00 => belongs
 *   100% to Nov 29).
 * - Every invoice, refund, expense, or purchase linked to a `shift_id` inherits
 *   that shift's business day in daily/monthly reports, while preserving its
 *   actual wall-clock timestamp on printed receipts.
 */

const REPORT_TZ = 'Africa/Cairo';

export function toBusinessDateKey(value) {
  if (!value) return '';
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const d = value instanceof Date ? value : new Date(str);
  if (Number.isNaN(d.getTime())) {
    const m = str.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: REPORT_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (y && m && day) return `${y}-${m}-${day}`;
  } catch (_) {}
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildShiftBusinessDayMap(shifts = []) {
  const map = new Map();
  if (!Array.isArray(shifts)) return map;
  for (const s of shifts) {
    if (!s || !s.id) continue;
    const day = toBusinessDateKey(s.opened_at || s.closed_at);
    if (day) map.set(String(s.id), day);
  }
  return map;
}

export function getBusinessDateKey(row, shiftBusinessDayMap = null) {
  if (!row || typeof row !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(row, 'opened_at') && !Object.prototype.hasOwnProperty.call(row, 'total_retail')) {
    return toBusinessDateKey(row.opened_at || row.closed_at);
  }
  const sid = row.shift_id != null ? String(row.shift_id) : '';
  if (sid && shiftBusinessDayMap && shiftBusinessDayMap.has(sid)) {
    return shiftBusinessDayMap.get(sid);
  }
  return toBusinessDateKey(row.created_at || row.date_time || row.date || row.opened_at || row.closed_at);
}

export function getActiveBusinessDay(currentShift = null, fallbackNow = new Date()) {
  if (currentShift && currentShift.status !== 'CLOSED' && currentShift.opened_at) {
    const shiftDay = toBusinessDateKey(currentShift.opened_at);
    if (shiftDay) return shiftDay;
  }
  return toBusinessDateKey(fallbackNow);
}
