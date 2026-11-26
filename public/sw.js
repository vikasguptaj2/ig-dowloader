const SHELL_CACHE = "downflow-shell-v10";
const LEGACY_CACHE_PREFIXES = ["download-images-shell-", "downflow-shell-"];
const DEVICE_DOWNLOAD_PATH = "/__device-download";
const DEVICE_DOWNLOAD_CAPABILITY = "downflow-device-download-v1";
const STREAMABLE_VIDEO_HOSTS = ["video.twimg.com"];
const APP_SHELL = [
  "/",
  "/manifest.webmanifest",
  "/instagram-mark.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key !== SHELL_CACHE &&
                LEGACY_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)),
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "device-download-capability") return;
  event.ports[0]?.postMessage({ capability: DEVICE_DOWNLOAD_CAPABILITY });
});

function sanitizeDownloadFileName(value) {
  const sanitized = (value || "video.mp4")
    .replace(/[^a-z0-9._-]+/gi, "_")
    .replace(/^\.+/, "")
    .slice(0, 140);
  return sanitized || "video.mp4";
}

function isStreamableVideoSource(sourceUrl) {
  const hostname = sourceUrl.hostname.toLowerCase();
  return (
    STREAMABLE_VIDEO_HOSTS.includes(hostname) ||
    hostname.endsWith(".cdninstagram.com") ||
    hostname.endsWith(".fbcdn.net")
  );
}

function isDevelopmentOrDynamicAsset(request, url) {
  const path = url.pathname;
  if (
    path.startsWith("/_next/webpack-hmr") ||
    path.startsWith("/__nextjs") ||
    path.startsWith("/_next/static/development/") ||
    /hmr|turbopack|\.hot-update\.|\[|%5b/i.test(path)
  ) {
    return true;
  }

  if (url.searchParams.has("_rsc") || url.searchParams.has("rsc")) {
    return true;
  }

  const accept = request.headers?.get?.("accept") ?? "";
  if (accept.includes("text/event-stream")) {
    return true;
  }

  return Boolean(
    request.headers?.has?.("rsc") || request.headers?.has?.("next-router-state-tree"),
  );
}

function isCacheableResponse(request, url, response) {
  if (!response || !response.ok || response.type !== "basic") return false;

  const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
  const isCodeAsset =
    url.pathname.startsWith("/_next/static/") ||
    ["script", "style"].includes(request.destination);

  // Never poison JS/CSS cache slots with HTML fallback or error pages.
  if (isCodeAsset && contentType.includes("text/html")) {
    return false;
  }

  return true;
}

async function fetchDownloadSource(sourceUrl, range) {
  let lastError;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const headers = new Headers();
      if (range) headers.set("Range", range);

      const response = await fetch(sourceUrl, {
        cache: "no-store",
        credentials: "omit",
        headers,
        mode: "cors",
        redirect: "follow",
        referrerPolicy: "no-referrer",
      });

      if (response.ok || response.status === 206) return response;
      lastError = new Error(`Source returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }

  throw lastError ?? new Error("Source download failed");
}

async function streamDeviceDownload(request, requestUrl) {
  try {
    const rawSource = requestUrl.searchParams.get("source");
    const sourceUrl = new URL(rawSource ?? "");
    if (sourceUrl.protocol !== "https:" || !isStreamableVideoSource(sourceUrl)) {
      return new Response("Unsupported download source.", { status: 400 });
    }

    const fileName = sanitizeDownloadFileName(requestUrl.searchParams.get("filename"));
    const upstream = await fetchDownloadSource(
      sourceUrl.toString(),
      request.headers.get("Range"),
    );
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "Content-Security-Policy": "default-src 'none'",
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    });

    for (const name of ["Accept-Ranges", "Content-Length", "Content-Range"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }

    return new Response(upstream.body, {
      headers,
      status: upstream.status,
      statusText: upstream.statusText,
    });
  } catch {
    return new Response("The source download failed.", {
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
      status: 502,
    });
  }
}

async function cacheFirst(request, url) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (isCacheableResponse(request, url, response)) {
    await cache.put(request, response.clone());
  }
  return response;
}

async function networkFirst(request, url, cacheKey = request) {
  const cache = await caches.open(SHELL_CACHE);

  try {
    const response = await fetch(request);
    if (isCacheableResponse(request, url, response)) {
      await cache.put(cacheKey, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname === DEVICE_DOWNLOAD_PATH) {
    event.respondWith(streamDeviceDownload(request, url));
    return;
  }

  if (url.pathname.startsWith("/api/")) return;

  if (isDevelopmentOrDynamicAsset(request, url)) {
    if (
      url.pathname.startsWith("/_next/webpack-hmr") ||
      url.pathname.startsWith("/__nextjs") ||
      url.pathname.startsWith("/_next/static/development/") ||
      /turbopack|\.hot-update\./i.test(url.pathname)
    ) {
      void caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) =>
                LEGACY_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)),
              )
              .map((key) => caches.delete(key)),
          ),
        )
        .then(() => self.registration?.unregister?.())
        .catch(() => undefined);
    }
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, url, "/"));
    return;
  }

  if (
    url.pathname.startsWith("/_next/static/") ||
    ["script", "style"].includes(request.destination)
  ) {
    event.respondWith(networkFirst(request, url));
    return;
  }

  if (
    ["font", "image"].includes(request.destination) ||
    APP_SHELL.includes(url.pathname)
  ) {
    event.respondWith(cacheFirst(request, url));
  }
});
