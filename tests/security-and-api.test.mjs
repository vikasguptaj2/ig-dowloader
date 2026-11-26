import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createRateLimiter,
  isBlockedIpAddress,
  isPostMediaUrl,
  isSafeGenericUrl,
  readJsonBodyWithLimit,
  readTextWithLimit,
  validateInstagramSourceUrl,
  validateN8nApiKey,
} from "../app/api/resolve/security.ts";
import {
  expandInstagramShareUrl,
  resolveInstagramTarget,
} from "../app/api/resolve/instagram-core.ts";
import {
  extractCdnUrlExpiry,
  extractStructuredOwnerUsername,
  instagramMetadata,
  isCdnUrlExpired,
} from "../app/api/resolve/instagram-metadata.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function makeDeps(fetchImpl) {
  return {
    extractMetadata: instagramMetadata,
    extractOwnerUsername: extractStructuredOwnerUsername,
    isPostMediaUrl,
    isInstagramHost: (host) =>
      ["instagram.com", "www.instagram.com", "instagr.am"].includes(host),
    isSafePublicUrl: isSafeGenericUrl,
    extractCdnUrlExpiry,
    isCdnUrlExpired,
    readTextWithLimit,
    fetchImpl,
  };
}

test("API authentication checks missing key, wrong key, bearer and x-api-key", () => {
  const unconfigured = validateN8nApiKey(new Request("http://localhost/api/n8n/resolve"), "");
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.status, 503);

  const missingHeader = validateN8nApiKey(
    new Request("http://localhost/api/n8n/resolve"),
    "super-secret-token",
  );
  assert.equal(missingHeader.ok, false);
  assert.equal(missingHeader.status, 401);

  const wrongHeader = validateN8nApiKey(
    new Request("http://localhost/api/n8n/resolve", {
      headers: { Authorization: "Bearer wrong-token" },
    }),
    "super-secret-token",
  );
  assert.equal(wrongHeader.ok, false);
  assert.equal(wrongHeader.status, 401);

  const validBearer = validateN8nApiKey(
    new Request("http://localhost/api/n8n/resolve", {
      headers: { Authorization: "Bearer super-secret-token" },
    }),
    "super-secret-token",
  );
  assert.equal(validBearer.ok, true);

  const validHeader = validateN8nApiKey(
    new Request("http://localhost/api/n8n/resolve", {
      headers: { "x-api-key": "super-secret-token" },
    }),
    "super-secret-token",
  );
  assert.equal(validHeader.ok, true);
});

test("Instagram URL validator accepts supported URLs and rejects SSRF/non-media paths", () => {
  const validReel = validateInstagramSourceUrl(
    "https://www.instagram.com/reel/DgMFO3AzmQM/?igsh=abc",
  );
  assert.equal(validReel.ok, true);

  const validReels = validateInstagramSourceUrl(
    "https://instagram.com/creator/reels/DgMFO3AzmQM/",
  );
  assert.equal(validReels.ok, true);

  const invalidRoot = validateInstagramSourceUrl("https://www.instagram.com/");
  assert.equal(invalidRoot.ok, false);
  assert.equal(invalidRoot.errorCode, "INVALID_INSTAGRAM_URL");

  const invalidHost = validateInstagramSourceUrl("https://evil.example.com/reel/DgMFO3AzmQM/");
  assert.equal(invalidHost.ok, false);

  const invalidCreds = validateInstagramSourceUrl(
    "https://user:pass@www.instagram.com/reel/DgMFO3AzmQM/",
  );
  assert.equal(invalidCreds.ok, false);
});

test("SSRF defense blocks internal IPv4, IPv6, mapped IPv4, CGNAT, and disguised IPs", () => {
  const blockedUrls = [
    "http://localhost/secret",
    "http://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://100.64.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "https://example.com:8080/",
    "ftp://example.com/file",
  ];
  for (const url of blockedUrls) {
    assert.equal(isSafeGenericUrl(url), false, `Expected blocked URL: ${url}`);
  }

  assert.equal(isBlockedIpAddress("::ffff:7f00:1"), true);
  assert.equal(isBlockedIpAddress("fc00::1"), true);
  assert.equal(isBlockedIpAddress("fe80::1"), true);
  assert.equal(isBlockedIpAddress("8.8.8.8"), false);
  assert.equal(isSafeGenericUrl("https://example.com/post/1"), true);
});

