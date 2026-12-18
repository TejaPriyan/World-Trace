import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Resolver, Transport, TransportRequest, TransportResponse } from '../../src/server/safe-fetch.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createSafeFetcher } from '../../src/server/safe-fetch.ts';

const kindOf = (kind: string) => (e: unknown) => e instanceof ConnectorError && e.kind === kind;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

const publicResolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

function scripted(responses: Array<Partial<TransportResponse> & { status: number }>): { transport: Transport; calls: TransportRequest[] } {
  const calls: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    const r = responses[calls.length - 1] ?? responses[responses.length - 1];
    if (!r) throw new Error('no scripted response');
    return { status: r.status, headers: r.headers ?? {}, body: r.body ?? new Uint8Array() };
  };
  return { transport, calls };
}

describe('safe fetcher with a scripted transport', () => {
  test('connects to the validated address, keeping the host name; returns text and headers', async () => {
    const { transport, calls } = scripted([{ status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: enc('#EXTM3U\n') }]);
    const fetcher = createSafeFetcher({ resolve: publicResolver, transport });
    const r = await fetcher('https://cam.example.org/live/index.m3u8?token=SECRETTOKEN123');
    assert.equal(r.ok, true);
    assert.equal(r.text, '#EXTM3U\n');
    assert.equal(r.contentType, 'application/vnd.apple.mpegurl');
    assert.equal(r.address, '93.184.216.34');
    assert.equal(r.finalUrl, 'https://cam.example.org/live/index.m3u8?token=[REDACTED]');
    assert.equal(calls[0]?.address.address, '93.184.216.34');
    assert.equal(calls[0]?.url.hostname, 'cam.example.org');
  });

  test('a host that resolves to a private, loopback or metadata address is refused before any connection', async () => {
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.10', '::1', 'fd00::1']) {
      const { transport, calls } = scripted([{ status: 200 }]);
      const fetcher = createSafeFetcher({ resolve: async () => [{ address, family: address.includes(':') ? 6 : 4 }], transport });
      await assert.rejects(fetcher('https://rebind.example.org/x'), kindOf('invalid_request'), address);
      assert.equal(calls.length, 0, `no connection may be attempted for ${address}`);
    }
  });

  test('a mixed DNS answer (one public, one private) is refused', async () => {
    const { transport, calls } = scripted([{ status: 200 }]);
    const fetcher = createSafeFetcher({
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ],
      transport,
    });
    await assert.rejects(fetcher('https://mixed.example.org/'), kindOf('invalid_request'));
    assert.equal(calls.length, 0);
  });

  test('URLs that fail the static check never reach DNS', async () => {
    let lookups = 0;
    const fetcher = createSafeFetcher({
      resolve: async () => {
        lookups++;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: scripted([{ status: 200 }]).transport,
    });
    for (const u of ['http://127.0.0.1/', 'http://localhost/', 'file:///etc/passwd', 'https://u:p@cam.example.org/', 'https://cam.example.org:22/']) {
      await assert.rejects(fetcher(u), kindOf('invalid_request'), u);
    }
    assert.equal(lookups, 0);
  });

  test('follows redirects manually, re-checking each hop (relative and absolute targets)', async () => {
    const { transport, calls } = scripted([
      { status: 302, headers: { location: '/b' } },
      { status: 301, headers: { location: 'https://other.example.org/c' } },
      { status: 200, body: enc('done') },
    ]);
    const resolved: string[] = [];
    const fetcher = createSafeFetcher({
      resolve: async (h) => {
        resolved.push(h);
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport,
    });
    const r = await fetcher('https://cam.example.org/a');
    assert.equal(r.text, 'done');
    assert.equal(r.redirects, 2);
    assert.deepEqual(resolved, ['cam.example.org', 'cam.example.org', 'other.example.org']);
    assert.equal(calls[1]?.url.pathname, '/b');
  });

  test('a redirect to an internal target is refused, whether it is an IP literal or a name that resolves privately', async () => {
    const toIp = scripted([{ status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } }, { status: 200 }]);
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: toIp.transport })('https://cam.example.org/a'), kindOf('invalid_request'));
    assert.equal(toIp.calls.length, 1);

    const toName = scripted([{ status: 302, headers: { location: 'https://evil.example.org/x' } }, { status: 200 }]);
    const resolve: Resolver = async (h) => (h === 'evil.example.org' ? [{ address: '10.1.1.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    await assert.rejects(createSafeFetcher({ resolve, transport: toName.transport })('https://cam.example.org/a'), kindOf('invalid_request'));
    assert.equal(toName.calls.length, 1);
  });

  test('redirect loops, missing Location headers and bad targets are bad responses', async () => {
    const loop = scripted([{ status: 302, headers: { location: '/again' } }]);
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: loop.transport })('https://cam.example.org/a', { maxRedirects: 2 }), kindOf('bad_response'));
    assert.equal(loop.calls.length, 3);
    const noLoc = scripted([{ status: 302 }]);
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: noLoc.transport })('https://cam.example.org/a'), kindOf('bad_response'));
  });

  test('non-2xx responses are returned, not thrown; DNS failure and transport errors are classified', async () => {
    const r = await createSafeFetcher({ resolve: publicResolver, transport: scripted([{ status: 404 }]).transport })('https://cam.example.org/a');
    assert.deepEqual([r.status, r.ok], [404, false]);

    await assert.rejects(
      createSafeFetcher({ resolve: async () => { throw new Error('ENOTFOUND'); }, transport: scripted([{ status: 200 }]).transport })('https://nx.example.org/'),
      kindOf('unavailable'),
    );
    await assert.rejects(createSafeFetcher({ resolve: async () => [] })('https://nx.example.org/'), kindOf('unavailable'));

    const failing = (msg: string): Transport => async () => { throw new Error(msg); };
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: failing('request_timeout') })('https://cam.example.org/'), kindOf('timeout'));
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: failing('response_too_large') })('https://cam.example.org/'), kindOf('bad_response'));
    await assert.rejects(createSafeFetcher({ resolve: publicResolver, transport: failing('boom') })('https://cam.example.org/'), kindOf('unavailable'));
  });
});

