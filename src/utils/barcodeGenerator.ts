import type { LoyaltyBarcodeFormat } from '../types.js';

export interface LoyaltySupermarketPreset {
  retailerId: string;
  retailerName: string;
  defaultCardName: string;
  brandColor: string;
  accentText: string;
  recommendedFormat: LoyaltyBarcodeFormat;
  hint: string;
}

export const MAJOR_LOYALTY_SUPERMARKETS: LoyaltySupermarketPreset[] = [
  {
    retailerId: 'lidl',
    retailerName: 'Lidl',
    defaultCardName: 'Lidl Plus',
    brandColor: 'bg-blue-600',
    accentText: 'text-blue-600 dark:text-blue-400',
    recommendedFormat: 'CODE128',
    hint: 'Introdu numărul cardului din aplicația Lidl Plus'
  },
  {
    retailerId: 'kaufland',
    retailerName: 'Kaufland',
    defaultCardName: 'Kaufland Card',
    brandColor: 'bg-red-600',
    accentText: 'text-red-600 dark:text-red-400',
    recommendedFormat: 'EAN13',
    hint: 'Codul de pe spatele cardului sau din aplicația Kaufland'
  },
  {
    retailerId: 'carrefour',
    retailerName: 'Carrefour',
    defaultCardName: 'Act for Good',
    brandColor: 'bg-sky-600',
    accentText: 'text-sky-600 dark:text-sky-400',
    recommendedFormat: 'EAN13',
    hint: 'Codul de bare al cardului Act for Good / Carrefour'
  },
  {
    retailerId: 'penny',
    retailerName: 'Penny',
    defaultCardName: 'PENNY Card',
    brandColor: 'bg-amber-600',
    accentText: 'text-amber-600 dark:text-amber-400',
    recommendedFormat: 'EAN13',
    hint: 'Codul EAN-13 al cardului fizic sau digital PENNY'
  },
  {
    retailerId: 'auchan',
    retailerName: 'Auchan',
    defaultCardName: 'MyCLUB Auchan',
    brandColor: 'bg-rose-600',
    accentText: 'text-rose-600 dark:text-rose-400',
    recommendedFormat: 'EAN13',
    hint: 'Codul cardului de fidelitate MyCLUB Auchan'
  },
  {
    retailerId: 'profi',
    retailerName: 'Profi',
    defaultCardName: 'Profi App',
    brandColor: 'bg-emerald-700',
    accentText: 'text-emerald-700 dark:text-emerald-400',
    recommendedFormat: 'CODE128',
    hint: 'Codul de fidelitate din aplicația Profi'
  },
  {
    retailerId: 'mega-image',
    retailerName: 'Mega Image',
    defaultCardName: 'Connect Card',
    brandColor: 'bg-red-700',
    accentText: 'text-red-700 dark:text-red-400',
    recommendedFormat: 'EAN13',
    hint: 'Codul de bare al cardului Connect Mega Image'
  },
  {
    retailerId: 'metro',
    retailerName: 'Metro Cash & Carry',
    defaultCardName: 'Card Metro',
    brandColor: 'bg-yellow-500',
    accentText: 'text-amber-700 dark:text-amber-400',
    recommendedFormat: 'ITF',
    hint: 'Numărul legitimației Metro (de obicei 14-22 cifre)'
  },
  {
    retailerId: 'selgros',
    retailerName: 'Selgros',
    defaultCardName: 'Card Selgros',
    brandColor: 'bg-red-800',
    accentText: 'text-red-700 dark:text-red-400',
    recommendedFormat: 'CODE128',
    hint: 'Codul legitimației de client Selgros'
  }
];

export interface BarcodeBarRun {
  x: number;
  width: number;
  tall?: boolean;
}

export interface EncodedBarcode {
  format: LoyaltyBarcodeFormat;
  normalizedValue: string;
  displayText: string;
  bars: BarcodeBarRun[];
  quietZoneModules: number;
  contentWidthModules: number;
  totalWidthModules: number;
}

