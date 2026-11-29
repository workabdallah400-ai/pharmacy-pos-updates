/**
 * Pure, immutable POS cart helpers.
 *
 * Keeps React state updates strictly immutable (safe under React.StrictMode
 * double-invocations), validates multi-unit stock when changing quantities or
 * toggling unit tiers, merges duplicate `(id, unitType)` lines, and prevents
 * NaN prices when price_strip/price_box are null/undefined.
 */
import { getUnitDisplayInfo } from './pharmacyUnits.js';

export function getUnitDimensions(med) {
  const spb = Math.max(1, parseInt(med?.strips_per_box, 10) || 1);
  const ups = Math.max(1, parseInt(med?.units_per_strip, 10) || 1);
  return { spb, ups, perBox: spb * ups };
}

export function getUnitMultiplier(med, unitType) {
  const { spb, ups, perBox } = getUnitDimensions(med);
  if (unitType === 'box') return perBox;
  if (unitType === 'strip') return ups;
  return 1;
}

export function getTotalAvailableUnits(med) {
  const { spb, ups, perBox } = getUnitDimensions(med);
  const boxes = Math.max(0, parseInt(med?.stock_boxes, 10) || 0);
  const strips = Math.max(0, parseInt(med?.stock_strips, 10) || 0);
  const units = Math.max(0, parseInt(med?.stock_units, 10) || 0);
  return (boxes * perBox) + (strips * ups) + units;
}

export function computeUnitPrice(medicine, unitType) {
  const { spb, ups, perBox } = getUnitDimensions(medicine);
  const priceBox = Math.max(0, Number(medicine?.price_box) || 0);
  const rawStrip = Number(medicine?.price_strip);
  const priceStrip = Number.isFinite(rawStrip) && rawStrip > 0 ? rawStrip : (priceBox / spb);
  const rawUnit = Number(medicine?.price_unit);
  const priceUnit = Number.isFinite(rawUnit) && rawUnit > 0
    ? rawUnit
    : (priceStrip > 0 ? priceStrip / ups : priceBox / perBox);

  let chosen = priceBox;
  if (unitType === 'strip') chosen = priceStrip;
  else if (unitType === 'unit') chosen = priceUnit;

  return Number.isFinite(chosen) ? Math.round(chosen * 100) / 100 : 0;
}

export function addCartItemImmutable(prevCart, medicine, unitType = 'box') {
  const existingIdx = prevCart.findIndex(
    (item) => item.id === medicine.id && item.unitType === unitType
  );
  const unitPrice = computeUnitPrice(medicine, unitType);

  if (existingIdx > -1) {
    return prevCart.map((item, idx) =>
      idx === existingIdx
        ? { ...item, quantity: (Number(item.quantity) || 0) + 1 }
        : item
    );
  }

  return [
    ...prevCart,
    {
      ...medicine,
      unitType,
      unitPrice,
      quantity: 1
    }
  ];
}

export function toggleCartItemUnitImmutable(prevCart, index) {
  const item = prevCart[index];
  if (!item) return { nextCart: prevCart, error: '' };

  const { spb } = getUnitDimensions(item);
  const unitInfo = getUnitDisplayInfo(item.unit_type);
  const hasStrip = unitInfo.hasMidUnit;

  let nextUnit = 'box';
  if (item.unitType === 'box') {
    nextUnit = (hasStrip && spb > 1) ? 'strip' : 'unit';
  } else if (item.unitType === 'strip') {
    nextUnit = 'unit';
  } else {
    nextUnit = 'box';
  }

  const totalAvailable = getTotalAvailableUnits(item);
  const nextMultiplier = getUnitMultiplier(item, nextUnit);
  const otherUnits = prevCart
    .filter((it, idx) => it.id === item.id && idx !== index)
    .reduce((sum, it) => sum + ((Number(it.quantity) || 0) * getUnitMultiplier(it, it.unitType)), 0);

  const qty = Math.max(1, Number(item.quantity) || 1);
  if (otherUnits + (qty * nextMultiplier) > totalAvailable) {
    return {
      nextCart: prevCart,
      error: `❌ الرصيد المتاح بالمخزن لا يكفي للتحويل إلى (${nextUnit === 'box' ? 'علبة' : nextUnit === 'strip' ? 'شريط' : 'وحدة'})!`
    };
  }

  const newPrice = computeUnitPrice(item, nextUnit);
  const duplicateIdx = prevCart.findIndex(
    (it, idx) => idx !== index && it.id === item.id && it.unitType === nextUnit
  );

  if (duplicateIdx > -1) {
    // Merge into existing line of the same (id, nextUnit) so keys stay unique
    const merged = prevCart
      .map((it, idx) =>
        idx === duplicateIdx
          ? { ...it, quantity: (Number(it.quantity) || 0) + qty, unitPrice: newPrice }
          : it
      )
      .filter((_, idx) => idx !== index);
    return { nextCart: merged, error: '' };
  }

  const nextCart = prevCart.map((it, idx) =>
    idx === index
      ? { ...it, unitType: nextUnit, unitPrice: newPrice }
      : it
  );
  return { nextCart, error: '' };
}

export function updateCartItemQtyImmutable(prevCart, index, delta) {
  const item = prevCart[index];
  if (!item) return { nextCart: prevCart, error: '' };

  const newQty = (Number(item.quantity) || 0) + delta;
  if (newQty <= 0) {
    return { nextCart: prevCart.filter((_, idx) => idx !== index), error: '' };
  }

  const totalAvailable = getTotalAvailableUnits(item);
  const itemMultiplier = getUnitMultiplier(item, item.unitType);
  const otherUnits = prevCart
    .filter((it, idx) => it.id === item.id && idx !== index)
    .reduce((sum, it) => sum + ((Number(it.quantity) || 0) * getUnitMultiplier(it, it.unitType)), 0);

  if (delta > 0 && (otherUnits + (newQty * itemMultiplier) > totalAvailable)) {
    return {
      nextCart: prevCart,
      error: '❌ لا يمكن زيادة الكمية: إجمالي الرصيد المتاح بالمخزن نفد!'
    };
  }

  const nextCart = prevCart.map((it, idx) =>
    idx === index ? { ...it, quantity: newQty } : it
  );
  return { nextCart, error: '' };
}

export function setCartItemDirectQtyImmutable(prevCart, index, rawVal) {
  const item = prevCart[index];
  if (!item) return { nextCart: prevCart, error: '' };

  const num = parseInt(rawVal, 10);
  if (isNaN(num) || num <= 0) {
    const nextCart = prevCart.map((it, idx) =>
      idx === index ? { ...it, quantity: 1 } : it
    );
    return { nextCart, error: '' };
  }

  const totalAvailable = getTotalAvailableUnits(item);
  const itemMultiplier = getUnitMultiplier(item, item.unitType);
  const otherUnits = prevCart
    .filter((it, idx) => it.id === item.id && idx !== index)
    .reduce((sum, it) => sum + ((Number(it.quantity) || 0) * getUnitMultiplier(it, it.unitType)), 0);

  const maxAllowed = Math.floor(Math.max(0, totalAvailable - otherUnits) / itemMultiplier);
  if (num > maxAllowed) {
    const clamped = Math.max(1, maxAllowed);
    const nextCart = prevCart.map((it, idx) =>
      idx === index ? { ...it, quantity: clamped } : it
    );
    return {
      nextCart,
      error: `❌ الرصيد المتاح بالمخزن (${maxAllowed}) فقط!`
    };
  }

  const nextCart = prevCart.map((it, idx) =>
    idx === index ? { ...it, quantity: num } : it
  );
  return { nextCart, error: '' };
}
