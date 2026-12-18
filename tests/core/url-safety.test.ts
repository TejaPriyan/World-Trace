import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  checkMediaUrl,
  ipVersion,
  isPublicAddress,
  isPublicIPv4,
  isPublicIPv6,
  parseIPv4,
  parseIPv6,
  safeUrlOrNull,
} from '../../src/core/url-safety.ts';

describe('IP address classification', () => {
  test('IPv4: public addresses pass; private, loopback, link-local, CGNAT, documentation, multicast and reserved do not', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '198.17.0.1', '198.20.0.1']) {
      assert.equal(isPublicIPv4(ip), true, ip);
    }
    for (const ip of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1',
      '172.31.255.255', '192.168.1.1', '192.0.2.1', '192.0.0.8', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9',
      '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '192.88.99.1',
    ]) {
      assert.equal(isPublicIPv4(ip), false, ip);
    }
    for (const bad of ['1.2.3', '256.1.1.1', '1.2.3.4.5', 'a.b.c.d', '', '01.2.3.-4']) assert.equal(isPublicIPv4(bad), false, bad);
  });

  test('IPv6: only global unicast passes; mapped, NAT64 and 6to4 forms are judged by the IPv4 inside', () => {
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1']) {
      assert.equal(isPublicIPv6(ip), true, ip);
    }
    for (const ip of [
      '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456:789a::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
      '::ffff:169.254.169.254', '2001:db8::1', '2002:7f00:1::', '2002:a00:1::', '64:ff9b::7f00:1', '64:ff9b:1::1', '::127.0.0.1', '2001::1', '100::1', 'fec0::1',
    ]) {
      assert.equal(isPublicIPv6(ip), false, ip);
    }
    for (const bad of ['garbage', '1:2:3', ':::', '1::2::3', 'gggg::1', '12345::1']) assert.equal(isPublicIPv6(bad), false, bad);
  });

  test('isPublicAddress picks the right family and accepts bracketed IPv6', () => {
    assert.equal(isPublicAddress('8.8.8.8'), true);
    assert.equal(isPublicAddress('[2606:4700:4700::1111]'), true);
    assert.equal(isPublicAddress('127.0.0.1'), false);
    assert.equal(isPublicAddress('example.com'), false, 'a name is not an address');
    assert.equal(ipVersion('[::1]'), 6);
    assert.equal(ipVersion('1.2.3.4'), 4);
    assert.equal(ipVersion('cam.example.org'), 0);
  });

  test('parsers', () => {
    assert.deepEqual(parseIPv4('10.0.0.1'), [10, 0, 0, 1]);
    assert.equal(parseIPv4('10.0.0'), null);
    assert.deepEqual(parseIPv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIPv6('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    assert.deepEqual(parseIPv6('2001:db8::8:800:200c:417a'), [0x2001, 0xdb8, 0, 0, 8, 0x800, 0x200c, 0x417a]);
  });
});

describe('checkMediaUrl', () => {
  test('accepts ordinary http(s) URLs on named hosts', () => {
    for (const u of [
      'https://cam.example.org/stream/index.m3u8',
      'http://cam.example.org:8080/x.jpg',
      'https://wzmedia.dot.ca.gov/D7/5_at_Main.stream/playlist.m3u8',
      'https://weathercam.digitraffic.fi/C1451601.jpg?thumbnail=true',
      'https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00001.01101.jpg',
      'https://bücher.example/cam',
      'https://CAM.Example.ORG./x',
    ]) {
      assert.equal(checkMediaUrl(u).ok, true, u);
    }
    assert.equal(safeUrlOrNull('https://cam.example.org/a?b=1'), 'https://cam.example.org/a?b=1');
  });

  test('rejects dangerous schemes, credentials, IP literals in every spelling, internal names, odd ports and junk', () => {
    const bad: Array<[unknown, RegExp]> = [
      ['javascript:alert(1)', /scheme/],
      ['data:text/html,<script>alert(1)</script>', /scheme/],
      ['file:///etc/passwd', /scheme/],
      ['ftp://cam.example.org/a', /scheme/],
      ['blob:https://cam.example.org/abc', /scheme/],
      ['https://user:pw@cam.example.org/', /credentials/],
      ['https://user@cam.example.org/', /credentials/],
      ['http://127.0.0.1/', /IP-literal/],
      ['http://2130706433/', /IP-literal/],
      ['http://0x7f.0.0.1/', /IP-literal/],
      ['http://0177.0.0.1/', /IP-literal/],
      ['http://127.1/', /IP-literal/],
      ['http://169.254.169.254/latest/meta-data/', /IP-literal/],
      ['http://[::1]/', /IP-literal/],
      ['http://[::ffff:127.0.0.1]/', /IP-literal/],
      ['http://8.8.8.8/', /IP-literal/],
      ['http://localhost/x', /single-label|internal/],
      ['http://cam.localhost/', /internal/],
      ['http://printer.local/', /internal/],
      ['http://metadata.google.internal/', /internal/],
      ['http://nas.home.arpa/', /internal/],
      ['http://intranet/x', /single-label/],
      ['https://1.2.3.4.5/', /numeric|valid absolute/], // the WHATWG parser itself refuses a numeric last label that is not a valid IPv4
      ['https://cam.example.org:22/', /port/],
      ['https://cam.example.org:6379/', /port/],
      ['https://cam.example.org:5432/', /port/],
      ['https://cam.example.org/a b', /whitespace/],
      ['https://cam.example.org/\u0000', /whitespace/],
      [`https://cam.example.org/${'a'.repeat(2100)}`, /too long/],
      ['', /empty/],
      ['   ', /empty/],
      ['not a url', /whitespace/],
      ['//cam.example.org/x', /valid absolute/],
      [null, /string/],
      [42, /string/],
      [{}, /string/],
    ];
    for (const [input, why] of bad) {
      const r = checkMediaUrl(input);
      assert.equal(r.ok, false, `should reject ${String(input).slice(0, 60)}`);
      if (!r.ok) assert.match(r.reason, why, String(input).slice(0, 60));
    }
  });

  test('httpsOnly and a custom port allow-list are honoured', () => {
    assert.equal(checkMediaUrl('http://cam.example.org/x', { httpsOnly: true }).ok, false);
    assert.equal(checkMediaUrl('https://cam.example.org/x', { httpsOnly: true }).ok, true);
    assert.equal(checkMediaUrl('https://cam.example.org:9999/x').ok, false);
    assert.equal(checkMediaUrl('https://cam.example.org:9999/x', { allowedPorts: [9999] }).ok, true);
  });
});
