/**
 * Pure, zero-dependency ISO/IEC 15417 Code 128B barcode encoder.
 *
 * Encodes printable ASCII characters (32..126) into exact bar/space module
 * widths with Start Code B (104), Modulo-103 checksum, Stop Code (106),
 * and 10-module quiet zones on both ends. Produces real scannable SVG bars.
 */

const CODE128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'
];

const START_B = 104;
const STOP = 106;
const QUIET_ZONE = 10;

/**
 * Encodes `text` using Code 128B.
 * Returns `{ bars: Array<{ x: number, w: number }>, totalModules: number, normalizedText: string }`.
 */
export function encodeCode128B(rawText) {
  const input = String(rawText ?? '').trim();
  // Filter to printable ASCII supported by Code 128B (32..126)
  const chars = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 32 && code <= 126) {
      chars.push(code - 32);
    }
  }
  if (chars.length === 0) {
    return { bars: [], totalModules: 0, normalizedText: '' };
  }

  let checksum = START_B;
  const codes = [START_B];
  for (let i = 0; i < chars.length; i++) {
    codes.push(chars[i]);
    checksum += chars[i] * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(STOP);

  const bars = [];
  let cursor = QUIET_ZONE;

  for (const sym of codes) {
    const pattern = CODE128_PATTERNS[sym];
    for (let i = 0; i < pattern.length; i++) {
      const width = Number(pattern[i]);
      // Even indices are dark bars; odd indices are light spaces
      if (i % 2 === 0) {
        bars.push({ x: cursor, w: width });
      }
      cursor += width;
    }
  }

  return {
    bars,
    totalModules: cursor + QUIET_ZONE,
    normalizedText: chars.map((c) => String.fromCharCode(c + 32)).join('')
  };
}
