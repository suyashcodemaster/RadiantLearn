import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let cachedR2Client: S3Client | null = null;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function getR2Client(): S3Client {
  if (!cachedR2Client) {
    cachedR2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${getRequiredEnv('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: getRequiredEnv('R2_ACCESS_KEY_ID'),
        secretAccessKey: getRequiredEnv('R2_SECRET_ACCESS_KEY'),
      },
    });
  }
  return cachedR2Client;
}

export async function presignGetObject(
  r2Key: string,
  ttlSeconds: number
): Promise<{ url: string; expiresAt: string }> {
  const key = r2Key.trim();
  if (!key) throw new Error('r2Key must be a non-empty string');
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('ttlSeconds must be a positive finite number');
  }

  const expiresIn = Math.floor(ttlSeconds);
  const command = new GetObjectCommand({ Bucket: getRequiredEnv('R2_BUCKET_NAME'), Key: key });
  const url = await getSignedUrl(getR2Client(), command, { expiresIn });
  return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
}
