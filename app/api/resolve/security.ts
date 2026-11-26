// Security, SSRF, URL validation, API authentication, and rate-limiting helpers.
import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const OFFICIAL_INSTAGRAM_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
  "instagr.am",
  "www.instagr.am",
]);

export const INSTAGRAM_SOURCE_HOSTS = new Set([
  ...OFFICIAL_INSTAGRAM_HOSTS,
  "ddinstagram.com",
  "www.ddinstagram.com",
]);

export const MAX_URL_INPUT_LENGTH = 2048;
export const MAX_N8N_JSON_BODY_BYTES = 8 * 1024;

export type InstagramUrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; errorCode: "INVALID_INSTAGRAM_URL"; error: string };

export type AuthValidationResult =
  | { ok: true }
  | {
      ok: false;
      status: 401 | 503;
      errorCode: "UNAUTHORIZED" | "AUTH_NOT_CONFIGURED";
      error: string;
    };

export type RateLimitDecision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
};

const INSTAGRAM_PATH_PATTERN =
  /^\/(?:(?:[a-z0-9._-]{1,50}\/)?(?:p|reel|reels|tv)\/[a-z0-9_-]{3,80}|stories\/(?:highlights\/[a-z0-9_-]{3,80}|[a-z0-9._-]{1,50}(?:\/[0-9]{3,40})?)|share\/[a-z0-9_/-]{2,120})\/?$/i;

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const octets = parts.map((segment) => Number.parseInt(segment, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }

  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/**
 * Returns true if the supplied IPv4 or IPv6 literal belongs to a private,
 * loopback, link-local, CGNAT, multicast, or reserved address range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const normalized = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const family = isIP(normalized);
  if (family === 4) return isBlockedIpv4(normalized);
  if (family !== 6) return true;

  if (normalized === "::" || normalized === "::1") return true;
  if (/^(?:fc|fd)[0-9a-f]{0,2}:/i.test(normalized)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(normalized)) return true;

  const mappedDotted = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDotted) return isBlockedIpv4(mappedDotted[1]);

  const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(ipv4);
  }

  // Block 6to4 / Teredo / deprecated IPv4-compatible ranges that can embed internal v4 targets.
  if (normalized.startsWith("2002:") || normalized.startsWith("2001:0:")) return true;
  if (normalized.startsWith("::ffff:")) return true;

  return false;
}

/**
 * Checks whether a hostname is a syntactically unsafe internal, localhost, or
 * disguised numeric/hex/octal IP literal.
 */
export function isBlockedGenericHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!normalized) return true;

  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".arpa")
  ) {
    return true;
  }

  if (isIP(normalized) !== 0) {
    return isBlockedIpAddress(normalized);
  }

  // Reject single-label hostnames and disguised numeric/hex/octal IPv4 literals.
  if (!normalized.includes(".")) return true;
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(normalized)) return true;
  const dotParts = normalized.split(".");
  if (
    dotParts.length <= 4 &&
    dotParts.every((part) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(part))
  ) {
    return true;
  }

  return false;
}

/**
 * Validates generic web URLs (scheme, standard port, no credentials, non-private host).
 */
export function isSafeGenericUrl(value: string): boolean {
  if (!value || value.length > MAX_URL_INPUT_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return false;
    if (url.username || url.password) return false;
    if (url.port && !["80", "443"].includes(url.port)) return false;
    return !isBlockedGenericHostname(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Resolves a hostname via DNS and verifies every returned IP is globally routable.
 */
export async function assertPublicResolvedHost(hostname: string): Promise<boolean> {
  const cleanHost = hostname.trim().replace(/^\[|\]$/g, "");
  if (isBlockedGenericHostname(cleanHost)) return false;
  if (isIP(cleanHost) !== 0) return !isBlockedIpAddress(cleanHost);

  try {
    const records = await lookup(cleanHost, { all: true, verbatim: true });
    if (!records.length) return false;
    return records.every((record) => !isBlockedIpAddress(record.address));
  } catch {
    return false;
  }
}

/**
 * Strictly validates an Instagram URL for supported post, reel, video, story, or share paths.
 */
export function validateInstagramSourceUrl(rawInput: string): InstagramUrlValidationResult {
  const trimmed = rawInput.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_INPUT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "Provide a valid Instagram post, reel, video, story, or share URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "That does not look like a valid Instagram URL.",
    };
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "Instagram links must use http or https.",
    };
  }

  if (parsed.username || parsed.password || (parsed.port && !["80", "443"].includes(parsed.port))) {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "Instagram URL contains disallowed credentials or port.",
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!OFFICIAL_INSTAGRAM_HOSTS.has(host)) {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "Only official instagram.com or instagr.am links are accepted.",
    };
  }

  if (!INSTAGRAM_PATH_PATTERN.test(parsed.pathname)) {
    return {
      ok: false,
      errorCode: "INVALID_INSTAGRAM_URL",
      error: "Use a direct Instagram post, reel, video, story, or share link.",
    };
  }

  parsed.protocol = "https:";
  parsed.hostname = host === "instagr.am" || host === "www.instagr.am" ? host : "www.instagram.com";
  return { ok: true, url: parsed };
}

export function isMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "instagram.com" ||
      host.endsWith(".instagram.com") ||
      host.endsWith(".cdninstagram.com") ||
      host.endsWith(".fbcdn.net") ||
      host.endsWith(".fbsbx.com")
    );
  } catch {
    return false;
  }
}

