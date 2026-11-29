/**
 * Universal Pharmacy Barcode Scanner Engine (1D EAN/UPC/Code128 + 2D GS1 DataMatrix).
 *
 * Solves every real-world pharmacy barcode headache:
 * 1. Arabic/Persian Windows keyboard layout active when scanning:
 *    - Maps physical `event.code` (Digit0..9, Numpad0..9, KeyA..Z, punctuation) directly
 *      to English ASCII regardless of active OS language.
 *    - Also converts Arabic-Indic digits (٠-٩), Persian digits (۰-۹), and Arabic 101
 *      QWERTY characters (including multi-char ligatures لا/لأ/لإ/لآ) to ASCII.
 * 2. Egyptian Drug Authority (EDA) 2D GS1 DataMatrix boxes:
 *    - Parses AI (01) 14-digit GTIN (+ derives 13-digit EAN), AI (17) YYMMDD expiry
 *      (including day=00 -> last day of month), AI (10) batch/lot, and AI (21) serial.
 *    - Supports FNC1/GS (\u001D), symbology prefixes (]d2, ]C1, ]E0), and parentheses format.
 * 3. Global HID fast-burst capture:
 *    - Captures USB/wireless scanner bursts (< 55ms inter-key) even when the cashier's
 *      cursor isn't focused in the search input, while ignoring normal human typing.
 */

const GS = '\u001D';

const ARABIC_DIGITS_MAP = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
};

// Multi-character Arabic QWERTY ligatures must be replaced BEFORE single chars.
const ARABIC_LIGATURES_TO_EN = [
  ['لآ', 'B'],
  ['لأ', 'G'],
  ['لإ', 'T'],
  ['لا', 'b']
];

// Standard Windows Arabic (101) keyboard layout -> US QWERTY ASCII
const ARABIC_CHAR_TO_EN = {
  // Lower row / unshifted
  'ض': 'q', 'ص': 'w', 'ث': 'e', 'ق': 'r', 'ف': 't', 'غ': 'y', 'ع': 'u', 'ه': 'i', 'خ': 'o', 'ح': 'p', 'ج': '[', 'د': ']',
  'ش': 'a', 'س': 's', 'ي': 'd', 'ب': 'f', 'ل': 'g', 'ا': 'h', 'ت': 'j', 'ن': 'k', 'م': 'l', 'ك': ';', 'ط': "'",
  'ئ': 'z', 'ء': 'x', 'ؤ': 'c', 'ر': 'v', 'ى': 'n', 'ة': 'm', 'و': ',', 'ز': '.', 'ظ': '/', 'ذ': '`',
  // Shifted Arabic keys
  'َ': 'Q', 'ً': 'W', 'ُ': 'E', 'ٌ': 'R', 'إ': 'Y', '‘': 'U', '÷': 'I', '×': 'O', '؛': 'P',
  'ِ': 'A', 'ٍ': 'S', 'أ': 'H', 'ـ': 'J', '،': 'K', 'ْ': 'X', 'آ': 'N', '’': 'M'
};

const CODE_TO_PUNCTUATION = {
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
  Space: [' ', ' '],
  NumpadAdd: ['+', '+'],
  NumpadSubtract: ['-', '-'],
  NumpadMultiply: ['*', '*'],
  NumpadDivide: ['/', '/'],
  NumpadDecimal: ['.', '.']
};

const DIGIT_SHIFT_SYMBOLS = [')', '!', '@', '#', '$', '%', '^', '&', '*', '('];

/**
 * Convert a KeyboardEvent into its layout-independent US-ASCII character.
 * Works identically whether the OS keyboard is Arabic, English, French, etc.
 */
