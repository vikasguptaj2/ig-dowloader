import { NextResponse } from "next/server";
import {
  REQUEST_HEADERS,
  cleanValue,
  createTimedSignal,
  extractAttribute,
  extractCanonical,
  extractMeta,
  getPostKind,
  type MediaItem,
} from "./instagram-core";
import {
  createRequestDeadline,
  expandInstagramShareUrlForApi,
  resolveInstagramPostForApi,
} from "./instagram-handler";
import {
  INSTAGRAM_SOURCE_HOSTS,
  MAX_URL_INPUT_LENGTH,
  assertPublicResolvedHost,
  checkEndpointRateLimit,
  isSafeGenericUrl,
  readTextWithLimit,
} from "./security";

// The route keeps its own upstream budget (15 s) well below this limit.
// If Vercel kills the function instead, its 504 page carries no CORS header
// and a cross-origin client only sees an opaque "Failed to fetch".
export const maxDuration = 30;
export const runtime = "nodejs";

const TWITTER_SOURCE_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "m.twitter.com",
  "fxtwitter.com",
  "www.fxtwitter.com",
  "vxtwitter.com",
  "www.vxtwitter.com",
  "fixupx.com",
  "www.fixupx.com",
  "fixvx.com",
  "www.fixvx.com",
]);

// Short links are expanded first, then dispatched to the matching resolver.
const SHORT_LINK_HOSTS = new Set(["t.co"]);
const MAX_CAROUSEL_ITEMS = 20;
const MAX_GENERIC_MEDIA_ITEMS = 24;
const MAX_GENERIC_HTML_BYTES = 3_000_000;

function jsonResponse(
  payload: unknown,
  options: {
    status?: number;
    browserTtl?: number;
    cdnTtl?: number;
    headers?: Record<string, string>;
  } = {},
) {
  const { status = 200, browserTtl = 0, cdnTtl = 0, headers: extraHeaders = {} } = options;
  const headers = new Headers({
    "Cache-Control":
      cdnTtl > 0 ? `public, max-age=${browserTtl}` : "private, no-store",
    // The resolver exposes public metadata and public CDN URLs so an installed
    // editor PWA on a different origin can import a shared social link.
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });

  if (cdnTtl > 0) {
    headers.set(
      "Vercel-CDN-Cache-Control",
      `public, max-age=${cdnTtl}, stale-while-revalidate=60`,
    );
  }

  return NextResponse.json(payload, { status, headers });
}

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Accept, Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

// Failed lookups ("embed-only") are usually a temporary login wall or rate
// limit on the resolver's shared IP. They must never be cached, or one bad
// upstream answer is replayed to every user of the same link.
function embedOnlyResponse(payload: Record<string, unknown>) {
  return jsonResponse({ ...payload, retryable: true });
}

async function fetchHtml(target: string, parentSignal?: AbortSignal) {
  const timedSignal = createTimedSignal(parentSignal);

  try {
    const response = await fetch(target, {
      headers: REQUEST_HEADERS,
      redirect: "follow",
      cache: "no-store",
      signal: timedSignal.signal,
    });
    return response.ok ? await readTextWithLimit(response, 6_000_000) : "";
  } catch {
    return "";
  } finally {
    timedSignal.cleanup();
  }
}

function resolveGenericUrl(rawValue: string | undefined, sourceUrl: string) {
  if (!rawValue) return undefined;

  const cleaned = cleanValue(rawValue);
  if (/^(?:data|blob|javascript):/i.test(cleaned)) return undefined;

  try {
    const resolved = new URL(cleaned, sourceUrl);
    return isSafeGenericUrl(resolved.toString()) ? resolved.toString() : undefined;
  } catch {
    return undefined;
  }
}

function addGenericImageCandidate(
  rawValue: string | undefined,
  sourceUrl: string,
  candidates: Map<string, { url: string; score: number; order: number }>,
  score: number,
  order: number,
) {
  const url = resolveGenericUrl(rawValue, sourceUrl);
  if (!url) return;

  const key = url.split("#")[0];
  const current = candidates.get(key);
  if (!current || score > current.score) {
    candidates.set(key, { url, score, order: current?.order ?? order });
  }
}

