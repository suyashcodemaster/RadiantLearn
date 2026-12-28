import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Lecture } from '../shared/contracts';
import {
  getAdminClient,
  handleCors,
  normalizeVariants,
  requireAuth,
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
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (handleCors(req, res)) return;
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    sendJson(res, 405, { error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' });
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;

    const { data, error } = await getAdminClient()
      .from('lectures')
      .select('id, title, description, duration_seconds, sort_order, variants, captions_r2_key')
      .order('sort_order', { ascending: true });
    if (error) {
      console.error('Failed to query lectures:', error.message);
      sendJson(res, 500, { error: 'Failed to load lectures', code: 'LECTURES_LOAD_FAILED' });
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
    }));

    sendJson(res, 200, { lectures });
  } catch (err) {
    console.error('Unhandled error in /api/lectures:', err);
    sendJson(res, 500, { error: 'Internal Server Error', code: 'INTERNAL_ERROR' });
  }
}
