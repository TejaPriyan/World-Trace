/**
 * Minimal pure-TypeScript XML helpers for RSS feeds and simple flat XML catalogues (UN News RSS, HK Transport Dept).
 * No external XML parser dependency is required.
 */

/** Decode standard XML entities and numeric character references. Decodes `&amp;` last so double-encoded entities stay safe. */
export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&amp;/g, '&');
}

/** Extract all inner bodies of `<tag>...</tag>` blocks (case-insensitive). */
export function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

/** Extract the trimmed, entity-decoded text content of the first `<tag>...</tag>` inside a block, or null. */
export function xmlTagText(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = re.exec(block);
  if (!m || m[1] === undefined) return null;
  let inner = m[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
  if (cdata && cdata[1] !== undefined) {
    inner = cdata[1].trim();
  } else {
    inner = decodeXmlEntities(inner).trim();
  }
  return inner === '' ? null : inner;
}

/** Extract an attribute value (e.g. `url` on `<enclosure ... />`) from the first matching tag inside a block, or null. */
export function xmlTagAttr(block: string, tag: string, attr: string): string | null {
  const tagRe = new RegExp(`<${tag}\\s+([^>]*?)(?:\\/)?>`, 'i');
  const tm = tagRe.exec(block);
  if (!tm || !tm[1]) return null;
  const attrs = tm[1];
  const attrRe = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const am = attrRe.exec(attrs);
  const raw = am?.[1] ?? am?.[2] ?? null;
  if (!raw) return null;
  const decoded = decodeXmlEntities(raw).trim();
  return decoded === '' ? null : decoded;
}