function getLargestSrcsetCandidate(value: string, sourceUrl: string) {
  const candidates = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [rawUrl, descriptor] = entry.split(/\s+/);
      const descriptorMatch = descriptor?.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
      const amount = descriptorMatch ? Number(descriptorMatch[1]) : 1;
      const multiplier = descriptorMatch?.[2].toLowerCase() === "w" ? 1_000 : 1_000_000;
      return { rawUrl, score: amount * multiplier };
    })
    .sort((left, right) => right.score - left.score);

  const largest = candidates[0];
  return largest ? resolveGenericUrl(largest.rawUrl, sourceUrl) : undefined;
}

function extractGenericMedia(html: string, sourceUrl: string) {
  const candidates = new Map<string, { url: string; score: number; order: number }>();
  const tags = html.match(/<(?:meta|link|img|source)\b[^>]*>/gi) ?? [];
  let order = 0;

  for (const tag of tags) {
    const tagName = tag.match(/^<\s*([a-z]+)/i)?.[1]?.toLowerCase();
    const property = extractAttribute(tag, "property")?.toLowerCase();
    const name = extractAttribute(tag, "name")?.toLowerCase();
    const content = extractAttribute(tag, "content");
    const href = extractAttribute(tag, "href");

    if (
      tagName === "meta" &&
      (property === "og:image" ||
        property === "og:image:url" ||
        property === "og:image:secure_url" ||
        name === "twitter:image" ||
        name === "twitter:image:src")
    ) {
      addGenericImageCandidate(content, sourceUrl, candidates, 3_000_000, order++);
      continue;
    }

    if (tagName === "link" && extractAttribute(tag, "rel")?.toLowerCase() === "image_src") {
      addGenericImageCandidate(href, sourceUrl, candidates, 2_500_000, order++);
      continue;
    }

    if (tagName !== "img" && tagName !== "source") continue;

    const srcset =
      extractAttribute(tag, "srcset") ??
      extractAttribute(tag, "data-srcset") ??
      extractAttribute(tag, "data-lazy-srcset");
    const largestSrcset = srcset ? getLargestSrcsetCandidate(srcset, sourceUrl) : undefined;
    addGenericImageCandidate(largestSrcset, sourceUrl, candidates, 2_000_000, order++);

    const directSrc =
      extractAttribute(tag, "data-src") ??
      extractAttribute(tag, "data-lazy-src") ??
      extractAttribute(tag, "src");
    addGenericImageCandidate(directSrc, sourceUrl, candidates, 1_000_000, order++);
  }

  return [...candidates.values()]
    .sort((left, right) => left.order - right.order)
    .slice(0, MAX_GENERIC_MEDIA_ITEMS)
    .map(({ url }) => ({ type: "image" as const, url }));
}

async function fetchGenericHtml(target: string, parentSignal?: AbortSignal) {
  if (!isSafeGenericUrl(target)) return "";
  const timedSignal = createTimedSignal(parentSignal);
  let currentUrl = target;

  try {
    for (let hop = 0; hop <= 3; hop += 1) {
      const parsed = new URL(currentUrl);
      if (!isSafeGenericUrl(currentUrl) || !(await assertPublicResolvedHost(parsed.hostname))) {
        return "";
      }

      const response = await fetch(currentUrl, {
        headers: REQUEST_HEADERS,
        redirect: "manual",
        cache: "no-store",
        signal: timedSignal.signal,
      });

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (
        !response.ok ||
        (contentType && !contentType.includes("html") && !contentType.includes("text/plain"))
      ) {
        await response.body?.cancel();
        return "";
      }

      return await readTextWithLimit(response, MAX_GENERIC_HTML_BYTES);
    }

    return "";
  } catch {
    return "";
  } finally {
    timedSignal.cleanup();
  }
}

