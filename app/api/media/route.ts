import { isCdnUrlExpired } from "../resolve/instagram-metadata";

// Fallback image proxy for cross-origin clients such as the editor PWA.
// Clients fetch social CDN images directly first and only come here when the
// browser fetch fails (an edge without CORS headers, a transient network
// error). It relays raster images from the Instagram/Facebook and X image
// CDNs only, streams them without storing anything, and caps their size.

export const maxDuration = 30;

const ALLOWED_HOST_SUFFIXES = ["cdninstagram.com", "fbcdn.net", "fbsbx.com"];
const ALLOWED_EXACT_HOSTS = new Set(["pbs.twimg.com"]);
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/heic",
  "image/heif",
]);
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 2;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept",
  "Access-Control-Expose-Headers": "Content-Length, Content-Type",
};

function errorResponse(status: number, error: string) {
  return Response.json(
    { error },
    { status, headers: { ...CORS_HEADERS, "Cache-Control": "private, no-store" } },
  );
}

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" },
  });
}

function isAllowedImageUrl(value: URL) {
  if (value.protocol !== "https:" || (value.port && value.port !== "443")) return false;
  if (value.username || value.password) return false;
  const host = value.hostname.toLowerCase();
  return (
    ALLOWED_EXACT_HOSTS.has(host) ||
    ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  );
}

function sniffImageType(bytes: Uint8Array) {
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...bytes.slice(offset, offset + length));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  if (ascii(4, 4) === "ftyp") {
    const brands = ascii(8, 24);
    if (/avi[fs]/.test(brands)) return "image/avif";
    if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return "image/heic";
  }
  return undefined;
}

// Redirects are followed by hand so every hop is checked against the
// allowlist; a CDN redirect can never pull the proxy onto another host.
async function fetchAllowedImage(start: URL, signal: AbortSignal) {
  let target = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(target, {
      headers: {
        Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.91 Safari/537.36",
      },
      redirect: "manual",
      cache: "no-store",
      signal,
    });

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      const next = new URL(location, target);
      if (!isAllowedImageUrl(next)) return { blocked: true as const };
      target = next;
      continue;
    }
    return { response };
  }
  return { blocked: true as const };
}

export async function GET(request: Request) {
  const input = new URL(request.url).searchParams.get("url")?.trim();
  let target: URL;
  try {
    target = new URL(input ?? "");
  } catch {
    return errorResponse(400, "Pass an image URL in the url parameter.");
  }
  if (!isAllowedImageUrl(target)) {
    return errorResponse(403, "Only Instagram and X image CDN links can be relayed.");
  }
  if (isCdnUrlExpired(target.toString(), Date.now() - 60_000)) {
    return errorResponse(
      410,
      "The signed CDN media URL has expired. Re-resolve the post to obtain a fresh URL.",
    );
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeoutId = setTimeout(abort, UPSTREAM_TIMEOUT_MS);
  request.signal.addEventListener("abort", abort, { once: true });
  const cleanup = () => {
    clearTimeout(timeoutId);
    request.signal.removeEventListener("abort", abort);
  };

  try {
    const result = await fetchAllowedImage(target, controller.signal);
    if ("blocked" in result) {
      cleanup();
      return errorResponse(403, "The image redirected to a host that cannot be relayed.");
    }

    const upstream = result.response;
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      cleanup();
      // Pass through statuses the client distinguishes (expired vs gone);
      // anything else is reported as a bad gateway.
      const status = [403, 404, 410, 429].includes(upstream.status) ? upstream.status : 502;
      const message =
        upstream.status === 403 || upstream.status === 410
          ? `The image CDN answered HTTP ${upstream.status}. Signed media URLs may have expired; re-resolve the post.`
          : `The image CDN answered HTTP ${upstream.status}.`;
      return errorResponse(status, message);
    }

    const declaredLength = Number(upstream.headers.get("content-length") ?? "");
    if (declaredLength > MAX_IMAGE_BYTES) {
      await upstream.body.cancel();
      cleanup();
      return errorResponse(413, "The image is too large to relay.");
    }

    // Read the first chunk to confirm the bytes are a raster image. SVG and
    // anything else are refused so the proxy cannot serve active content.
    const reader = upstream.body.getReader();
    const first = await reader.read();
    const head = first.value ?? new Uint8Array();
    const declaredType = (upstream.headers.get("content-type") ?? "")
      .toLowerCase()
      .split(";")[0]
      .trim();
    const contentType = ALLOWED_IMAGE_TYPES.has(declaredType)
      ? declaredType
      : sniffImageType(head);
    if (!contentType || first.done) {
      await reader.cancel();
      cleanup();
      return errorResponse(415, "The CDN did not return an image.");
    }

    let received = head.byteLength;
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(head);
      },
      async pull(streamController) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            cleanup();
            streamController.close();
            return;
          }
          received += chunk.value.byteLength;
          if (received > MAX_IMAGE_BYTES) {
            await reader.cancel();
            cleanup();
            streamController.error(new Error("Image exceeds the relay size limit."));
            return;
          }
          streamController.enqueue(chunk.value);
        } catch (error) {
          cleanup();
          streamController.error(error);
        }
      },
      async cancel() {
        cleanup();
        await reader.cancel();
      },
    });

    const headers = new Headers({
      ...CORS_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=300",
      // Signed Instagram URLs stay valid for days, so a short edge cache keyed
      // on the full URL is safe and makes repeat imports nearly free.
      "Vercel-CDN-Cache-Control": "public, max-age=600",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Content-Type-Options": "nosniff",
    });
    // fetch decodes compressed bodies, so the upstream length is only exact
    // when no content encoding was applied.
    if (declaredLength > 0 && !upstream.headers.get("content-encoding")) {
      headers.set("Content-Length", String(declaredLength));
    }

    return new Response(body, { status: 200, headers });
  } catch {
    cleanup();
    return errorResponse(
      controller.signal.aborted ? 504 : 502,
      "The image CDN could not be reached.",
    );
  }
}
