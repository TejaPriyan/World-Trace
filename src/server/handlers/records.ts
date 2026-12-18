/**
 * One record by id (`/api/records/[id]`), one camera (`/api/cameras/[id]`) and how to show that camera
 * (`/api/cameras/[id]/stream`). Nothing here is invented: a record is returned only when a source really supplied
 * it, and a camera's badge comes from `describePlayback`, which never calls a still image live.
 */
import type { CameraPlayback, PlaybackVerification } from '../../core/playback.ts';
import type { SourceDescriptor } from '../../core/registry.ts';
import type { DataCategory, WtRecord } from '../../core/types.ts';
import type { Handler } from '../http-util.ts';
import { buildItemEnvelope, envelopeResponse, errorEnvelope } from '../../core/envelope.ts';
import { describePlayback, isCameraRecord } from '../../core/playback.ts';
import { describeSource } from '../../core/registry.ts';
import { verifyHls } from '../camera-verify.ts';
import { badRequest, guard, idParam, requestOrigin } from '../http-util.ts';
import { resolveRecord } from '../record-lookup.ts';

export interface RecordDetail {
  /** The full record, including the provider's original fields for the source inspector. */
  record: WtRecord;
  source: SourceDescriptor;
  /** True when the provider was asked again for this record (expiring links, or ?refresh=1). */
  refreshed: boolean;
  /**
   * True when the record is a copy this server saved in its database earlier, because nothing newer could be had.
   * `record.fetchedAt` says how old the copy is.
   */
  fromStorage: boolean;
  /** For cameras: what can honestly be shown. Null for every other kind of record. */
  playback: CameraPlayback | null;
}

/** What to tell the reader about a copy read from the database. */
export function storedCopyNote(fetchedAt: string): string {
  return `This is a copy that this server saved earlier, fetched ${fetchedAt}. The source had nothing newer to give just now, so it may be out of date.`;
}

function detailHandler(category?: DataCategory): Handler {
  return async (req, app, ctx) => {
    const limited = guard(req, app);
    if (limited) return limited;
    const id = idParam(ctx);
    if (!id) return badRequest(app, 'A record id is required.', 'Record ids look like "source:id".');
    const sp = new URL(req.url).searchParams;
    const res = await resolveRecord(app, id, { ...(category ? { category } : {}), refresh: sp.get('refresh') === '1' });
    const nowMs = app.rt.now();
    if (!res.ok) return envelopeResponse(errorEnvelope([res.error], nowMs, { id }));
    const def = res.connector.def;
    const data: RecordDetail = {
      record: res.record,
      source: describeSource(def, app.rt.env, app.rt.health.get(def.id), app.rt.isEnabled(def)),
      refreshed: res.refreshed,
      fromStorage: res.fromStorage,
      playback: isCameraRecord(res.record) ? describePlayback(res.record, nowMs) : null,
    };
    const notes = res.fromStorage ? [storedCopyNote(res.record.fetchedAt)] : [];
    return envelopeResponse(buildItemEnvelope({ data, sources: [res.report], notes, nowMs, query: { id } }));
  };
}

/** GET /api/records/[id] */
export const recordHandler: Handler = detailHandler();
/** GET /api/cameras/[id] */
export const cameraHandler: Handler = detailHandler('camera');

export interface CameraStreamData {
  playback: CameraPlayback;
  refreshed: boolean;
  /** True when the camera record is a stored copy (see RecordDetail.fromStorage). */
  fromStorage: boolean;
}

/**
 * GET /api/cameras/[id]/stream[?verify=1][&refresh=1]
 * Describes how to show the camera. With verify=1 an HLS stream's playlist is fetched by the server (through the SSRF
 * guard) and read, so "LIVE" can be earned. WORLDTRACE never proxies or mirrors the video itself.
 */
export const cameraStreamHandler: Handler = async (req, app, ctx) => {
  const sp = new URL(req.url).searchParams;
  const verify = sp.get('verify') === '1';
  const limited = guard(req, app, verify ? 4 : 1);
  if (limited) return limited;
  const id = idParam(ctx);
  if (!id) return badRequest(app, 'A camera id is required.', 'Camera ids look like "source:id".');

  const res = await resolveRecord(app, id, { category: 'camera', refresh: sp.get('refresh') === '1' });
  const nowMs = app.rt.now();
  if (!res.ok) return envelopeResponse(errorEnvelope([res.error], nowMs, { id }));
  const rec = res.record;
  if (!isCameraRecord(rec)) {
    return envelopeResponse(errorEnvelope([{ code: 'internal_error', message: 'This record is not a camera.', sourceId: rec.sourceId }], nowMs, { id }));
  }

  let verification: PlaybackVerification | null = null;
  const extraNotes: string[] = [];
  if (verify) {
    const m = rec.meta;
    if (m.mediaType === 'live_video' && m.streamKind === 'hls' && m.streamUrl) {
      verification = await verifyHls(app, m.streamUrl, requestOrigin(req, app));
    } else if (m.mediaType === 'live_video' && m.streamKind === 'dash') {
      extraNotes.push('DASH streams are not checked by the server. Whether it plays is only known once the player loads it.');
    } else {
      extraNotes.push('Nothing to verify: only HLS streams can be checked by the server.');
    }
  }
  const playback = describePlayback(rec, app.rt.now(), verification);
  playback.notes.push(...extraNotes);
  const data: CameraStreamData = { playback, refreshed: res.refreshed, fromStorage: res.fromStorage };
  const notes = res.fromStorage ? [storedCopyNote(rec.fetchedAt)] : [];
  return envelopeResponse(buildItemEnvelope({ data, sources: [res.report], notes, nowMs, query: verify ? { id, verify: '1' } : { id } }));
};
