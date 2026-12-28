# RadiantLearn

Mobile course lecture player for Android and iOS built with Expo (`expo-video`), Supabase, Cloudflare R2, and Vercel Serverless Functions. Streams and downloads gated CS50x lectures with resumable offline playback, quality controls tailored for 1.5 GB/day mobile plans, and app-level content protection.

**Live Backend API:** `https://radiantlearn.vercel.app` *(auth-gated — returns `401` without a Supabase JWT)*

## Why the 1.5 GB/day Quality Policy Works This Way

Most students on capped cellular plans burn through a day's data fast if an app silently defaults to 1080p. RadiantLearn defaults to **480p on cellular** and **720p on Wi-Fi**, keeps **1080p** and **Audio-Only** one tap away, and shows exact **MB/GB** sizes before streaming or downloading (no percentages—just the actual data cost). If a pick exceeds your daily cellular budget, you get a warning banner, not a block. The student always has the final say.

## Key Features

- **Private R2 streaming + captions:** Vercel Functions verify the Supabase JWT, subscription status, and single active device session (`x-device-id`), then return short-lived presigned Cloudflare R2 URLs (default 300s) plus an optional `.srt` transcript URL (`CC` button in the player).
- **Resumable offline downloads:** Downloads into app-private sandboxed storage (`Documents/lectures/`) via `.part` files with HTTP `Range` resume, ~500 KB progress persistence, silent URL refresh on `401/403`, a 150 MB disk safety buffer, exact size verification before rename, and automatic Wi-Fi-only pause/resume.
- **Offline leases & clock-tamper check:** 10-day HMAC-SHA256 signed offline lease stored in `expo-secure-store`, countdown badge, one-tap **Refresh All Licenses**, and a clock rollback check against the last verified `serverTime`.
- **Playback polish:** Background audio + lock-screen/Now Playing controls, `0.5x–2x` speed, Audio-Only mode, smart 5-second rewind after interruptions or `>5 min` away, timestamp/speed preservation across quality switches, and **Storage Saver** (prompts to delete watched downloads at ≥95% while keeping progress).
- **Content protection:** Android `FLAG_SECURE` screenshot/recording block, iOS screen-capture blackout veil + pause, moving user email + timestamp watermark (every 15s), private sandboxed files, and full wipe on logout (aborts active downloads, deletes local files, clears SecureStore/metadata).
- **Demo / Dev Controls (Settings):** Overrides URL TTL (30s), offline lease length (1 min), and a client-side expired-subscription toggle so edge cases can be tested live without touching backend data.

## Stack

- **Mobile:** React Native, TypeScript, Expo SDK 58 Dev Client, `expo-video`, `expo-file-system`, `expo-secure-store`, `expo-screen-capture`, `@react-native-community/netinfo`, `@react-navigation/native-stack`
- **Backend:** Vercel Serverless Functions (`api/`), `@supabase/supabase-js`, `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, Node `crypto` HMAC-SHA256
- **Shared types:** `shared/contracts.ts` (framework-agnostic so a future Windows/macOS web client can reuse it)
- **Storage & Auth:** Supabase (Auth + Postgres with RLS) + private Cloudflare R2 bucket

## Quick Local Setup

Requires **Node.js 22+**, a Supabase project, a private Cloudflare R2 bucket, and an Expo Dev Client build (native background audio and screen-capture APIs do not run in Expo Go).

```bash
cp .env.example .env.local          # fill in Supabase, R2, and LEASE_HMAC_SECRET
cp .env.example mobile/.env         # keep only EXPO_PUBLIC_* values here
```

Generate `LEASE_HMAC_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

In **Supabase SQL Editor**, create `public.profiles` and `public.lectures` (with `captions_r2_key text`), enable RLS with no public policies, and grant table privileges to `service_role`:

```sql
grant select, insert, update, delete on table public.profiles to service_role;
grant select, insert, update, delete on table public.lectures to service_role;
```

Install dependencies and typecheck:

```bash
cd api && npm install && npm run typecheck
cd ../mobile && npm install && npm run typecheck
```

Run locally:

```bash
# Terminal 1 (from repo root; on a physical phone, set EXPO_PUBLIC_API_BASE_URL to your PC LAN IP)
npx vercel dev

# Terminal 2
cd mobile && npx expo start --dev-client
```

## Known Trade-offs

- **App-level protection vs. hardware DRM:** Uses `FLAG_SECURE` / iOS capture blackout, a moving watermark, short-lived signed URLs, and app-private storage instead of paid Widevine/FairPlay DRM. Downloaded MP4/M4A files are not byte-encrypted on disk (doing so without Widevine/FairPlay would require a local decrypting HTTP proxy); the per-user key in `expo-secure-store` protects local metadata/leases, and logout wipes both the key and all downloaded files.
- **iOS still screenshots:** iOS does not expose an OS-level screenshot block to non-DRM apps, so recording/mirroring gets paused + blacked out while the watermark traces leaks.
- **Single-session deterrent:** `active_device_id` checks deter casual account sharing; logging in on a new device explicitly claims the session via `x-claim-session: true`.
- **Demo content cap:** CS50x `Intro`–`Lecture 5` are uploaded across all 5 qualities + `.srt` captions, and `Lecture 6` omits `1080p` to stay within Cloudflare R2's 10 GB decimal free tier (9.48 GB used). `Lectures 7–10` and `AI` appear as disabled "Coming soon" placeholders.
- **Desktop web later:** Windows/macOS support is planned as a separate responsive web app (watermark + signed URLs + single-session, no Electron/DRM). `api/` already supports optional `ALLOWED_ORIGINS` CORS configuration for it.
- **Verification note:** `api/` and `mobile/` pass strict `tsc --noEmit --noUnusedLocals --noUnusedParameters`. Physical-device verification of the edge-case checklist is still pending on device hardware.

## License

[MIT](LICENSE)
