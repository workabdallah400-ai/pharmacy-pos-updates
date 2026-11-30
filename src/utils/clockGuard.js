/**
 * Live In-Session Clock & Timezone Tamper Guard for PharmacyPOS (100% offline).
 *
 * - Compares UTC wall clock (`Date.now()`) against monotonic uptime (`performance.now()`).
 * - Monitors Windows TimeZone (`Intl.DateTimeFormat().resolvedOptions().timeZone`)
 *   and offset (`getTimezoneOffset()`), so switching Cairo -> USA / UTC+8 is caught
 *   immediately, while automatic Egypt DST (±60m inside the same Africa/Cairo zone)
 *   never false-triggers.
 * - Automatically recovers the moment the user restores the clock & timezone back to
 *   the original values.
 */

function currentTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (_) {
    return '';
  }
}

export function createClockGuard({
  initialWallMs = Date.now(),
  initialPerfMs = typeof performance !== 'undefined' ? performance.now() : 0,
  initialTimeZone = currentTimeZone(),
  initialTzOffsetMin = new Date().getTimezoneOffset(),
  toleranceMs = 2 * 60 * 1000
} = {}) {
  let anchorWallMs = initialWallMs;
  let anchorPerfMs = initialPerfMs;
  const anchorTimeZone = String(initialTimeZone || '');
  const anchorTzOffsetMin = Number.isFinite(Number(initialTzOffsetMin)) ? Number(initialTzOffsetMin) : 0;
  let tampered = false;
  let reason = null;

  const isTimezoneTampered = (nowTimeZone, nowTzOffsetMin) => {
    const cleanTz = String(nowTimeZone || '');
    if (anchorTimeZone && cleanTz && cleanTz !== anchorTimeZone) return true;
    const offsetDiff = Math.abs(Number(nowTzOffsetMin) - anchorTzOffsetMin);
    // Automatic Egypt DST shifts by 60 min within the same zone; anything > 60m is a manual zone change
    if (Number.isFinite(offsetDiff) && offsetDiff > 60) return true;
    return false;
  };

  const check = ({
    nowWallMs = Date.now(),
    nowPerfMs = typeof performance !== 'undefined' ? performance.now() : 0,
    nowTimeZone = currentTimeZone(),
    nowTzOffsetMin = new Date().getTimezoneOffset(),
    allowForwardResume = false
  } = {}) => {
    const elapsedPerfMs = Math.max(0, nowPerfMs - anchorPerfMs);
    const expectedWallMs = anchorWallMs + elapsedPerfMs;
    const driftMs = nowWallMs - expectedWallMs;
    const tzBad = isTimezoneTampered(nowTimeZone, nowTzOffsetMin);

    if (tampered) {
      if (!tzBad && Math.abs(driftMs) <= toleranceMs) {
        tampered = false;
        reason = null;
        anchorWallMs = nowWallMs;
        anchorPerfMs = nowPerfMs;
        return { ok: true, tampered: false, recovered: true, expectedWallMs };
      }
      return {
        ok: false,
        tampered: true,
        reason: tzBad ? 'TIMEZONE' : reason,
        expectedWallMs,
        driftMs
      };
    }

    if (tzBad) {
      tampered = true;
      reason = 'TIMEZONE';
      return { ok: false, tampered: true, reason, expectedWallMs, driftMs };
    }

    if (allowForwardResume && driftMs > 0) {
      anchorWallMs = nowWallMs;
      anchorPerfMs = nowPerfMs;
      return { ok: true, tampered: false, recovered: false, expectedWallMs: nowWallMs };
    }

    if (driftMs < -toleranceMs) {
      tampered = true;
      reason = 'BACKWARD';
      return { ok: false, tampered: true, reason, expectedWallMs, driftMs };
    }

    if (driftMs > toleranceMs) {
      tampered = true;
      reason = 'FORWARD';
      return { ok: false, tampered: true, reason, expectedWallMs, driftMs };
    }

    return { ok: true, tampered: false, recovered: false, expectedWallMs };
  };

  return { check };
}