export interface BarcodeValidationResult {
  valid: boolean;
  normalizedValue: string;
  resolvedFormat: LoyaltyBarcodeFormat;
  error?: string;
}

const EAN_L_CODES = [
  '0001101', '0011001', '0010011', '0111101', '0100011',
  '0110001', '0101111', '0111011', '0110111', '0001011'
];

const EAN_G_CODES = [
  '0100111', '0110011', '0011011', '0100001', '0011101',
  '0111001', '0000101', '0010001', '0001001', '0010111'
];

const EAN_R_CODES = [
  '1110010', '1100110', '1101100', '1000010', '1011100',
  '1001110', '1010000', '1000100', '1001000', '1110100'
];

const EAN13_PARITY = [
  'LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG',
  'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'
];

// ISO/IEC 15417 Code 128 patterns (0..106)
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

const ITF_DIGIT_WIDTHS = [
  '11331', // 0
  '31113', // 1
  '13113', // 2
  '33111', // 3
  '11313', // 4
  '31311', // 5
  '13311', // 6
  '11133', // 7
  '31131', // 8
  '13131'  // 9
];

export function computeEanCheckDigit(digitsWithoutCheck: string): number {
  const digits = digitsWithoutCheck.split('').map(Number);
  const len = digits.length;
  let sum = 0;
  // Weight 3 from right to left (excluding check digit)
  for (let i = 0; i < len; i++) {
    const posFromRight = len - i;
    const weight = posFromRight % 2 === 1 ? 3 : 1;
    sum += digits[i] * weight;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidEan13(digits: string): boolean {
  if (!/^\d{13}$/.test(digits)) return false;
  return computeEanCheckDigit(digits.slice(0, 12)) === Number(digits[12]);
}

export function isValidEan8(digits: string): boolean {
  if (!/^\d{8}$/.test(digits)) return false;
  return computeEanCheckDigit(digits.slice(0, 7)) === Number(digits[7]);
}

export function normalizeBarcodeString(raw: string): string {
  return String(raw || '').trim().replace(/\s+/g, '');
}

export function detectSuggestedBarcodeFormat(rawValue: string): LoyaltyBarcodeFormat {
  const normalized = normalizeBarcodeString(rawValue);
  if (isValidEan13(normalized)) return 'EAN13';
  if (isValidEan8(normalized)) return 'EAN8';
  return 'CODE128';
}

export function validateBarcodeInput(
  rawValue: string,
  requestedFormat: LoyaltyBarcodeFormat | 'AUTO' = 'AUTO'
): BarcodeValidationResult {
  const normalized = normalizeBarcodeString(rawValue);
  if (!normalized) {
    return {
      valid: false,
      normalizedValue: '',
      resolvedFormat: 'CODE128',
      error: 'Introdu numărul sau codul de bare al cardului.'
    };
  }

  if (normalized.length < 3 || normalized.length > 64) {
    return {
      valid: false,
      normalizedValue: normalized,
      resolvedFormat: 'CODE128',
      error: 'Codul de bare trebuie să aibă între 3 și 64 de caractere.'
    };
  }

  const resolvedFormat: LoyaltyBarcodeFormat =
    requestedFormat === 'AUTO' ? detectSuggestedBarcodeFormat(normalized) : requestedFormat;

  if (resolvedFormat === 'EAN13') {
    if (!/^\d{13}$/.test(normalized)) {
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: 'Codul EAN-13 trebuie să conțină exact 13 cifre. Pentru alte lungimi alege formatul Code 128.'
      };
    }
    if (!isValidEan13(normalized)) {
      const expected = computeEanCheckDigit(normalized.slice(0, 12));
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: `Cifra de control EAN-13 este invalidă (ultima cifră așteptată: ${expected}). Poți folosi formatul Code 128 dacă cardul folosește o codificare internă.`
      };
    }
    return { valid: true, normalizedValue: normalized, resolvedFormat };
  }

  if (resolvedFormat === 'EAN8') {
    if (!/^\d{8}$/.test(normalized)) {
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: 'Codul EAN-8 trebuie să conțină exact 8 cifre.'
      };
    }
    if (!isValidEan8(normalized)) {
      const expected = computeEanCheckDigit(normalized.slice(0, 7));
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: `Cifra de control EAN-8 este invalidă (ultima cifră așteptată: ${expected}).`
      };
    }
    return { valid: true, normalizedValue: normalized, resolvedFormat };
  }

  if (resolvedFormat === 'ITF') {
    if (!/^\d+$/.test(normalized) || normalized.length < 4) {
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: 'Codul ITF (Interleaved 2 of 5) acceptă doar cifre (minim 4 cifre).'
      };
    }
    if (normalized.length % 2 !== 0) {
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat,
        error: 'Codul ITF necesită un număr par de cifre. Pentru număr impar alege Code 128.'
      };
    }
    return { valid: true, normalizedValue: normalized, resolvedFormat };
  }

  // CODE128: printable ASCII 32..126
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 32 || code > 126) {
      return {
        valid: false,
        normalizedValue: normalized,
        resolvedFormat: 'CODE128',
        error: 'Codul de bare conține caractere neacceptate. Folosește doar litere ASCII, cifre sau simboluri standard.'
      };
    }
  }

  return { valid: true, normalizedValue: normalized, resolvedFormat: 'CODE128' };
}