export function keyEventToAsciiChar(e) {
  if (!e) return '';
  if (e.ctrlKey || e.altKey || e.metaKey) return '';

  const code = String(e.code || '');
  const shift = Boolean(e.shiftKey);

  // Digits row
  const digitMatch = code.match(/^Digit([0-9])$/);
  if (digitMatch) {
    const d = Number(digitMatch[1]);
    return shift ? DIGIT_SHIFT_SYMBOLS[d] : String(d);
  }

  // Numpad digits
  const numpadMatch = code.match(/^Numpad([0-9])$/);
  if (numpadMatch) {
    return numpadMatch[1];
  }

  // Letters A-Z
  const keyMatch = code.match(/^Key([A-Z])$/);
  if (keyMatch) {
    return shift ? keyMatch[1] : keyMatch[1].toLowerCase();
  }

  // Punctuation
  if (CODE_TO_PUNCTUATION[code]) {
    return shift ? CODE_TO_PUNCTUATION[code][1] : CODE_TO_PUNCTUATION[code][0];
  }

  // GS1 FNC1 / Group Separator control char if emitted directly
  if (e.key === GS) return GS;

  // Fallback for synthetic events without `code`
  if (!code && typeof e.key === 'string' && e.key.length === 1) {
    return normalizeBarcodeInput(e.key);
  }

  return '';
}

/**
 * Normalize raw scanned barcode text (digits + Arabic keyboard chars + symbology prefix).
 */
export function normalizeBarcodeInput(raw) {
  let str = String(raw == null ? '' : raw);
  if (!str) return '';

  // Remove AIM symbology identifiers like ]d2, ]C1, ]E0, ]Q3 at start
  str = str.replace(/^\][A-Za-z][0-9]/, '');

  // Replace multi-character Arabic ligatures first
  for (const [ar, en] of ARABIC_LIGATURES_TO_EN) {
    if (str.includes(ar)) str = str.split(ar).join(en);
  }

  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === GS) {
      out += GS;
    } else if (ARABIC_DIGITS_MAP[ch]) {
      out += ARABIC_DIGITS_MAP[ch];
    } else if (ARABIC_CHAR_TO_EN[ch]) {
      out += ARABIC_CHAR_TO_EN[ch];
    } else if (ch >= ' ' && ch <= '~') {
      out += ch;
    }
  }

  return out.trim();
}

/**
 * Convert Arabic/Persian digits only (safe for free-text Arabic medicine search).
 */
export function normalizeDigitsOnly(raw) {
  return String(raw == null ? '' : raw).replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_DIGITS_MAP[ch] || ch);
}

function parseGs1Expiry(yymmdd) {
  if (!/^\d{6}$/.test(yymmdd)) return '';
  const yy = Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4));
  let dd = Number(yymmdd.slice(4, 6));
  if (mm < 1 || mm > 12) return '';
  const yyyy = 2000 + yy;
  if (dd === 0) {
    // GS1 standard: day=00 means last day of the given month (handles leap years)
    dd = new Date(Date.UTC(yyyy, mm, 0)).getUTCDate();
  }
  const maxDay = new Date(Date.UTC(yyyy, mm, 0)).getUTCDate();
  if (dd < 1 || dd > maxDay) return '';
  return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function parseGs1Elements(input) {
  const result = { gtin14: '', expiry: '', batchNo: '', serial: '' };
  if (!input) return null;

  // Format 1: Human-readable parentheses e.g. (01)06221011001234(17)271200(10)AB12(21)999
  if (/^\(01\)\d{14}/.test(input)) {
    const tokenRe = /\((\d{2,4})\)([^()]+)/g;
    let m;
    while ((m = tokenRe.exec(input)) !== null) {
      const ai = m[1];
      const val = m[2].trim();
      if (ai === '01' && /^\d{14}$/.test(val)) result.gtin14 = val;
      else if (ai === '17') result.expiry = parseGs1Expiry(val) || result.expiry;
      else if (ai === '10') result.batchNo = val;
      else if (ai === '21') result.serial = val;
    }
    return result.gtin14 ? result : null;
  }

  // Format 2: Raw GS1 DataMatrix e.g. 01062210110012341727120010AB99\u001D21SN12345
  if (!/^01\d{14}/.test(input) || input.length < 18) return null;

  let pos = 0;
  while (pos < input.length) {
    if (input[pos] === GS) {
      pos++;
      continue;
    }
    const ai2 = input.slice(pos, pos + 2);
    if (ai2 === '01' && pos + 16 <= input.length && /^\d{14}$/.test(input.slice(pos + 2, pos + 16))) {
      result.gtin14 = input.slice(pos + 2, pos + 16);
      pos += 16;
    } else if (ai2 === '17' && pos + 8 <= input.length && /^\d{6}$/.test(input.slice(pos + 2, pos + 8))) {
      result.expiry = parseGs1Expiry(input.slice(pos + 2, pos + 8));
      pos += 8;
    } else if (ai2 === '11' && pos + 8 <= input.length && /^\d{6}$/.test(input.slice(pos + 2, pos + 8))) {
      // Production date (skip fixed 6 digits)
      pos += 8;
    } else if (ai2 === '10' || ai2 === '21') {
      pos += 2;
      const gsIdx = input.indexOf(GS, pos);
      const end = gsIdx === -1 ? input.length : gsIdx;
      const val = input.slice(pos, end).trim();
      if (ai2 === '10' && !result.batchNo) result.batchNo = val;
      if (ai2 === '21' && !result.serial) result.serial = val;
      pos = gsIdx === -1 ? input.length : gsIdx + 1;
    } else {
      // Unknown AI — stop parsing rather than corrupting fields
      break;
    }
  }

  return result.gtin14 ? result : null;
}

