import crypto from 'crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Lecture } from '../shared/contracts';
import {
  TtlCache,
  getAdminClient,
  handleCors,
  normalizeVariants,
  requireAuth,
  sendError,
  sendJson,
} from './_lib/supabase';

interface LectureRow {
  id: string;
  title: string;
  description: string | null;
  duration_seconds: number | null;
  sort_order: number | null;
  variants: unknown;
  captions_r2_key: string | null;
  course_id?: string | null;
  chapter?: string | null;
}

const lecturesCache = new TtlCache<{ lectures: Lecture[]; etag: string }>(30_000, 32);

function getCourseIdFilter(req: VercelRequest): string | undefined {
  const raw = req.query?.courseId;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const normalizedTarget = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => {
    const tag = part.trim();
    return tag === '*' || tag === etag || tag.replace(/^W\//, '') === normalizedTarget;
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (handleCors(req, res)) return;
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    sendError(res, 'METHOD_NOT_ALLOWED');
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;

    const courseId = getCourseIdFilter(req);
    const cacheKey = courseId ?? '__all__';
    let cached = lecturesCache.get(cacheKey);

    if (!cached) {
      let query = getAdminClient()
        .from('lectures')
        .select('*')
        .order('sort_order', { ascending: true });
      if (courseId) {
        query = query.eq('course_id', courseId);
      }

      const { data, error } = await query;
      if (error) {
        console.error('Failed to query lectures:', error.message);
        sendError(res, 'LECTURES_LOAD_FAILED');
        return;
      }

      const lectures: Lecture[] = ((data ?? []) as LectureRow[]).map((row) => ({
        id: row.id,
        title: row.title,
        description: row.description ?? '',
        durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : 0,
        sortOrder: typeof row.sort_order === 'number' ? row.sort_order : 0,
        variants: normalizeVariants(row.variants),
        hasCaptions: Boolean(row.captions_r2_key?.trim()),
        ...(typeof row.course_id === 'string' && row.course_id.trim()
          ? { courseId: row.course_id.trim() }
          : {}),
        ...(typeof row.chapter === 'string' && row.chapter.trim()
          ? { chapter: row.chapter.trim() }
          : {}),
      }));

      const etag = `W/"${crypto.createHash('sha256').update(JSON.stringify(lectures)).digest('hex').slice(0, 16)}"`;
      cached = { lectures, etag };
      lecturesCache.set(cacheKey, cached);
    }

    res.setHeader('ETag', cached.etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    if (matchesEtag(req.headers['if-none-match'], cached.etag)) {
      res.status(304).end();
      return;
    }

    sendJson(res, 200, { lectures: cached.lectures });
  } catch (err) {
    console.error('Unhandled error in /api/lectures:', err);
    sendError(res, 'INTERNAL_ERROR');
  }
}