function binaryStringToRuns(bits: string, quietZoneModules: number, tallRanges: Array<[number, number]> = []): BarcodeBarRun[] {
  const runs: BarcodeBarRun[] = [];
  let i = 0;
  while (i < bits.length) {
    if (bits[i] === '1') {
      const start = i;
      while (i < bits.length && bits[i] === '1') i++;
      const isTall = tallRanges.some(([from, to]) => start >= from && i <= to);
      runs.push({
        x: quietZoneModules + start,
        width: i - start,
        tall: isTall
      });
    } else {
      i++;
    }
  }
  return runs;
}

function encodeEan13(digits: string): EncodedBarcode {
  const quietZone = 11;
  const first = Number(digits[0]);
  const parity = EAN13_PARITY[first];
  let bits = '101'; // Left guard (0..3)
  for (let i = 1; i <= 6; i++) {
    const d = Number(digits[i]);
    bits += parity[i - 1] === 'L' ? EAN_L_CODES[d] : EAN_G_CODES[d];
  }
  bits += '01010'; // Center guard (45..50)
  for (let i = 7; i <= 12; i++) {
    const d = Number(digits[i]);
    bits += EAN_R_CODES[d];
  }
  bits += '101'; // Right guard (92..95)

  const bars = binaryStringToRuns(bits, quietZone, [
    [0, 3],
    [45, 50],
    [92, 95]
  ]);

  return {
    format: 'EAN13',
    normalizedValue: digits,
    displayText: `${digits[0]} ${digits.slice(1, 7)} ${digits.slice(7)}`,
    bars,
    quietZoneModules: quietZone,
    contentWidthModules: bits.length,
    totalWidthModules: bits.length + quietZone * 2
  };
}

function encodeEan8(digits: string): EncodedBarcode {
  const quietZone = 9;
  let bits = '101'; // Left guard (0..3)
  for (let i = 0; i < 4; i++) {
    bits += EAN_L_CODES[Number(digits[i])];
  }
  bits += '01010'; // Center guard (31..36)
  for (let i = 4; i < 8; i++) {
    bits += EAN_R_CODES[Number(digits[i])];
  }
  bits += '101'; // Right guard (64..67)

  const bars = binaryStringToRuns(bits, quietZone, [
    [0, 3],
    [31, 36],
    [64, 67]
  ]);

  return {
    format: 'EAN8',
    normalizedValue: digits,
    displayText: `${digits.slice(0, 4)} ${digits.slice(4)}`,
    bars,
    quietZoneModules: quietZone,
    contentWidthModules: bits.length,
    totalWidthModules: bits.length + quietZone * 2
  };
}