/**
 * Parse any scanned 1D or 2D (GS1 DataMatrix) barcode into structured lookup candidates.
 */
export function parseScannedBarcode(raw) {
  const normalized = normalizeBarcodeInput(raw);
  const cleanedNoGs = normalized.split(GS).join('');
  const gs1 = parseGs1Elements(normalized);

  const candidates = [];
  const addCandidate = (val) => {
    const c = String(val || '').trim();
    if (c && !candidates.includes(c)) candidates.push(c);
  };

  if (gs1) {
    const ean13 = gs1.gtin14.startsWith('0') ? gs1.gtin14.slice(1) : gs1.gtin14;
    addCandidate(gs1.gtin14);
    addCandidate(ean13);
    addCandidate(cleanedNoGs);
    return {
      raw: String(raw || ''),
      normalized: cleanedNoGs,
      isGs1: true,
      gtin14: gs1.gtin14,
      ean13,
      expiry: gs1.expiry,
      batchNo: gs1.batchNo,
      serial: gs1.serial,
      lookupCandidates: candidates
    };
  }

  addCandidate(cleanedNoGs);
  if (/^\d{13}$/.test(cleanedNoGs)) {
    addCandidate(`0${cleanedNoGs}`);
  } else if (/^0\d{13}$/.test(cleanedNoGs)) {
    addCandidate(cleanedNoGs.slice(1));
  }

  return {
    raw: String(raw || ''),
    normalized: cleanedNoGs,
    isGs1: false,
    gtin14: /^\d{14}$/.test(cleanedNoGs) ? cleanedNoGs : '',
    ean13: /^\d{13}$/.test(cleanedNoGs) ? cleanedNoGs : '',
    expiry: '',
    batchNo: '',
    serial: '',
    lookupCandidates: candidates
  };
}

/**
 * Create a timing-based USB/Wireless HID barcode scanner burst detector.
 *
 * Scanners emit characters at 5-35ms intervals and finish with Enter/Tab.
 * Humans type at 100-300ms intervals. Using `keyEventToAsciiChar` ensures
 * scans succeed even when the OS keyboard is set to Arabic.
 */
export function createBarcodeBurstDetector({
  onScan,
  now = () => Date.now(),
  maxInterKeyMs = 55,
  minLength = 4
} = {}) {
  let buffer = '';
  let lastKeyTime = 0;

  const reset = () => {
    buffer = '';
    lastKeyTime = 0;
  };

  const feed = (e) => {
    if (!e) return false;
    const t = now();

    // Ignore pure modifier keys
    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta' || e.key === 'CapsLock') {
      return false;
    }

    if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Tab') {
      const code = buffer.trim();
      const gap = lastKeyTime ? t - lastKeyTime : Infinity;
      reset();
      if (code.length >= minLength && gap <= maxInterKeyMs * 2) {
        if (typeof onScan === 'function') onScan(code);
        return true;
      }
      return false;
    }

    const ch = keyEventToAsciiChar(e);
    if (!ch) {
      reset();
      return false;
    }

    if (lastKeyTime && t - lastKeyTime > maxInterKeyMs) {
      // Gap too wide => normal human typing, start a fresh candidate buffer
      buffer = ch;
    } else {
      buffer += ch;
    }
    lastKeyTime = t;
    return false;
  };

  return { feed, reset };
}
