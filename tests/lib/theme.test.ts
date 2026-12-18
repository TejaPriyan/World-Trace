import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { PALETTE } from '../../src/lib/theme.ts';

describe('palette', () => {
  const css = readFileSync(new URL('../../src/app/globals.css', import.meta.url), 'utf8');

  it('is the same in TypeScript and in the stylesheet', () => {
    for (const [name, hex] of Object.entries(PALETTE)) {
      const m = new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(css);
      assert.ok(m, `globals.css defines --color-${name}`);
      assert.equal(m[1]?.toLowerCase(), hex.toLowerCase(), `--color-${name}`);
    }
  });

  it('defines no palette colour in the stylesheet that TypeScript does not know', () => {
    const names = [...css.matchAll(/--color-([a-z]+):\s*#[0-9a-fA-F]{6}\s*;/g)].map((m) => m[1]);
    for (const n of names) assert.ok(n && n in PALETTE, `${n} is in PALETTE`);
  });

  it('uses only hex values (no gradients or opacity tricks in the tokens)', () => {
    for (const hex of Object.values(PALETTE)) assert.match(hex, /^#[0-9a-f]{6}$/);
  });

  it('meets WCAG AA (>= 4.5:1) contrast for all foreground and semantic label colours on dark panels and badges', () => {
    const parse = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const luminance = ([r, g, b]: [number, number, number]): number => {
      const ch = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * (ch[0] ?? 0) + 0.7152 * (ch[1] ?? 0) + 0.0722 * (ch[2] ?? 0);
    };
    const contrast = (a: [number, number, number], b: [number, number, number]): number => {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const blend = (fg: [number, number, number], bg: [number, number, number], alpha: number): [number, number, number] => [
      Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
      Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
      Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
    ];

    const panel = parse(PALETTE.panel);
    const raised = parse(PALETTE.raised);
    const textKeys = ['fg', 'muted', 'observed', 'reported', 'detected', 'news', 'estimated', 'calculated', 'unverified', 'caution', 'danger'] as const;
    for (const key of textKeys) {
      const fg = parse(PALETTE[key]);
      const badgeBg = blend(fg, panel, 0x1a / 255);
      assert.ok(contrast(fg, panel) >= 4.5, `${key} on panel >= 4.5:1`);
      assert.ok(contrast(fg, raised) >= 4.5, `${key} on raised >= 4.5:1`);
      assert.ok(contrast(fg, badgeBg) >= 4.5, `${key} inside Badge on panel >= 4.5:1`);
    }
  });
});
