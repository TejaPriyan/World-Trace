/* eslint-disable */
/**
 * SANDBOX STAND-IN for hls.js. IT IS NOT HLS.JS and it never touches a network or decodes a frame.
 *
 * It implements the few calls src/components/camera/camera-viewer.tsx makes, and decides what to report from the
 * playlist address the test data uses (the addresses are made up and end in .invalid, so nothing can be fetched):
 *   /live...    -> the <video> element is told it is playing
 *   /vod...     -> the same (a recording plays, which is why the server-side check matters)
 *   /denied...  -> a fatal "manifest load" error with HTTP 403, repeated after each retry the app makes
 *   anything else -> a fatal "manifest load" error without a status
 * It records what the app did with it in window.__hlsStub so a test can check the player is cleaned up.
 */
const g = globalThis as any;
const rec = (g.__hlsStub ??= { created: [] as string[], destroyed: 0, retries: 0, recovered: 0 });

type Fn = (...a: any[]) => void;

class HlsStub {
  static isSupported(): boolean {
    return true;
  }
  static Events = { ERROR: 'hlsError', MANIFEST_PARSED: 'hlsManifestParsed' } as const;
  static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError', OTHER_ERROR: 'otherError' } as const;

  private handlers = new Map<string, Fn[]>();
  private url = '';
  private video: HTMLVideoElement | null = null;
  private timers: number[] = [];
  private dead = false;

  constructor(_config?: unknown) {}

  on(event: string, fn: Fn): void {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
  }
  loadSource(url: string): void {
    this.url = url;
    rec.created.push(url);
  }
  attachMedia(video: HTMLVideoElement): void {
    this.video = video;
    this.begin();
  }
  startLoad(): void {
    rec.retries++;
    this.begin();
  }
  recoverMediaError(): void {
    rec.recovered++;
  }
  destroy(): void {
    this.dead = true;
    rec.destroyed++;
    for (const t of this.timers) window.clearTimeout(t);
    this.timers = [];
  }

  private later(fn: () => void, ms: number): void {
    this.timers.push(
      window.setTimeout(() => {
        if (!this.dead) fn();
      }, ms),
    );
  }
  private emit(event: string, ...args: any[]): void {
    for (const fn of this.handlers.get(event) ?? []) fn(event, ...args);
  }
  private begin(): void {
    if (!this.video || !this.url) return;
    const path = new URL(this.url).pathname;
    if (/\/(live|vod)/.test(path)) {
      this.later(() => this.video?.dispatchEvent(new Event('playing')), 350);
      return;
    }
    const code = /\/denied/.test(path) ? 403 : undefined;
    this.later(() => this.emit(HlsStub.Events.ERROR, { fatal: true, type: HlsStub.ErrorTypes.NETWORK_ERROR, details: 'manifestLoadError', ...(code ? { response: { code } } : {}) }), 200);
  }
}

export default HlsStub;
