/**
 * Live In-Session Clock Tamper Guard for PharmacyPOS (100% offline, UTC-based).
 *
 * - Compares UTC wall clock (`Date.now()`) against monotonic uptime (`performance.now()`).
 * - Immune to Egypt Summer/Winter DST transitions (DST changes local offset, NOT UTC).
 * - Detects BOTH backward rollbacks (> toleranceMs) AND sudden forward jumps (> toleranceMs)
 *   while the app is running, freezing the true anchor so the cashier cannot lock out
 *   future normal runs or bypass expiry.
 * - Automatically recovers the moment the user restores the Windows clock back to
 *   within ±toleranceMs of the original expected time.
 */

export function createClockGuard({
  initialWallMs = Date.now(),
  initialPerfMs = typeof performance !== 'undefined' ? performance.now() : 0,
  toleranceMs = 2 * 60 * 1000
} = {}) {
  let anchorWallMs = initialWallMs;
  let anchorPerfMs = initialPerfMs;
  let tampered = false;
  let reason = null;

  const check = ({
    nowWallMs = Date.now(),
    nowPerfMs = typeof performance !== 'undefined' ? performance.now() : 0,
    allowForwardResume = false
  } = {}) => {
    const elapsedPerfMs = Math.max(0, nowPerfMs - anchorPerfMs);
    const expectedWallMs = anchorWallMs + elapsedPerfMs;
    const driftMs = nowWallMs - expectedWallMs;

    if (tampered) {
      if (Math.abs(driftMs) <= toleranceMs) {
        tampered = false;
        reason = null;
        anchorWallMs = nowWallMs;
        anchorPerfMs = nowPerfMs;
        return { ok: true, tampered: false, recovered: true, expectedWallMs };
      }
      return { ok: false, tampered: true, reason, expectedWallMs, driftMs };
    }

    if (allowForwardResume && driftMs > 0) {
      // Real Windows Sleep/Hibernate resumed: re-anchor cleanly without false alarm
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
