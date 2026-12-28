# RadiantLearn

Course lecture player for Android, iOS, and desktop/mobile browsers built with Expo (`expo-video`), React + Vite (`web/`), Supabase, Cloudflare R2, and Vercel Serverless Functions. Streams and downloads gated CS50x lectures with resumable offline playback, quality controls tailored for 1.5 GB/day mobile plans, and app-level content protection.

**Live Web App & API:** `https://radiantlearn.vercel.app` *(API routes under `/api/*` are auth-gated and return `401` without a Supabase JWT)*

## Why the 1.5 GB/day Quality Policy Works This Way

Most students on capped cellular plans burn through a day's data fast if an app silently defaults to 1080p. RadiantLearn defaults to **480p on cellular** and **720p on Wi-Fi**, keeps **1080p** and **Audio-Only** one tap away, and shows exact **MB/GB** sizes before streaming or downloading (no percentages—just the actual data cost). If a pick exceeds your daily cellular budget, you get a warning banner, not a block. The student always has the final say.

## What's Built

- **Shared contracts (`shared/contracts.ts`):** Frozen framework-agnostic TypeScript types reused by `api/`, `mobile/`, and `web/`.
- **Auth & single-session API (`api/_lib/supabase.ts`):** Bearer JWT verification via Supabase Admin (`sb_secret_` / `service_role`), subscription status + expiry enforcement (`403 SUBSCRIPTION_EXPIRED`), race-safe `active_device_id` single-session check with explicit `x-claim-session: true`, and optional `ALLOWED_ORIGINS` CORS handling.
- **Private R2 signing & captions (`api/_lib/r2.ts`, `api/lectures.ts`, `api/sign-url.ts`):** Presigned `GetObject` URLs supporting HTTP `Range` (default `300s`, clamped Demo TTL `15–3600s`), private `captions_r2_key` returning short-lived `captionsUrl` without exposing raw keys, and `404` on placeholder lectures.
- **Offline leases (`api/_lib/lease.ts`, `api/refresh-lease.ts`):** HMAC-SHA256 signer + `timingSafeEqual` verifier (default `10 days`, clamped Demo override `1–14400 min`) returning `serverTime` for clock-tamper checks.
- **Mobile storage & quality policy (`mobile/src/`):** Chunked `expo-secure-store` Supabase session adapter, `480p` cellular / `720p` Wi-Fi defaults, exact **MB/GB** `QualitySheet` (no percentages) with non-blocking daily budget warning, per-lecture cellular tracking, **Storage Saver** prompt at ≥95%, and disabled *Coming soon* cards.
- **Resumable downloads & player (`mobile/src/`):** `expo-video` background playback + lock-screen/Now Playing controls, `0.5x–2x` speed, Audio-Only + quality switch preserving timestamp/rate, `CC` `.srt` modal with `401/403` refresh, 5s rewind after interruptions/`>5 min` away, `.part` HTTP `Range` resume with ~500 KB persistence, silent `401/403` URL refresh, NetInfo Wi-Fi-only pause/auto-resume, 150 MB disk buffer + size verification before rename, missing-file guard, and disk-full error handling.
- **Mobile protection & logout:** Android `FLAG_SECURE`, iOS screen-capture blackout veil + pause, 15s moving watermark, clock-tamper lock, and `secureLogout()` (aborts downloads, wipes `Documents/lectures/` + SecureStore + AsyncStorage, local Supabase sign-out).
- **Web classroom & landing page (`web/`):** Dark-mode MathonGo-inspired landing page with interactive MB/GB quality preview, scroll-reveal animations, CS50x curriculum filter/accordion, and honest platform matrix; theatre player with 15s moving watermark, `controlsList="nodownload"`, blocked right-click, synced searchable clickable `.srt` transcript, keyboard shortcuts (`Space`/`K`, `J`/`L`, `M`, `F`, `C`), 5s rewind, `AbortController` race guard, mid-stream URL refresh, and Demo Controls popover.
- **Media seed & ops:** Multipart R2 upload of CS50x `Intro`–`L5` (all 5 qualities + `.srt`) and `L6` (no `1080p`) totaling **9.48 GB decimal** (under R2's 10 GB free tier), `L7–L10` & `AI` placeholders, Postgres `service_role` grant fix, `vercel.json` unified API + SPA deploy, `mobile/eas.json` APK profiles, temporary redacted Live Debug Log, Phase 5 minimization (`-44.8%` lines), and `9/9` live production smoke checks.

## Stack

- **Mobile:** React Native, TypeScript, Expo SDK 58 Dev Client, `expo-video`, `expo-file-system`, `expo-secure-store`, `expo-screen-capture`, `@react-native-community/netinfo`, `@react-navigation/native-stack`
- **Web:** React 19, Vite, TypeScript, plain CSS (`web/`, served from `web/dist` at `/` on Vercel)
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

# Terminal 2 (Mobile)
cd mobile && npx expo start --dev-client

# Terminal 3 (Web — optional, proxies /api to :3000)
cd web && npm install && npm run dev
```

### Android APK (Free Cloud Build via EAS) & iOS Note

Expo Go cannot run native background audio or screen-capture APIs. `mobile/eas.json` is preconfigured for installable Android APKs:

```bash
cd mobile
npx eas-cli login
npx eas-cli build --platform android --profile preview       # standalone APK
npx eas-cli build --platform android --profile development   # Dev Client APK
```

Open the QR code / download link from Expo on your Android phone to install. For **macOS / Windows / iOS** without a Mac or paid Apple Developer account (`$99/yr`), use the live web player at `https://radiantlearn.vercel.app`.

## Known Trade-offs

- **App-level protection vs. hardware DRM:** Uses `FLAG_SECURE` / iOS capture blackout, a moving watermark, short-lived signed URLs, and app-private storage instead of paid Widevine/FairPlay DRM. Downloaded MP4/M4A files are not byte-encrypted on disk (doing so without Widevine/FairPlay would require a local decrypting HTTP proxy); the per-user key in `expo-secure-store` protects local metadata/leases, and logout wipes both the key and all downloaded files.
- **iOS still screenshots:** iOS does not expose an OS-level screenshot block to non-DRM apps, so recording/mirroring gets paused + blacked out while the watermark traces leaks.
- **Single-session deterrent:** `active_device_id` checks deter casual account sharing; logging in on a new device explicitly claims the session via `x-claim-session: true`.
- **Demo content cap:** CS50x `Intro`–`Lecture 5` are uploaded across all 5 qualities + `.srt` captions, and `Lecture 6` omits `1080p` to stay within Cloudflare R2's 10 GB decimal free tier (9.48 GB used). `Lectures 7–10` and `AI` appear as disabled "Coming soon" placeholders.
- **Desktop & iOS browsers:** Browsers cannot block OS screenshots or screen recording, so the web player relies on the moving viewer watermark, short-lived signed URLs, and single-session enforcement to trace leaks.
- **Verification note:** `api/`, `mobile/`, and `web/` pass strict `tsc --noEmit --noUnusedLocals --noUnusedParameters`, `web/` builds cleanly under 500 kB, and all 9 live API smoke checks + `/` HTML checks pass on Vercel. Physical-device Android testing is next.

## License

[MIT](LICENSE)
