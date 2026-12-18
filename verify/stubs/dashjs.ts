/* eslint-disable */
/**
 * SANDBOX STAND-IN for dash.js. IT IS NOT DASH.JS. It never loads a manifest or decodes media; it only lets the camera
 * viewer's DASH code path run: initialize() reports "playing" after a moment, unless the address contains "/denied",
 * in which case the player's "error" event fires.
 */
const g = globalThis as any;
const rec = (g.__dashStub ??= { initialized: [] as string[], reset: 0 });

class PlayerStub {
  private handlers = new Map<string, ((e: unknown) => void)[]>();
  private timer = 0;
  on(event: string, fn: (e: unknown) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
  }
  initialize(video: HTMLVideoElement, url: string, _autoPlay: boolean): void {
    rec.initialized.push(url);
    this.timer = window.setTimeout(() => {
      if (/\/denied/.test(url)) for (const fn of this.handlers.get('error') ?? []) fn({ error: 'manifest' });
      else video.dispatchEvent(new Event('playing'));
    }, 300);
  }
  reset(): void {
    rec.reset++;
    window.clearTimeout(this.timer);
  }
}

const dashjs = { MediaPlayer: () => ({ create: () => new PlayerStub() }) };
export default dashjs;
