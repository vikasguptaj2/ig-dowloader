# downflow

A focused PWA and structured metadata service for resolving media, captions, hashtags, mentions, and engagement metadata exposed by public Instagram posts, reels, videos, stories, and X/Twitter posts.

## What it does

- Accepts public Instagram (`/p/`, `/reel/`, `/reels/`, `/tv/`, `/stories/`, `/share/`), X/Twitter, or supported public links in the web UI or installed PWA share target.
- Resolves public page and embed metadata without browser-exposed API keys.
- Extracts original Instagram captions (structured JSON and reliable captioned embed markup), Open Graph fallback previews, Unicode hashtags, mentions, creator username, publication date, engagement counts, single-item dimensions/duration, and `HEAD`-probed file sizes when exposed.
- Distinguishes `"available"`, `"empty"`, `"partial"`, and `"unavailable"` captions and never fabricates missing counts or bypasses login walls/private accounts.
- Exposes `GET /api/resolve`, authenticated `GET`/`POST /api/n8n/resolve` for n8n/InstaOps automation, and `GET /api/health`.
- Keeps media downloads direct from source CDNs in the browser (photos converted locally to PNG, videos downloaded as MP4 via Service Worker streaming or Blob).

## Licensing & Deployment Notice

> **Important:** The upstream repository (`https://github.com/testingkitten/downflow-instagram-downloader`) does not contain a `LICENSE` file and `package.json` is marked `"private": true`. Before deploying or redistributing a modified copy publicly, verify licensing/permission with the original author and ensure you only process content you own or have permission to access.

## Requirements

- **Node.js:** `>= 22.6` (verified target: Node.js `v24.19.0`)
- **npm:** `11.17.0` or compatible

## Local Setup & Commands

1. **Install dependencies:**

```powershell
npm install
```

2. **Configure environment variables (required for `/api/n8n/resolve`):**

```powershell
Copy-Item .env.example .env.local
```

Edit `.env.local` and set a long random secret for `N8N_API_KEY`.

3. **Run TypeScript check & regression tests:**

```powershell
npm run typecheck
npm test
```

4. **Build for production:**

```powershell
npm run build
```

5. **Run locally on port 3001:**

```powershell
npm run dev -- --port 3001
```

Open `http://localhost:3001`.

## Environment Variables

See [`.env.example`](.env.example):

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `N8N_API_KEY` | Yes (for `/api/n8n/resolve`) | — | Server-side secret token checked against `Authorization: Bearer <key>` or `x-api-key`. Never prefix with `NEXT_PUBLIC_`. |
| `RATE_LIMIT_MAX_REQUESTS` | No | `30` | Max requests per IP per window on `GET /api/resolve`. |
| `N8N_RATE_LIMIT_MAX_REQUESTS` | No | `60` | Max requests per IP per window on `/api/n8n/resolve`. |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Sliding-window duration in milliseconds. |

## API Reference

### `GET /api/health`

Lightweight readiness check that performs no upstream requests and leaks no secrets.

```json
{
  "ok": true,
  "status": "healthy",
  "service": "downflow-instagram-downloader",
  "version": "0.1.0",
  "timestamp": "2026-11-27T00:00:00.000Z"
}
```

### `GET /api/resolve?url=<ENCODED_URL>`

Public resolver used by the browser UI (preserves Instagram, X/Twitter, and SSRF-hardened generic fallback). Returns `status: "ready"` or uncached `status: "embed-only"`.

### `GET /api/n8n/resolve?url=<ENCODED_INSTAGRAM_URL>` & `POST /api/n8n/resolve`

Dedicated authenticated endpoint restricted strictly to official Instagram URLs (`Cache-Control: private, no-store`, max JSON body `8 KB`, constant-time API key check, per-IP rate limiting).

**Request headers:**

```http
Authorization: Bearer YOUR_N8N_API_KEY
Content-Type: application/json
```

*(Alternatively pass `x-api-key: YOUR_N8N_API_KEY`.)*

**POST JSON body:**

```json
{
  "url": "https://www.instagram.com/reel/EXAMPLE/"
}
```

**PowerShell test example:**

```powershell
$headers = @{
  Authorization = "Bearer YOUR_N8N_API_KEY"
  "Content-Type" = "application/json"
}
$body = @{ url = "https://www.instagram.com/reel/EXAMPLE/" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/n8n/resolve" -Headers $headers -Body $body | ConvertTo-Json -Depth 10
```

**Sample response (`200 OK`):**

```json
{
  "ok": true,
  "status": "ready",
  "platform": "instagram",
  "kind": "reel",
  "canonicalUrl": "https://www.instagram.com/reel/EXAMPLE/",
  "embedUrl": "https://www.instagram.com/reel/EXAMPLE/embed/captioned/",
  "sourceUsername": "example_creator",
  "sourceId": "EXAMPLE",
  "caption": "Example caption #reels @creator",
  "captionStatus": "available",
  "captionSource": "structured",
  "hashtags": ["#reels"],
  "mentions": ["@creator"],
  "postMetadata": {
    "publishedAt": "2025-01-15T12:00:00.000Z",
    "likeCount": 120,
    "commentCount": 8,
    "playCount": 1450,
    "width": 720,
    "height": 1280,
    "durationSeconds": 14.2,
    "fileSizeBytes": 2410512,
    "mediaCount": 1,
    "imageCount": 0,
    "videoCount": 1
  },
  "media": [
    {
      "type": "video",
      "url": "https://scontent.cdninstagram.com/...",
      "thumbnailUrl": "https://scontent.cdninstagram.com/...",
      "fileSizeBytes": 2410512,
      "expiresAt": "2025-01-18T12:00:00.000Z"
    }
  ]
}
```

