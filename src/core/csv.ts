/**
 * A small RFC 4180 CSV reader: quoted fields, doubled quotes, commas and line breaks inside quotes, LF or CRLF line
 * ends and an optional UTF-8 byte-order mark. It never throws; malformed input yields the best-effort rows.
 * Unquoted fields are taken with slice() rather than character by character, so a 13 MB file parses quickly.
 */
export function parseCsv(text: string, maxRows = Number.POSITIVE_INFINITY): string[][] {
  const rows: string[][] = [];
  const n = text.length;
  let i = n > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n && rows.length < maxRows) {
    const row: string[] = [];
    for (;;) {
      let field: string;
      if (text.charCodeAt(i) === 34) {
        // A quoted field: read to the closing quote, turning "" into ".
        i++;
        let out = '';
        let start = i;
        for (; i < n; i++) {
          if (text.charCodeAt(i) !== 34) continue;
          if (text.charCodeAt(i + 1) === 34) {
            out += text.slice(start, i + 1);
            i++;
            start = i + 1;
            continue;
          }
          break;
        }
        out += text.slice(start, i);
        field = out;
        if (i < n) i++; // the closing quote
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === 44 || c === 10 || c === 13) break; // ignore stray text between the closing quote and the delimiter
          i++;
        }
      } else {
        const start = i;
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === 44 || c === 10 || c === 13) break;
          i++;
        }
        field = text.slice(start, i);
      }
      row.push(field);
      if (i >= n) break;
      const c = text.charCodeAt(i);
      if (c === 44) {
        i++;
        if (i >= n) {
          row.push(''); // a comma at the very end of the text leaves one empty field
          break;
        }
        continue;
      }
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      i++; // the line break
      break;
    }
    rows.push(row);
  }
  return rows;
}

export interface CsvTable {
  /** Header names, trimmed and lower-cased. */
  header: string[];
  /** Column name to index. When a name repeats, the first column wins. */
  index: ReadonlyMap<string, number>;
  /** Data rows; blank lines are dropped. */
  rows: string[][];
}

const isBlank = (r: readonly string[]): boolean => r.length === 1 && r[0] === '';

/** Header-driven view of a CSV text, or null when there is no header row at all. `maxRows` counts physical records. */
export function parseCsvTable(text: string, maxRows = Number.POSITIVE_INFINITY): CsvTable | null {
  const all = parseCsv(text, maxRows);
  let h = 0;
  while (h < all.length && isBlank(all[h] as string[])) h++;
  const headerRow = all[h];
  if (!headerRow) return null;
  const header = headerRow.map((s) => s.trim().toLowerCase());
  const index = new Map<string, number>();
  header.forEach((name, i) => {
    if (name !== '' && !index.has(name)) index.set(name, i);
  });
  return { header, index, rows: all.slice(h + 1).filter((r) => !isBlank(r)) };
}

/** The trimmed value of a column, or null when the column is missing, the row is short, or the value is empty. */
export function cell(table: CsvTable, row: readonly string[], name: string): string | null {
  const i = table.index.get(name);
  if (i === undefined) return null;
  const v = row[i];
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' ? null : t;
}
