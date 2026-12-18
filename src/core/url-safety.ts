/**
 * Pure URL and IP-address safety checks (no DNS, no I/O).
 *
 * Every media, viewer or embed URL that a provider hands us passes through `checkMediaUrl` before it is stored
 * or shown, so a compromised or careless upstream cannot make us emit `javascript:` / `data:` links, URLs with
 * credentials, or addresses that point at private networks. The server-side fetcher (src/server/safe-fetch.ts)
 * applies the same rules again after DNS resolution.
 */

export function parseIPv4(ip: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** Eight 16-bit groups, or null. Handles "::" compression, an embedded IPv4 tail and (ignored) zone ids. */
export function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const dotted = v4[1] ?? '';
    const p = parseIPv4(dotted);
    if (!p) return null;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = `${s.slice(0, s.length - dotted.length)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string): number[] | null => {
    if (h === '') return [];
    const out: number[] = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0] ?? '');
  if (!head) return null;
  let groups: number[];
  if (halves.length === 2) {
    const rest = parse(halves[1] ?? '');
    if (!rest) return null;
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  if (tail.length === 2) {
    groups[6] = tail[0] ?? 0;
    groups[7] = tail[1] ?? 0;
  }
  return groups;
}

/** 4 or 6 when `host` is an IP literal (brackets allowed), otherwise 0. */
export function ipVersion(host: string): 4 | 6 | 0 {
  const h = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (parseIPv4(h)) return 4;
  if (h.includes(':') && parseIPv6(h)) return 6;
  return 0;
}

/** True only for globally routable unicast IPv4. Everything private, reserved, special-use or multicast is false. */
export function isPublicIPv4(ip: string): boolean {
  const p = parseIPv4(ip);
  if (!p) return false;
  const [a, b, c] = p;
  if (a === 0) return false; // "this" network
  if (a === 10) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local, including cloud metadata services
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

const v4From = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** True only for global unicast IPv6 (2000::/3); IPv4-mapped / NAT64 / 6to4 forms are judged by the IPv4 inside. */
export function isPublicIPv6(ip: string): boolean {
  const g = parseIPv6(ip);
  if (!g || g.length !== 8) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0xffff) return isPublicIPv4(v4From(g6, g7)); // IPv4-mapped
  if (firstFiveZero && g5 === 0) return false; // ::, ::1 and deprecated IPv4-compatible
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isPublicIPv4(v4From(g6, g7)); // NAT64
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return false; // local-use NAT64
  if (g0 === 0x2002) return isPublicIPv4(v4From(g1, g2)); // 6to4
  if (g0 === 0x2001 && g1 === 0) return false; // Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return false; // documentation
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return false; // discard-only
  return (g0 & 0xe000) === 0x2000; // global unicast only; ULA, link-local, multicast and unallocated are all false
}

export function isPublicAddress(ip: string): boolean {
  const h = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const v = ipVersion(h);
  return v === 4 ? isPublicIPv4(h) : v === 6 ? isPublicIPv6(h) : false;
}

export interface UrlCheckOptions {
  httpsOnly?: boolean;
  allowedPorts?: readonly number[];
}
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Ports a public camera/stream host may reasonably use. Database, SSH, mail and admin ports are not on it. */
export const DEFAULT_ALLOWED_PORTS: readonly number[] = [80, 443, 1935, 8000, 8080, 8081, 8088, 8443, 8888];

const INTERNAL_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.intranet', '.lan', '.home.arpa', '.home', '.corp'];
const HOST_RE = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

/**
 * Accept an absolute http(s) URL that points at a named public host. Rejects other schemes, credentials in the
 * URL, IP-literal hosts (however they are written), internal-looking names, unusual ports, control characters.
 * It cannot see what a name resolves to; that is checked again at fetch time.
 */
export function checkMediaUrl(raw: unknown, opts: UrlCheckOptions = {}): UrlCheck {
  const no = (reason: string): UrlCheck => ({ ok: false, reason });
  if (typeof raw !== 'string') return no('not a string');
  const s = raw.trim();
  if (s.length === 0) return no('empty');
  if (s.length > 2048) return no('too long');
  if (/[\u0000- \u007f]/.test(s)) return no('contains whitespace or control characters');
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return no('not a valid absolute URL');
  }
  const httpsOk = url.protocol === 'https:';
  const httpOk = url.protocol === 'http:' && !opts.httpsOnly;
  if (!httpsOk && !httpOk) return no(`scheme ${url.protocol} is not allowed`);
  if (url.username !== '' || url.password !== '') return no('credentials in URL');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '') return no('no host');
  if (host.startsWith('[') || ipVersion(host) !== 0) return no('IP-literal host');
  if (!host.includes('.')) return no('single-label host name');
  if (INTERNAL_SUFFIXES.some((suf) => host.endsWith(suf))) return no('internal host name');
  if (!HOST_RE.test(host)) return no('invalid host name');
  if (/^\d+$/.test(host.slice(host.lastIndexOf('.') + 1))) return no('numeric top-level domain');
  if (url.port !== '' && !(opts.allowedPorts ?? DEFAULT_ALLOWED_PORTS).includes(Number(url.port))) {
    return no(`port ${url.port} is not allowed`);
  }
  return { ok: true, url };
}

/** The canonical URL string when it passes `checkMediaUrl`, otherwise null. */
export function safeUrlOrNull(raw: unknown, opts: UrlCheckOptions = {}): string | null {
  const r = checkMediaUrl(raw, opts);
  return r.ok ? r.url.href : null;
}
