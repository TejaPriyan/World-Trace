/**
 * SANDBOX STAND-IN for lucide-react. These are NOT Lucide's icons: each one is the same rounded square, so layout,
 * sizing and colour (currentColor) can be checked. The real glyphs were never rendered here. Every stand-in carries
 * data-icon="<Lucide name>" so a test can tell which icon the interface asked for.
 */
import { createElement } from 'react';
import type { SVGProps } from 'react';

export interface StubIconProps extends Omit<SVGProps<SVGSVGElement>, 'ref'> {
  size?: number | string;
  strokeWidth?: number | string;
  color?: string;
  absoluteStrokeWidth?: boolean;
}

export function makeIcon(name: string) {
  const Icon = ({ size = 24, strokeWidth = 2, color = 'currentColor', className, absoluteStrokeWidth: _abs, ...rest }: StubIconProps) =>
    createElement(
      'svg',
      {
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: color,
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className: ['lucide', className].filter(Boolean).join(' '),
        'data-icon': name,
        ...rest,
      },
      createElement('rect', { x: 4, y: 4, width: 16, height: 16, rx: 4 }),
    );
  Icon.displayName = `StubIcon(${name})`;
  return Icon;
}
