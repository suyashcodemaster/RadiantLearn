import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let cachedR2Client: S3Client | null = null;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getR2Client(): S3Client {
  if (!cachedR2Client) {
    const accountId = getRequiredEnv('R2_ACCOUNT_ID');
    const accessKeyId = getRequiredEnv('R2_ACCESS_KEY_ID');
    const secretAccessKey = getRequiredEnv('R2_SECRET_ACCESS_KEY');

    cachedR2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    });
  }
  return cachedR2Client;
}

export async function presignGetObject(
  r2Key: string,
  ttlSeconds: number
): Promise<{ url: string; expiresAt: string }> {
  const normalizedKey = r2Key.trim();
  if (!normalizedKey) {
    throw new Error('r2Key must be a non-empty string');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('ttlSeconds must be a positive finite number');
  }

  const bucketName = getRequiredEnv('R2_BUCKET_NAME');
  const expiresIn = Math.floor(ttlSeconds);
  const command = new GetObjectCommand({
    Bucket: bucketName,
    Key: normalizedKey,
  });

  const url = await getSignedUrl(getR2Client(), command, { expiresIn });
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  return { url, expiresAt };
}