describe('safe fetcher over a real socket (loopback server, address policy relaxed for the test only)', () => {
  let server: Server;
  let port = 0;
  const seenHosts: string[] = [];

  before(async () => {
    server = createServer((req, res) => {
      seenHosts.push(req.headers.host ?? '');
      const path = req.url ?? '/';
      if (path === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(req.method === 'HEAD' ? undefined : 'hello');
      } else if (path === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(5000));
      } else if (path === '/redirect') {
        res.writeHead(302, { location: '/ok' });
        res.end();
      } else if (path === '/missing') {
        res.writeHead(404);
        res.end('nope');
      }
      // "/slow" never answers
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const local = (): ReturnType<typeof createSafeFetcher> =>
    createSafeFetcher({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], isPublic: () => true });
  const url = (p: string): string => `http://cam.example.org:${port}${p}`;

  test('GET, HEAD, redirects and 404 work, and the Host header is the name, not the pinned IP', async () => {
    const f = local();
    const get = await f(url('/ok'), { allowedPorts: [port] });
    assert.deepEqual([get.status, get.text, get.contentType], [200, 'hello', 'text/plain']);
    const head = await f(url('/ok'), { method: 'HEAD', allowedPorts: [port] });
    assert.deepEqual([head.status, head.text], [200, '']);
    const redirected = await f(url('/redirect'), { allowedPorts: [port] });
    assert.deepEqual([redirected.text, redirected.redirects], ['hello', 1]);
    const missing = await f(url('/missing'), { allowedPorts: [port] });
    assert.deepEqual([missing.status, missing.ok], [404, false]);
    assert.ok(seenHosts.every((h) => h === `cam.example.org:${port}`), `Host headers were ${seenHosts.join(', ')}`);
  });

  test('enforces the size cap and the time limit', async () => {
    const f = local();
    await assert.rejects(f(url('/big'), { maxBytes: 1000, allowedPorts: [port] }), kindOf('bad_response'));
    await assert.rejects(f(url('/slow'), { timeoutMs: 150, allowedPorts: [port] }), kindOf('timeout'));
  });

  test('with the default address policy the same loopback target is refused', async () => {
    const strict = createSafeFetcher({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
    await assert.rejects(strict(url('/ok'), { allowedPorts: [port] }), kindOf('invalid_request'));
  });
});
