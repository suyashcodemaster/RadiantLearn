import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { LectureVariant, SignUrlRequest, SignUrlResponse } from '../shared/contracts';
import { presignGetObject } from './_lib/r2';
import {
  TtlCache,
  getAdminClient,
  handleCors,
  normalizeVariants,
  parseBody,
  parseQuality,
  requireAuth,
  sendError,
  sendJson,
} from './_lib/supabase';

interface LectureSignRow {
  id: string;
  variants: unknown;
  captions_r2_key: string | null;
}

interface CachedLectureMeta {
  variants: LectureVariant[];
  captionsKey: string | null;
}

const lectureMetaCache = new TtlCache<CachedLectureMeta>(30_000, 128);

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendError(res, 'METHOD_NOT_ALLOWED');
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;

    const body = parseBody(req) as Partial<SignUrlRequest> | null;
    if (!body) {
      sendError(res, 'INVALID_BODY');
      return;
    }

    const lectureId = typeof body.lectureId === 'string' ? body.lectureId.trim() : '';
    if (!lectureId) {
      sendError(res, 'INVALID_LECTURE_ID');
      return;
    }

    const quality = parseQuality(body.quality);
    if (!quality) {
      sendError(res, 'INVALID_QUALITY');
      return;
    }

    const ttlSeconds =
      typeof body.demoTtlSeconds === 'number' && Number.isFinite(body.demoTtlSeconds)
        ? Math.min(3600, Math.max(15, Math.round(body.demoTtlSeconds)))
        : 300;

    let meta = lectureMetaCache.get(lectureId);
    if (!meta) {
      const { data: lecture, error } = await getAdminClient()
        .from('lectures')
        .select('id, variants, captions_r2_key')
        .eq('id', lectureId)
        .maybeSingle<LectureSignRow>();
      if (error) {
        console.error('Failed to query lecture for signing:', error.message);
        sendError(res, 'LECTURE_LOAD_FAILED');
        return;
      }
      if (!lecture) {
        sendError(res, 'LECTURE_NOT_FOUND');
        return;
      }

      meta = {
        variants: normalizeVariants(lecture.variants),
        captionsKey: lecture.captions_r2_key?.trim() || null,
      };
      lectureMetaCache.set(lectureId, meta);
    }

    if (meta.variants.length === 0) {
      sendError(res, 'LECTURE_UNAVAILABLE');
      return;
    }

    const variant = meta.variants.find((v) => v.quality === quality);
    if (!variant) {
      sendError(res, 'VARIANT_NOT_FOUND', undefined, `Quality ${quality} is not available for this lecture`);
      return;
    }

    const [signedMedia, signedCaptions] = await Promise.all([
      presignGetObject(variant.r2Key, ttlSeconds),
      meta.captionsKey ? presignGetObject(meta.captionsKey, ttlSeconds) : Promise.resolve(null),
    ]);

    const response: SignUrlResponse = {
      url: signedMedia.url,
      expiresAt: signedMedia.expiresAt,
      sizeBytes: variant.sizeBytes,
      serverTime: new Date().toISOString(),
      ...(signedCaptions ? { captionsUrl: signedCaptions.url } : {}),
    };
    sendJson(res, 200, response);
  } catch (err) {
    console.error('Unhandled error in /api/sign-url:', err);
    sendError(res, 'INTERNAL_ERROR');
  }
}
