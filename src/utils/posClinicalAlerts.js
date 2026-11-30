/**
 * Clinical Safety & Near-Expiry Clearance Helpers for PharmacyPOS.
 *
 * 1. Duplicate Active Ingredient Alert (`findDuplicateIngredientInCart`):
 *    Prevents dispensing two different brands with the same active ingredient
 *    in the same invoice without alerting the pharmacist/cashier.
 * 2. Near-Expiry Clearance Discount (`evaluateNearExpiryDiscount`):
 *    Flags items expiring within 90 days and suggests a clearance discount
 *    (<=30d: 20%, <=60d: 15%, <=90d: 10%).
 */

function extractIngredientTokens(genericName) {
  const raw = String(genericName || '').trim().toLowerCase();
  if (!raw) return [];
  return raw
    .split(/[+/;,،]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

export function findDuplicateIngredientInCart(cart = [], candidateMedicine = null) {
  if (!Array.isArray(cart) || !candidateMedicine) return null;
  const candidateId = Number(candidateMedicine.id);
  const candidateTokens = extractIngredientTokens(candidateMedicine.generic_name);
  if (candidateTokens.length === 0) return null;

  for (const item of cart) {
    if (!item || Number(item.id) === candidateId) continue;
    const itemTokens = extractIngredientTokens(item.generic_name);
    if (itemTokens.length === 0) continue;

    for (const token of candidateTokens) {
      if (itemTokens.some((it) => it === token || it.includes(token) || token.includes(it))) {
        return {
          existingItem: item,
          sharedIngredient: token
        };
      }
    }
  }
  return null;
}

function parseExpiryToDate(expiryStr) {
  const s = String(expiryStr || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = m[3] ? Number(m[3]) : new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return new Date(Date.UTC(y, mo - 1, d));
  }
  m = s.match(/^(\d{2})\/(\d{4})$/);
  if (m) {
    const mo = Number(m[1]);
    const y = Number(m[2]);
    const d = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return new Date(Date.UTC(y, mo - 1, d));
  }
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function evaluateNearExpiryDiscount(expiryStr, now = new Date()) {
  const expDate = parseExpiryToDate(expiryStr);
  if (!expDate) {
    return { isNearExpiry: false, isExpired: false, daysRemaining: null, suggestedDiscountPct: 0, badgeLabel: '' };
  }
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const expUtc = Date.UTC(expDate.getUTCFullYear(), expDate.getUTCMonth(), expDate.getUTCDate());
  const daysRemaining = Math.ceil((expUtc - todayUtc) / 86400000);

  if (daysRemaining < 0) {
    return { isNearExpiry: false, isExpired: true, daysRemaining, suggestedDiscountPct: 0, badgeLabel: 'منتهي الصلاحية' };
  }
  if (daysRemaining <= 30) {
    return {
      isNearExpiry: true,
      isExpired: false,
      daysRemaining,
      suggestedDiscountPct: 20,
      badgeLabel: `متبقي ${daysRemaining} يوم — مقترح خصم 20%`
    };
  }
  if (daysRemaining <= 60) {
    return {
      isNearExpiry: true,
      isExpired: false,
      daysRemaining,
      suggestedDiscountPct: 15,
      badgeLabel: `متبقي ${daysRemaining} يوم — مقترح خصم 15%`
    };
  }
  if (daysRemaining <= 90) {
    return {
      isNearExpiry: true,
      isExpired: false,
      daysRemaining,
      suggestedDiscountPct: 10,
      badgeLabel: `متبقي ${daysRemaining} يوم — مقترح خصم 10%`
    };
  }
  return { isNearExpiry: false, isExpired: false, daysRemaining, suggestedDiscountPct: 0, badgeLabel: '' };
}
