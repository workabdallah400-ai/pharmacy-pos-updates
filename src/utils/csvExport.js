/**
 * Safe CSV builder & downloader.
 *
 * - Properly escapes double quotes (`""`).
 * - Neutralizes Excel/LibreOffice formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`).
 * - Uses Blob + URL.createObjectURL instead of `encodeURI('data:text/csv,...')` so
 *   characters like `#` in invoice numbers never truncate the exported file.
 */

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeCsvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  const escaped = text.replace(/"/g, '""');
  return `"${escaped}"`;
}

export function buildCsvContent(headers = [], rows = []) {
  const headerLine = headers.map(escapeCsvCell).join(',');
  const bodyLines = rows.map((row) =>
    (Array.isArray(row) ? row : []).map(escapeCsvCell).join(',')
  );
  return '\uFEFF' + [headerLine, ...bodyLines].join('\r\n');
}

export function downloadCsvFile(filename, headers, rows) {
  const content = buildCsvContent(headers, rows);
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
