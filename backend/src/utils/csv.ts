const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const NEEDS_QUOTING_RE = /[",\r\n]/;

/**
 * Escapes a single CSV cell per RFC-4180 and neutralizes spreadsheet formula injection
 * by prefixing cells beginning with =, +, -, @, \t, or \r with a single quote (').
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";

  let raw: string;
  if (value instanceof Date) {
    raw = value.toISOString();
  } else if (typeof value === "bigint") {
    raw = value.toString();
  } else if (typeof value === "object") {
    raw = JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  } else {
    raw = String(value);
  }

  const neutralized = FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (NEEDS_QUOTING_RE.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/**
 * Builds an RFC-4180 CSV document with CRLF line endings.
 */
export function buildCsv(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>
): string {
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  return `${lines.join("\r\n")}\r\n`;
}