function encodeCode128(value: string): EncodedBarcode {
  const quietZone = 10;
  const values: number[] = [];

  // Use compact Code 128C when payload is pure digits of length >= 4
  if (/^\d{4,}$/.test(value)) {
    values.push(105); // Start C
    let i = 0;
    while (i + 1 < value.length) {
      values.push(Number(value.slice(i, i + 2)));
      i += 2;
    }
    if (i < value.length) {
      // Switch to Code B for single trailing digit
      values.push(100);
      values.push(value.charCodeAt(i) - 32);
    }
  } else {
    values.push(104); // Start B
    for (let i = 0; i < value.length; i++) {
      values.push(value.charCodeAt(i) - 32);
    }
  }

  let checksum = values[0];
  for (let idx = 1; idx < values.length; idx++) {
    checksum += values[idx] * idx;
  }
  values.push(checksum % 103);
  values.push(106); // Stop

  const bars: BarcodeBarRun[] = [];
  let cursor = quietZone;
  for (const symVal of values) {
    const pattern = CODE128_PATTERNS[symVal];
    for (let p = 0; p < pattern.length; p++) {
      const w = Number(pattern[p]);
      if (p % 2 === 0) {
        bars.push({ x: cursor, width: w });
      }
      cursor += w;
    }
  }

  const contentWidth = cursor - quietZone;
  return {
    format: 'CODE128',
    normalizedValue: value,
    displayText: /^\d{8,}$/.test(value) ? value.replace(/(.{4})/g, '$1 ').trim() : value,
    bars,
    quietZoneModules: quietZone,
    contentWidthModules: contentWidth,
    totalWidthModules: contentWidth + quietZone * 2
  };
}

function encodeItf(digits: string): EncodedBarcode {
  const quietZone = 10;
  const padded = digits.length % 2 === 0 ? digits : `0${digits}`;
  const bars: BarcodeBarRun[] = [];
  let cursor = quietZone;

  // Start: narrow bar (1), narrow space (1), narrow bar (1), narrow space (1)
  bars.push({ x: cursor, width: 1 });
  cursor += 2;
  bars.push({ x: cursor, width: 1 });
  cursor += 2;

  for (let i = 0; i < padded.length; i += 2) {
    const barWidths = ITF_DIGIT_WIDTHS[Number(padded[i])];
    const spaceWidths = ITF_DIGIT_WIDTHS[Number(padded[i + 1])];
    for (let j = 0; j < 5; j++) {
      const bw = Number(barWidths[j]);
      const sw = Number(spaceWidths[j]);
      bars.push({ x: cursor, width: bw });
      cursor += bw + sw;
    }
  }

  // Stop: wide bar (3), narrow space (1), narrow bar (1)
  bars.push({ x: cursor, width: 3 });
  cursor += 4;
  bars.push({ x: cursor, width: 1 });
  cursor += 1;

  const contentWidth = cursor - quietZone;
  return {
    format: 'ITF',
    normalizedValue: padded,
    displayText: padded.replace(/(.{4})/g, '$1 ').trim(),
    bars,
    quietZoneModules: quietZone,
    contentWidthModules: contentWidth,
    totalWidthModules: contentWidth + quietZone * 2
  };
}

export function encodeBarcode(
  rawValue: string,
  requestedFormat: LoyaltyBarcodeFormat | 'AUTO' = 'AUTO'
): { encoded: EncodedBarcode | null; validation: BarcodeValidationResult } {
  const validation = validateBarcodeInput(rawValue, requestedFormat);
  if (!validation.valid) {
    return { encoded: null, validation };
  }

  const { normalizedValue, resolvedFormat } = validation;
  let encoded: EncodedBarcode;
  if (resolvedFormat === 'EAN13') {
    encoded = encodeEan13(normalizedValue);
  } else if (resolvedFormat === 'EAN8') {
    encoded = encodeEan8(normalizedValue);
  } else if (resolvedFormat === 'ITF') {
    encoded = encodeItf(normalizedValue);
  } else {
    encoded = encodeCode128(normalizedValue);
  }

  return { encoded, validation };
}
