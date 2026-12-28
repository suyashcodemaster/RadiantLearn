import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { QualityOption, SignUrlRequest, SignUrlResponse } from '../shared/contracts';
import { presignGetObject } from './_lib/r2';
import {
  VALID_QUALITIES,
  getAdminClient,
  handleCors,
  normalizeVariants,
  parseBody,
  requireAuth,
  sendJson,
} from './_lib/supabase';

interface LectureSignRow {
  id: string;
  variants: unknown;
  captions_r2_key: string | null;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, { error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' });
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;

    const body = parseBody(req) as Partial<SignUrlRequest> | null;
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON request body', code: 'INVALID_BODY' });
      return;
    }

    const lectureId = typeof body.lectureId === 'string' ? body.lectureId.trim() : '';
    const quality = body.quality;
    if (!lectureId) {
      sendJson(res, 400, { error: 'lectureId is required', code: 'INVALID_LECTURE_ID' });
      return;
    }
    if (typeof quality !== 'string' || !VALID_QUALITIES.has(quality as QualityOption)) {
      sendJson(res, 400, {
        error: 'quality must be one of audio, 360p, 480p, 720p, 1080p',
        code: 'INVALID_QUALITY',
      });
      return;
    }

    const ttlSeconds =
      typeof body.demoTtlSeconds === 'number' && Number.isFinite(body.demoTtlSeconds)
        ? Math.min(3600, Math.max(15, Math.round(body.demoTtlSeconds)))
        : 300;

    const { data: lecture, error } = await getAdminClient()
      .from('lectures')
      .select('id, variants, captions_r2_key')
      .eq('id', lectureId)
      .maybeSingle<LectureSignRow>();
    if (error) {
      console.error('Failed to query lecture for signing:', error.message);
      sendJson(res, 500, { error: 'Failed to load lecture', code: 'LECTURE_LOAD_FAILED' });
      return;
    }
    if (!lecture) {
      sendJson(res, 404, { error: 'Lecture not found', code: 'LECTURE_NOT_FOUND' });
      return;
    }

    const variants = normalizeVariants(lecture.variants);
    if (variants.length === 0) {
      sendJson(res, 404, { error: 'Lecture is not yet available', code: 'LECTURE_UNAVAILABLE' });
      return;
    }

    const variant = variants.find((v) => v.quality === quality);
    if (!variant) {
      sendJson(res, 404, {
        error: `Quality ${quality} is not available for this lecture`,
        code: 'VARIANT_NOT_FOUND',
      });
      return;
    }

    const captionsKey = lecture.captions_r2_key?.trim() || null;
    const [signedMedia, signedCaptions] = await Promise.all([
      presignGetObject(variant.r2Key, ttlSeconds),
      captionsKey ? presignGetObject(captionsKey, ttlSeconds) : Promise.resolve(null),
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
    sendJson(res, 500, { error: 'Internal Server Error', code: 'INTERNAL_ERROR' });
  }
}
