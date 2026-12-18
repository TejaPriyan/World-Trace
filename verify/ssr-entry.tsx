/**
 * SANDBOX VERIFICATION RIG: server-render smoke test. Renders <AtlasApp /> to a string with no `window`, no `document`
 * and no `localStorage`, which is what Next.js does for the first paint. It must produce the start-up screen and must
 * not touch any browser-only global.
 */
import { renderToString } from 'react-dom/server';
import { AtlasApp } from '@/components/atlas-app';

export function render(): string {
  return renderToString(<AtlasApp />);
}
