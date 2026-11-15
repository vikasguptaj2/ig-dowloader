# downflow

A focused PWA for resolving media exposed by public Instagram posts, reels, videos, stories, and X/Twitter posts.

## What it does

- Accepts a full Instagram, X, or Twitter URL in the input field or installed PWA share target.
- Resolves public page and embed metadata without API keys.
- Shows every exposed image, video, and X animated-GIF MP4 in its original order.
- Extracts direct MP4 variants for video posts and keeps their image thumbnails for preview.
- Prefers the original image rendition and highest-resolution audio-bearing MP4 variant without upscaling.
- Starts each resolved item as its own download; photos are converted to full-resolution PNG files and videos remain individual MP4 files.
- Fetches media directly from Instagram/X into the browser and converts photos to PNG locally. This app never relays or stores media on Vercel.
- Reuses successful post resolutions from the device for five minutes and briefly caches successful resolver responses at the CDN. "Embed-only" answers (no media found) are never cached, since they are usually a passing login wall or rate limit.
- Falls back to the source's public embed when direct media is not exposed.
- Reads X posts from the public syndication JSON first (every photo, real file format), with the x.com page as a fallback. Expands t.co short links and Instagram `/share/` links before resolving.

## Interface decisions

Paste a link, preview the media, then download individual items or use Download all. Auto-download remains optional. Shared links use the existing lightweight download handoff. Results stay visible until cleared; the app does not reload after a download starts, since handing a video to the browser is not proof that the transfer has finished.

The idle screen has one fully clickable Install app button. It hides while browsing media and after an installation signal, a standalone launch, or a remembered installation in the same browser. Instructions appear on demand when a native prompt is unavailable. A new browser install offer overrides the stored flag (for example, after uninstalling). Installation cannot be detected reliably across separate browsers or isolated iOS storage; see [PWA installation detection](https://web.dev/learn/pwa/detection).

The simplification pass removes the automatic refresh, duplicate input wrappers, an extra empty-state dot layer, install-button decoration, and unused service-worker cache-expiry parameters. Existing platform detection, progress rings, downloaded-image feedback, and local media processing already serve the workflow and are retained.

## Important limitation

This app does not bypass login walls, private accounts, protected posts, rate limits, or media URLs the source does not expose to a public page or embed request. Use it only for content you own or have permission to save.

## Run locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Deploy

The app is designed to run on Vercel with no environment variables. The static interface is CDN-hosted. The main compute route is the small `/api/resolve` metadata parser, which keeps all upstream work within a 15-second budget. Media previews and downloads in this app go directly from the source CDN to the user's device.

`/api/media?url=` is a fallback image relay for other cross-origin clients (the image editor PWA uses it only when a direct browser fetch of a CDN image fails). It accepts https URLs on `*.cdninstagram.com`, `*.fbcdn.net`, `*.fbsbx.com` and `pbs.twimg.com` only, checks every redirect hop against that list, relays raster images only (no SVG), caps them at 15 MB, streams without storing, sends `Access-Control-Allow-Origin: *`, and is cached for 5 minutes in the browser and 10 minutes at the CDN.