export function isPostMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const imagePath = /\/v\/t51\.[^/]+-15\//i.test(url.pathname);
    const videoPath =
      /\/v\/t\d+(?:\.[^/]+)?\//i.test(url.pathname) &&
      /\.(mp4|mov|m4v)(?:$|[?#])/i.test(value);
    return (
      isMediaUrl(value) &&
      (/^scontent(?:[.-])/i.test(host) || host.endsWith(".fbcdn.net")) &&
      (imagePath || videoPath)
    );
  } catch {
    return false;
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time bearer / x-api-key validation for the dedicated n8n endpoint.
 */
export function validateN8nApiKey(
  request: Request,
  configuredKey = process.env.N8N_API_KEY,
): AuthValidationResult {
  const expected = configuredKey?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      errorCode: "AUTH_NOT_CONFIGURED",
      error: "Server API key authentication is not configured.",
    };
  }

  const authHeader = request.headers.get("authorization")?.trim() ?? "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const supplied =
    bearerMatch?.[1]?.trim() ||
    request.headers.get("x-api-key")?.trim() ||
    "";

  if (!supplied) {
    return {
      ok: false,
      status: 401,
      errorCode: "UNAUTHORIZED",
      error: "Missing API key. Supply Authorization: Bearer <key> or x-api-key.",
    };
  }

  const valid = timingSafeEqual(sha256(supplied), sha256(expected));
  if (!valid) {
    return {
      ok: false,
      status: 401,
      errorCode: "UNAUTHORIZED",
      error: "Invalid API key.",
    };
  }

  return { ok: true };
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp.slice(0, 64);
  return "anonymous";
}

export function createRateLimiter(options: {
  maxRequests: number;
  windowMs: number;
  maxBuckets?: number;
}) {
  const maxRequests = Math.max(1, options.maxRequests);
  const windowMs = Math.max(1000, options.windowMs);
  const maxBuckets = options.maxBuckets ?? 2000;
  const buckets = new Map<string, number[]>();

  return {
    check(key: string, nowMs = Date.now()): RateLimitDecision {
      const cutoff = nowMs - windowMs;
      const existing = buckets.get(key)?.filter((stamp) => stamp > cutoff) ?? [];

      if (existing.length >= maxRequests) {
        const oldest = existing[0] ?? nowMs;
        const resetAtMs = oldest + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
        buckets.set(key, existing);
        return {
          allowed: false,
          limit: maxRequests,
          remaining: 0,
          resetAtMs,
          retryAfterSeconds,
        };
      }

      existing.push(nowMs);
      buckets.set(key, existing);

      if (buckets.size > maxBuckets) {
        for (const [entryKey, stamps] of buckets.entries()) {
          if (stamps.every((stamp) => stamp <= cutoff)) {
            buckets.delete(entryKey);
          }
          if (buckets.size <= maxBuckets) break;
        }
      }

      return {
        allowed: true,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - existing.length),
        resetAtMs: (existing[0] ?? nowMs) + windowMs,
        retryAfterSeconds: 0,
      };
    },
    reset() {
      buckets.clear();
    },
  };
}

function positiveEnvInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const publicLimiter = createRateLimiter({
  maxRequests: positiveEnvInt("RATE_LIMIT_MAX_REQUESTS", 30),
  windowMs: positiveEnvInt("RATE_LIMIT_WINDOW_MS", 60_000),
});

const n8nLimiter = createRateLimiter({
  maxRequests: positiveEnvInt("N8N_RATE_LIMIT_MAX_REQUESTS", 60),
  windowMs: positiveEnvInt("RATE_LIMIT_WINDOW_MS", 60_000),
});

export function checkEndpointRateLimit(
  scope: "public" | "n8n",
  request: Request,
): RateLimitDecision {
  const key = `${scope}:${getClientIp(request)}`;
  return scope === "n8n" ? n8nLimiter.check(key) : publicLimiter.check(key);
}

/**
 * Reads a request JSON body up to `maxBytes` without buffering unbounded payloads.
 */
export async function readJsonBodyWithLimit(
  request: Request,
  maxBytes = MAX_N8N_JSON_BODY_BYTES,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413; errorCode: string; error: string }
> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return {
      ok: false,
      status: 413,
      errorCode: "PAYLOAD_TOO_LARGE",
      error: `Request body exceeds ${maxBytes} bytes.`,
    };
  }

  if (!request.body) {
    return {
      ok: false,
      status: 400,
      errorCode: "INVALID_JSON",
      error: "Request body must be a JSON object containing url.",
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return {
          ok: false,
          status: 413,
          errorCode: "PAYLOAD_TOO_LARGE",
          error: `Request body exceeds ${maxBytes} bytes.`,
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      errorCode: "INVALID_JSON",
      error: "Unable to read request body.",
    };
  }

  const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8").trim();
  if (!rawText) {
    return {
      ok: false,
      status: 400,
      errorCode: "INVALID_JSON",
      error: "Request body is empty.",
    };
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        status: 400,
        errorCode: "INVALID_JSON",
        error: "Request body must be a JSON object.",
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      status: 400,
      errorCode: "INVALID_JSON",
      error: "Malformed JSON body.",
    };
  }
}

/**
 * Streams a text/HTML response up to `maxBytes` to avoid unbounded memory usage.
 */
export async function readTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel();
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    return "";
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