test("rate limiter blocks requests past limit and reports retryAfterSeconds", () => {
  const limiter = createRateLimiter({ maxRequests: 2, windowMs: 10_000 });
  const t0 = 1_000_000;
  assert.equal(limiter.check("ip1", t0).allowed, true);
  assert.equal(limiter.check("ip1", t0 + 100).allowed, true);
  const third = limiter.check("ip1", t0 + 200);
  assert.equal(third.allowed, false);
  assert.ok(third.retryAfterSeconds >= 1);
  assert.equal(limiter.check("ip1", t0 + 10_500).allowed, true);
});

test("readJsonBodyWithLimit rejects oversized payloads", async () => {
  const big = JSON.stringify({ url: "https://www.instagram.com/p/ABC/", pad: "a".repeat(9000) });
  const res = await readJsonBodyWithLimit(
    new Request("http://localhost/api/n8n/resolve", {
      method: "POST",
      body: big,
      headers: { "content-type": "application/json" },
    }),
    8192,
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 413);
});

test("resolver preserves backward-compatible ready payload when caption is unavailable", async () => {
  const futureOe = (Math.floor(Date.now() / 1000) + 3600).toString(16);
  const videoUrl = `https://scontent.cdninstagram.com/v/t50.2886-16/reel.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6Inhwdl9wcm9ncmVzc2l2ZS5JTlNUQUdSQU0ifQ%3D%3D&oe=${futureOe}`;
  const coverUrl = `https://scontent.cdninstagram.com/v/t51.2885-15/cover.jpg?oe=${futureOe}`;

  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-length": "123456" },
      });
    }
    if (url.includes("/embed/captioned/")) {
      return new Response("<html><meta property='og:description' content='Instagram' /></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(
      `<html>
        <link rel="canonical" href="https://www.instagram.com/reel/DgMFO3AzmQM/" />
        <meta property="og:image" content="${coverUrl}" />
        <meta property="og:description" content="Log in • Instagram" />
        <script type="application/json">${JSON.stringify({
          code: "DgMFO3AzmQM",
          user: { username: "creator_handle" },
          video_url: videoUrl,
        })}</script>
      </html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  };

  const outcome = await resolveInstagramTarget(
    new URL("https://www.instagram.com/reel/DgMFO3AzmQM/"),
    makeDeps(mockFetch),
  );

  assert.equal(outcome.httpStatus, 200);
  assert.equal(outcome.payload.ok, true);
  assert.equal(outcome.payload.status, "ready");
  assert.equal(outcome.payload.platform, "instagram");
  assert.equal(outcome.payload.kind, "reel");
  assert.equal(outcome.payload.sourceUsername, "creator_handle");
  assert.equal(outcome.payload.sourceId, "DgMFO3AzmQM");
  assert.equal(outcome.payload.captionStatus, "unavailable");
  assert.equal(outcome.payload.caption, undefined);
  assert.equal(outcome.payload.media.length, 1);
  assert.equal(outcome.payload.media[0].type, "video");
  assert.equal(outcome.payload.media[0].url, videoUrl);
  assert.equal(outcome.payload.media[0].thumbnailUrl, coverUrl);
  assert.equal(outcome.payload.media[0].fileSizeBytes, 123456);
  assert.equal(outcome.payload.postMetadata.fileSizeBytes, 123456);
});

test("resolver succeeds with ready payload when caption is empty and accepts modern v/tN video paths", async () => {
  const futureOe = (Math.floor(Date.now() / 1000) + 3600).toString(16);
  const modernVideoUrl = `https://scontent-iad3-1.cdninstagram.com/o1/v/t16/f2/m86/video.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6Inhwdl9wcm9ncmVzc2l2ZS5JTlNUQUdSQU0ifQ%3D%3D&oe=${futureOe}`;

  assert.equal(
    isPostMediaUrl(`https://scontent.cdninstagram.com/v/t50.2886-16/reel.mp4?oe=${futureOe}`),
    true,
  );
  assert.equal(isPostMediaUrl(modernVideoUrl), true);
  assert.equal(
    isPostMediaUrl(`https://scontent.cdninstagram.com/v/t51.2885-19/avatar.jpg?oe=${futureOe}`),
    false,
  );
  assert.equal(
    isPostMediaUrl(`https://evil.example.com/v/t50.2886-16/reel.mp4?oe=${futureOe}`),
    false,
  );

  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "HEAD") {
      return new Response(null, { status: 405 });
    }
    if (url.includes("/embed/captioned/")) {
      return new Response("<html></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(
      `<html>
        <link rel="canonical" href="https://www.instagram.com/reel/EMPTY123/" />
        <script type="application/json">${JSON.stringify({
          code: "EMPTY123",
          caption: { text: "" },
          user: { username: "empty_caption_user" },
          video_url: modernVideoUrl,
        })}</script>
      </html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  };

  const outcome = await resolveInstagramTarget(
    new URL("https://www.instagram.com/reel/EMPTY123/"),
    makeDeps(mockFetch),
  );

  assert.equal(outcome.httpStatus, 200);
  assert.equal(outcome.payload.ok, true);
  assert.equal(outcome.payload.status, "ready");
  assert.equal(outcome.payload.captionStatus, "empty");
  assert.equal(outcome.payload.caption, "");
  assert.equal(outcome.payload.sourceUsername, "empty_caption_user");
  assert.equal(outcome.payload.media.length, 1);
  assert.equal(outcome.payload.media[0].url, modernVideoUrl);
  assert.equal(outcome.payload.media[0].fileSizeBytes, undefined);
});

test("resolver classifies upstream rate limiting, 404 unavailable, timeouts, and share expansion", async () => {
  const rateLimited = await resolveInstagramTarget(
    new URL("https://www.instagram.com/p/RATE123/"),
    makeDeps(async () => new Response("", { status: 429 })),
  );
  assert.equal(rateLimited.httpStatus, 429);
  assert.equal(rateLimited.payload.status, "embed-only");
  assert.equal(rateLimited.payload.errorCode, "UPSTREAM_RATE_LIMITED");
  assert.equal(rateLimited.payload.retryable, true);

  const notFound = await resolveInstagramTarget(
    new URL("https://www.instagram.com/p/GONE123/"),
    makeDeps(async () => new Response("", { status: 404 })),
  );
  assert.equal(notFound.httpStatus, 404);
  assert.equal(notFound.payload.errorCode, "PRIVATE_OR_UNAVAILABLE");

  const timedOut = await resolveInstagramTarget(
    new URL("https://www.instagram.com/p/TIME123/"),
    makeDeps(async () => {
      throw new DOMException("Aborted", "AbortError");
    }),
  );
  assert.equal(timedOut.httpStatus, 504);
  assert.equal(timedOut.payload.errorCode, "UPSTREAM_TIMEOUT");

  const expanded = await expandInstagramShareUrl(
    new URL("https://www.instagram.com/share/reel/xyz/"),
    makeDeps(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://www.instagram.com/reel/EXPANDED1/" },
      }),
    ),
  );
  assert.equal(expanded.pathname, "/reel/EXPANDED1/");
});

test("UI layout fixes, cache-busting key, and metadata panel controls are present", async () => {
  const [css, pageTsx, panelTsx, healthRoute, n8nRoute] = await Promise.all([
    fs.readFile(path.join(PROJECT_ROOT, "app/globals.css"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "app/page.tsx"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "app/instagram-metadata-panel.tsx"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "app/api/health/route.ts"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "app/api/n8n/resolve/route.ts"), "utf8"),
  ]);

  // Verify fixed-height clipping and download-dock overlap fixes
  assert.match(css, /html,\s*\r?\nbody\s*\{[^}]*min-height:\s*100%/);
  assert.doesNotMatch(css, /html,\s*\r?\nbody\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.site-frame\.has-instagram-metadata\s*\{[^}]*height:\s*auto/);
  assert.match(css, /\.workspace-section\.has-instagram-metadata\s+\.download-dock\s*\{[^}]*position:\s*static/);
  assert.match(css, /\.ig-caption-body\s*\{[^}]*overflow-y:\s*auto/);

  // Verify old v2 cache cannot shadow new metadata
  assert.match(pageTsx, /RESOLVE_CACHE_STORAGE_KEY\s*=\s*"downflow:resolve-cache:v3-instaops"/);
  assert.match(pageTsx, /removeItem\(LEGACY_RESOLVE_CACHE_STORAGE_KEY\)/);
  assert.match(pageTsx, /typeof entry\.result\.captionStatus === "string"/);

  // Verify required UI actions
  assert.match(panelTsx, /Copy caption/);
  assert.match(panelTsx, /Copy media URL/);
  assert.match(panelTsx, /Copy JSON/);
  assert.match(panelTsx, /Download JSON/);

  // Verify health & n8n endpoints exist and avoid secrets in responses
  assert.match(healthRoute, /status:\s*"healthy"/);
  assert.match(n8nRoute, /validateN8nApiKey/);
  assert.match(n8nRoute, /private, no-store/);
});