> Unavailable optional fields (`likeCount`, `commentCount`, `playCount`, `publishedAt`, `width`, `height`, `durationSeconds`, `fileSizeBytes`) are omitted rather than zero-filled.

**Error codes (`/api/n8n/resolve`):**

- `401 UNAUTHORIZED` / `503 AUTH_NOT_CONFIGURED`
- `400 MISSING_URL` / `INVALID_JSON` / `413 PAYLOAD_TOO_LARGE`
- `422 INVALID_INSTAGRAM_URL` / `MEDIA_UNAVAILABLE` / `LOGIN_REQUIRED`
- `404 PRIVATE_OR_UNAVAILABLE`
- `410 EXPIRED_MEDIA_URL`
- `429 RATE_LIMIT_EXCEEDED` / `UPSTREAM_RATE_LIMITED`
- `502 NETWORK_FAILURE` / `UNEXPECTED_FORMAT`
- `504 UPSTREAM_TIMEOUT`

### `GET /api/media?url=<ENCODED_CDN_URL>`

Fallback raster image relay for cross-origin clients on `*.cdninstagram.com`, `*.fbcdn.net`, `*.fbsbx.com`, and `pbs.twimg.com` (15 MB cap, manual redirect allowlist, SVG blocked).

## n8n HTTP Request Node Configuration

1. **Method:** `POST`
2. **URL:** `https://YOUR_VERCEL_DOMAIN/api/n8n/resolve`
3. **Authentication:** Generic Credential Type → **Header Auth** (Name: `Authorization`, Value: `Bearer YOUR_N8N_API_KEY`, or Name: `x-api-key`)
4. **Send Body:** `JSON`
5. **Body Parameters:** `url` = `{{ $json.instagramUrl }}`
6. **Downstream handling:** Read `media[0].url` (or iterate `media[]`), `caption`, `captionStatus`, `hashtags`, `mentions`, and `postMetadata` directly; download or upload `media[].url` to Cloudinary quickly before the Instagram CDN `expiresAt` (`oe`) timestamp lapses.

## Vercel Deployment

1. Confirm licensing/permission for your target repo.
2. Push to your Git provider (or deploy via Vercel CLI).
3. In Vercel **Project Settings → Environment Variables**, add `N8N_API_KEY` (and optional rate-limit vars) for Production/Preview.
4. Deploy. Serverless functions use Node.js runtime (`maxDuration = 30`, internal upstream budget `15s`).

## Known Limitations

- Public posts/reels/carousels/stories only: private accounts, age/login-gated posts, and IP-level Instagram rate limits cannot be bypassed.
- Signed CDN links expire (`oe` parameter); upload or consume URLs promptly.
- Built-in rate limiting uses in-memory per-instance sliding windows; for multi-region Vercel deployments, pair with Vercel WAF or an external store (e.g. Upstash Redis).
- Pre-existing companion code in `android/` (`ShareDownloadWorker.java`) calls `POST /api/resolve` and `GET /api/download`, which do not match the web app's `GET /api/resolve` and `GET /api/media` routes (kept untouched per project scope).

## Rollback Instructions

An unmodified backup was created at `..\insta-ig-downloader-caption-backup-2026-11-27\`. To roll back manually:

1. Stop any running dev server (`Ctrl+C`).
2. Restore `package.json`, `README.md`, `app/api/resolve/route.ts`, `app/api/media/route.ts`, `app/page.tsx`, and `app/globals.css` from `..\insta-ig-downloader-caption-backup-2026-11-27\`.
3. Remove the added files: `app/api/resolve/instagram-metadata.ts`, `app/api/resolve/security.ts`, `app/api/resolve/instagram-core.ts`, `app/api/resolve/instagram-handler.ts`, `app/api/health/route.ts`, `app/api/n8n/resolve/route.ts`, `app/instagram-metadata-panel.tsx`, `.env.example`, and `tests/`.

## Troubleshooting

- **`503 Server API key authentication is not configured`:** Ensure `N8N_API_KEY` is set in `.env.local` (local) or Vercel Environment Variables and restart the server.
- **`429` or `embed-only` with `UPSTREAM_RATE_LIMITED`:** Instagram throttled the server IP; wait a few minutes and retry.
- **Clipboard copy reports unavailable:** Browser clipboard APIs require `https://` or `http://localhost` (secure context).
- **Stale metadata after upgrading:** Old `downflow:resolve-cache:v2` entries are automatically discarded in favor of `downflow:resolve-cache:v3-instaops`.
