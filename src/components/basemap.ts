import { resolveStyle } from '@/lib/map-style';

/**
 * The basemap this build uses. NEXT_PUBLIC_MAP_STYLE_URL is read at build time (the NEXT_PUBLIC_ prefix is what lets
 * the browser see it, and it holds a style address, never a secret).
 */
export const BASEMAP = resolveStyle(process.env.NEXT_PUBLIC_MAP_STYLE_URL);