async function resolveGenericPage(sourceUrl: URL, parentSignal?: AbortSignal) {
  const canonicalUrl = sourceUrl.toString();
  const html = await fetchGenericHtml(canonicalUrl, parentSignal);
  const media = extractGenericMedia(html, canonicalUrl);
  const title = extractMeta(html, "og:title") ?? extractMeta(html, "twitter:title");
  const caption = extractMeta(html, "og:description") ?? extractMeta(html, "description");
  const discoveredCanonical = resolveGenericUrl(extractCanonical(html), canonicalUrl);
  const resolvedCanonical = discoveredCanonical ?? canonicalUrl;

  if (!media.length) {
    return embedOnlyResponse({
      ok: true,
      status: "embed-only",
      platform: "generic",
      kind: "page",
      canonicalUrl: resolvedCanonical,
      embedUrl: resolvedCanonical,
      title,
      caption,
      media: [],
      message: "No public image media was exposed by that page.",
    });
  }

  return jsonResponse(
    {
      ok: true,
      status: "ready",
      platform: "generic",
      kind: "page",
      canonicalUrl: resolvedCanonical,
      embedUrl: resolvedCanonical,
      title,
      caption,
      media,
    },
    { browserTtl: 60, cdnTtl: 300 },
  );
}

type TwitterPostIdentity = {
  id: string;
  username?: string;
};

function getTwitterPostIdentity(url: URL): TwitterPostIdentity | undefined {
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const statusIndex = segments.findIndex((segment) =>
    ["status", "statuses"].includes(segment.toLowerCase()),
  );
  const id = segments[statusIndex + 1];
  if (statusIndex < 0 || !/^\d{5,25}$/.test(id ?? "")) return undefined;

  const candidate = segments[statusIndex - 1];
  const username =
    candidate && !["i", "web"].includes(candidate.toLowerCase())
      ? candidate.replace(/^@/, "")
      : undefined;

  return { id, username };
}

function isTwitterMediaUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      ["pbs.twimg.com", "video.twimg.com"].includes(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function normalizeTwitterImageUrl(value: string) {
  const cleaned = cleanValue(value);
  try {
    const url = new URL(cleaned);
    if (url.hostname.toLowerCase() !== "pbs.twimg.com") return cleaned;

    const match = url.pathname.match(
      /^\/media\/([^/. :]+)(?:\.([a-z0-9]+))?(?::(?:small|medium|large|orig))?$/i,
    );
    if (!match) return cleaned;

    const extension = match[2]?.toLowerCase();
    url.pathname = `/media/${match[1]}`;
    url.search = "";
    if (extension && ["jpg", "jpeg", "png"].includes(extension)) {
      url.searchParams.set("format", extension === "jpeg" ? "jpg" : extension);
      url.searchParams.set("name", "orig");
    } else {
      url.searchParams.set("format", "jpg");
      url.searchParams.set("name", "large");
    }
    return url.toString();
  } catch {
    return cleaned;
  }
}

function readTwitterStreamRecord(html: string, key: string) {
  const marker = `"${key}":$R[`;
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return undefined;

  const objectStart = html.indexOf("={", markerIndex + marker.length);
  if (objectStart < 0) return undefined;

  const objectEnd = html.indexOf("},\"", objectStart + 2);
  if (objectEnd < 0) return undefined;
  return html.slice(objectStart + 2, objectEnd + 1);
}

function readTwitterStringField(record: string, field: string) {
  const match = record.match(new RegExp(`(?:^|,)${field}:"([^"\\r\\n]+)"`, "i"));
  return match?.[1] ? cleanValue(match[1]) : undefined;
}

function readTwitterNumberField(record: string, field: string) {
  const match = record.match(new RegExp(`(?:^|,)${field}:(\\d+)`, "i"));
  return match?.[1] ? Number(match[1]) : 0;
}

function twitterVideoDimensions(value: string) {
  const resolution = value.match(/\/vid\/(?:[^/]+\/)?(\d{2,5})x(\d{2,5})\//i);
  if (!resolution) return undefined;
  return { width: Number(resolution[1]), height: Number(resolution[2]) };
}

function twitterVideoQualityScore(value: string, bitrate: number) {
  const dimensions = twitterVideoDimensions(value);
  const area = dimensions ? dimensions.width * dimensions.height : 0;
  return area * 10_000_000 + bitrate;
}

function extractTwitterMedia(html: string, postId: string) {
  const media: MediaItem[] = [];
  const tweetToken = Buffer.from(`Tweet:${postId}`).toString("base64");
  const mediaPrefix = `client:${tweetToken}:media_entities2:`;

  for (let index = 0; index < MAX_CAROUSEL_ITEMS; index += 1) {
    const record = readTwitterStreamRecord(html, `${mediaPrefix}${index}`);
    if (!record) continue;

    const sourceType = readTwitterStringField(record, "type")?.toLowerCase();
    const rawThumbnail = readTwitterStringField(record, "media_url_https");
    const thumbnailUrl =
      rawThumbnail && isTwitterMediaUrl(rawThumbnail)
        ? normalizeTwitterImageUrl(rawThumbnail)
        : undefined;

    if (sourceType === "photo" && thumbnailUrl) {
      media.push({ type: "image", url: thumbnailUrl });
      continue;
    }

    if (sourceType !== "video" && sourceType !== "animated_gif") continue;

    let bestVideo: { url: string; score: number } | undefined;
    let bestPreview: { url: string; score: number } | undefined;
    for (let variantIndex = 0; variantIndex < 24; variantIndex += 1) {
      const variant = readTwitterStreamRecord(
        html,
        `${mediaPrefix}${index}:video_info:variants:${variantIndex}`,
      );
      if (!variant) continue;

      const contentType = readTwitterStringField(variant, "content_type");
      const rawUrl = readTwitterStringField(variant, "url");
      if (contentType !== "video/mp4" || !rawUrl || !isTwitterMediaUrl(rawUrl)) continue;

      const bitrate = readTwitterNumberField(variant, "bitrate");
      const score = twitterVideoQualityScore(rawUrl, bitrate);
      if (!bestVideo || score > bestVideo.score) bestVideo = { url: rawUrl, score };

      const dimensions = twitterVideoDimensions(rawUrl);
      if (
        dimensions &&
        Math.max(dimensions.width, dimensions.height) <= 960 &&
        (!bestPreview || score > bestPreview.score)
      ) {
        bestPreview = { url: rawUrl, score };
      }
    }

    if (bestVideo) {
      const previewUrl = bestPreview?.url ?? bestVideo.url;
      media.push({
        type: "video",
        url: bestVideo.url,
        ...(previewUrl !== bestVideo.url ? { previewUrl } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
      });
    }
  }

  if (!media.length) {
    const fallbackImage = extractMeta(html, "og:image");
    if (fallbackImage && /pbs\.twimg\.com\/media\//i.test(fallbackImage)) {
      const normalized = normalizeTwitterImageUrl(fallbackImage);
      if (isTwitterMediaUrl(normalized)) media.push({ type: "image", url: normalized });
    }
  }

  return media;
}

function getQuotedTwitterPostId(html: string, postId: string) {
  const tweetToken = Buffer.from(`Tweet:${postId}`).toString("base64");
  const record = readTwitterStreamRecord(html, tweetToken);
  return record?.match(
    /quoted_tweet_results:[\s\S]{0,160}?__ref:"TweetResults:(\d{5,25})"/i,
  )?.[1];
}

function getTwitterUsername(html: string, fallback?: string) {
  const canonical = extractMeta(html, "og:url") ?? extractCanonical(html);
  if (canonical) {
    try {
      const identity = getTwitterPostIdentity(new URL(canonical));
      if (identity?.username) return identity.username;
    } catch {
      // Fall through to the title or submitted path.
    }
  }

  const title = extractMeta(html, "og:title");
  return title?.match(/\(@([a-z0-9_]{1,50})\)\s+on\s+X/i)?.[1] ?? fallback;
}

function getTwitterCanonicalUrl(html: string, identity: TwitterPostIdentity) {
  const discovered = extractMeta(html, "og:url") ?? extractCanonical(html);
  if (discovered) {
    try {
      const candidate = new URL(discovered);
      const candidateIdentity = getTwitterPostIdentity(candidate);
      if (
        TWITTER_SOURCE_HOSTS.has(candidate.hostname.toLowerCase()) &&
        candidateIdentity?.id === identity.id
      ) {
        const username = candidateIdentity.username ?? identity.username;
        return username
          ? `https://x.com/${username}/status/${identity.id}`
          : `https://x.com/i/web/status/${identity.id}`;
      }
    } catch {
      // Use the normalized submitted URL below.
    }
  }

  return identity.username
    ? `https://x.com/${identity.username}/status/${identity.id}`
    : `https://x.com/i/web/status/${identity.id}`;
}

type SyndicationVariant = { content_type?: unknown; url?: unknown; bitrate?: unknown };

// The token the public embed widget sends with tweet-result requests.
function getSyndicationToken(id: string) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

function extractSyndicationMedia(payload: unknown): MediaItem[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  let details = Array.isArray(record.mediaDetails) ? record.mediaDetails : [];

  const quoted = record.quoted_tweet as Record<string, unknown> | undefined;
  if (!details.length && quoted && Array.isArray(quoted.mediaDetails)) {
    details = quoted.mediaDetails;
  }

  const media: MediaItem[] = [];
  for (const entry of details.slice(0, MAX_CAROUSEL_ITEMS)) {
    if (!entry || typeof entry !== "object") continue;
    const detail = entry as Record<string, unknown>;
    const type = String(detail.type ?? "").toLowerCase();
    const rawImage = typeof detail.media_url_https === "string" ? detail.media_url_https : "";
    const imageUrl =
      rawImage && isTwitterMediaUrl(rawImage)
        ? normalizeTwitterImageUrl(rawImage)
        : undefined;

    if (type === "photo") {
      if (imageUrl) media.push({ type: "image", url: imageUrl });
      continue;
    }
    if (type !== "video" && type !== "animated_gif") continue;

    const videoInfo = detail.video_info as { variants?: unknown } | undefined;
    const variants = Array.isArray(videoInfo?.variants)
      ? (videoInfo.variants as SyndicationVariant[])
      : [];
    let bestVideo: { url: string; score: number } | undefined;
    let bestPreview: { url: string; score: number } | undefined;
    for (const variant of variants) {
      const url = typeof variant.url === "string" ? variant.url : "";
      if (variant.content_type !== "video/mp4" || !url || !isTwitterMediaUrl(url)) continue;
      const score = twitterVideoQualityScore(url, Number(variant.bitrate) || 0);
      if (!bestVideo || score > bestVideo.score) bestVideo = { url, score };
      const dimensions = twitterVideoDimensions(url);
      if (
        dimensions &&
        Math.max(dimensions.width, dimensions.height) <= 960 &&
        (!bestPreview || score > bestPreview.score)
      ) {
        bestPreview = { url, score };
      }
    }

    if (bestVideo) {
      const previewUrl = bestPreview?.url ?? bestVideo.url;
      media.push({
        type: "video",
        url: bestVideo.url,
        ...(previewUrl !== bestVideo.url ? { previewUrl } : {}),
        ...(imageUrl ? { thumbnailUrl: imageUrl } : {}),
      });
    }
  }

  return media;
}

async function fetchTwitterSyndication(id: string, parentSignal?: AbortSignal) {
  const timedSignal = createTimedSignal(parentSignal);
  const endpoint = new URL("https://cdn.syndication.twimg.com/tweet-result");
  endpoint.searchParams.set("id", id);
  endpoint.searchParams.set("lang", "en");
  endpoint.searchParams.set("token", getSyndicationToken(id));

  try {
    const response = await fetch(endpoint, {
      headers: {
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": REQUEST_HEADERS["User-Agent"],
      },
      cache: "no-store",
      signal: timedSignal.signal,
    });
    if (!response.ok) return { media: [] as MediaItem[], username: undefined };
    const payload = (await response.json()) as Record<string, unknown>;
    const user = payload.user as { screen_name?: unknown } | undefined;
    return {
      media: extractSyndicationMedia(payload),
      username: typeof user?.screen_name === "string" ? user.screen_name : undefined,
    };
  } catch {
    return { media: [] as MediaItem[], username: undefined };
  } finally {
    timedSignal.cleanup();
  }
}

async function readRedirectTarget(target: string, parentSignal?: AbortSignal) {
  if (!isSafeGenericUrl(target)) return undefined;
  const parsed = new URL(target);
  if (!(await assertPublicResolvedHost(parsed.hostname))) return undefined;

  const timedSignal = createTimedSignal(parentSignal);

  try {
    const response = await fetch(target, {
      headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 (compatible; LinkResolver/1.0)" },
      redirect: "manual",
      cache: "no-store",
      signal: timedSignal.signal,
    });
    const location = response.headers.get("location");
    if (location) {
      await response.body?.cancel();
      const next = new URL(location, target);
      return isSafeGenericUrl(next.toString()) ? next : undefined;
    }

    const html = response.ok ? await readTextWithLimit(response, 50_000) : "";
    const refresh = html.match(
      /http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>]+)/i,
    )?.[1];
    if (!refresh) return undefined;
    const next = new URL(cleanValue(refresh), target);
    return isSafeGenericUrl(next.toString()) ? next : undefined;
  } catch {
    return undefined;
  } finally {
    timedSignal.cleanup();
  }
}

async function resolveTwitterPost(sourceUrl: URL, requestSignal?: AbortSignal) {
  const submittedIdentity = getTwitterPostIdentity(sourceUrl);
  if (!submittedIdentity) {
    return jsonResponse(
      { error: "Use a full X or Twitter post link." },
      { status: 422 },
    );
  }

  const pageUrl = submittedIdentity.username
    ? `https://x.com/${submittedIdentity.username}/status/${submittedIdentity.id}`
    : `https://x.com/i/web/status/${submittedIdentity.id}`;

  const [syndication, pageHtml] = await Promise.all([
    fetchTwitterSyndication(submittedIdentity.id, requestSignal),
    fetchHtml(pageUrl, requestSignal),
  ]);
  let html = pageHtml;

  const targetToken = Buffer.from(`Tweet:${submittedIdentity.id}`).toString("base64");
  if (
    !syndication.media.length &&
    !html.includes(`client:${targetToken}:`) &&
    submittedIdentity.username
  ) {
    const fallbackHtml = await fetchHtml(
      `https://x.com/i/web/status/${submittedIdentity.id}`,
      requestSignal,
    );
    if (fallbackHtml.length > html.length) html = fallbackHtml;
  }

  let media = syndication.media;
  if (!media.length) {
    media = extractTwitterMedia(html, submittedIdentity.id);
    const quotedPostId = getQuotedTwitterPostId(html, submittedIdentity.id);
    if (!media.length && quotedPostId) {
      media = extractTwitterMedia(html, quotedPostId);
    }
  }
  const sourceUsername =
    getTwitterUsername(html, submittedIdentity.username ?? syndication.username) ?? "x";
  const canonicalUrl = getTwitterCanonicalUrl(html, {
    ...submittedIdentity,
    username: sourceUsername,
  });
  const embedUrl = `https://platform.twitter.com/embed/Tweet.html?id=${submittedIdentity.id}&theme=light&dnt=true`;

  if (!media.length) {
    return embedOnlyResponse({
      ok: true,
      status: "embed-only",
      platform: "twitter",
      kind: "post",
      canonicalUrl,
      embedUrl,
      sourceUsername,
      sourceId: submittedIdentity.id,
      media: [],
      message: "X did not expose downloadable media for this public post.",
    });
  }

  return jsonResponse(
    {
      ok: true,
      status: "ready",
      platform: "twitter",
      kind: "post",
      canonicalUrl,
      embedUrl,
      sourceUsername,
      sourceId: submittedIdentity.id,
      media,
    },
    { browserTtl: 60, cdnTtl: 300 },
  );
}

async function resolveSource(
  sourceUrl: URL,
  requestSignal: AbortSignal,
  depth = 0,
): Promise<Response> {
  const sourceHost = sourceUrl.hostname.toLowerCase();

  if (SHORT_LINK_HOSTS.has(sourceHost) && depth < 2) {
    const expanded = await readRedirectTarget(sourceUrl.toString(), requestSignal);
    if (expanded && (expanded.protocol === "https:" || expanded.protocol === "http:")) {
      return resolveSource(expanded, requestSignal, depth + 1);
    }
  }

  if (TWITTER_SOURCE_HOSTS.has(sourceHost)) {
    sourceUrl.search = "";
    sourceUrl.hash = "";
    return resolveTwitterPost(sourceUrl, requestSignal);
  }

  if (INSTAGRAM_SOURCE_HOSTS.has(sourceHost)) {
    const expanded = await expandInstagramShareUrlForApi(sourceUrl, requestSignal);
    const expandedKind = getPostKind(expanded.pathname);
    if (expandedKind === "link" && !/^\/share\//i.test(expanded.pathname)) {
      return jsonResponse(
        {
          ok: false,
          errorCode: "INVALID_INSTAGRAM_URL",
          error: "Use a direct Instagram post, reel, video, story, or share link.",
        },
        { status: 422 },
      );
    }

    const outcome = await resolveInstagramPostForApi(expanded, requestSignal);
    if (outcome.payload.status !== "ready") {
      return embedOnlyResponse(outcome.payload);
    }
    return jsonResponse(outcome.payload, outcome.cacheTtl);
  }

  if (!isSafeGenericUrl(sourceUrl.toString())) {
    return jsonResponse(
      {
        ok: false,
        errorCode: "INVALID_URL",
        error: "Use a public http or https link.",
      },
      { status: 422 },
    );
  }
  return resolveGenericPage(sourceUrl, requestSignal);
}

export async function GET(request: Request) {
  const rateLimit = checkEndpointRateLimit("public", request);
  if (!rateLimit.allowed) {
    return jsonResponse(
      {
        ok: false,
        errorCode: "RATE_LIMIT_EXCEEDED",
        error: "Too many requests. Please wait a moment and try again.",
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rateLimit.retryAfterSeconds),
          "X-RateLimit-Limit": String(rateLimit.limit),
          "X-RateLimit-Remaining": "0",
        },
      },
    );
  }

  const requestUrl = new URL(request.url);
  const input = requestUrl.searchParams.get("url")?.trim();
  if (!input) {
    return jsonResponse(
      { ok: false, errorCode: "MISSING_URL", error: "Paste a media link first." },
      { status: 400 },
    );
  }

  if (input.length > MAX_URL_INPUT_LENGTH) {
    return jsonResponse(
      { ok: false, errorCode: "URL_TOO_LONG", error: "The provided link is too long." },
      { status: 422 },
    );
  }

  let sourceUrl: URL;
  try {
    sourceUrl = new URL(input);
  } catch {
    return jsonResponse(
      {
        ok: false,
        errorCode: "INVALID_URL",
        error: "That does not look like a valid Instagram or X link.",
      },
      { status: 422 },
    );
  }

  const deadline = createRequestDeadline(request.signal);
  try {
    return await resolveSource(sourceUrl, deadline.signal);
  } catch {
    return jsonResponse(
      {
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: "The link reader hit an unexpected error. Try again.",
      },
      { status: 500 },
    );
  } finally {
    deadline.cleanup();
  }
}
