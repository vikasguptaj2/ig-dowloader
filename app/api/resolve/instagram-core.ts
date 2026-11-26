// Shared Instagram media & metadata resolution engine.
// Designed with dependency injection so both Next.js routes and standalone Node tests can execute it.

import type {
  InstagramMetadata,
  InstagramMetadataInput,
} from "./instagram-metadata";

export type MediaItem = {
  type: "image" | "video";
  url: string;
  previewUrl?: string;
  thumbnailUrl?: string;
  fileSizeBytes?: number;
  expiresAt?: string;
};

export type InstagramErrorCode =
  | "INVALID_INSTAGRAM_URL"
  | "UPSTREAM_RATE_LIMITED"
  | "UPSTREAM_TIMEOUT"
  | "PRIVATE_OR_UNAVAILABLE"
  | "LOGIN_REQUIRED"
  | "NETWORK_FAILURE"
  | "UNEXPECTED_FORMAT"
  | "EXPIRED_MEDIA_URL"
  | "MEDIA_UNAVAILABLE";

export type InstagramResolvePayload = {
  ok: boolean;
  status: "ready" | "embed-only";
  platform: "instagram";
  kind: string;
  canonicalUrl: string;
  embedUrl: string;
  sourceUsername: string;
  sourceId: string;
  media: MediaItem[];
  message?: string;
  errorCode?: InstagramErrorCode;
  retryable?: boolean;
} & InstagramMetadata;

export type InstagramResolveOutcome = {
  httpStatus: number;
  cacheTtl: { browserTtl: number; cdnTtl: number };
  payload: InstagramResolvePayload;
};

export type InstagramCoreDeps = {
  extractMetadata: (input: InstagramMetadataInput) => InstagramMetadata;
  extractOwnerUsername: (
    pageHtml: string,
    embedHtml: string,
    shortcode?: string,
  ) => string | undefined;
  isPostMediaUrl: (value: string) => boolean;
  isInstagramHost: (hostname: string) => boolean;
  isSafePublicUrl: (value: string) => boolean;
  extractCdnUrlExpiry: (value: string) => string | undefined;
  isCdnUrlExpired: (value: string, nowMs?: number) => boolean;
  readTextWithLimit: (response: Response, maxBytes: number) => Promise<string>;
  fetchImpl?: typeof fetch;
};

export const REQUEST_HEADERS = {
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.91 Safari/537.36",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Upgrade-Insecure-Requests": "1",
  "X-IG-App-ID": "936619743392459",
  "X-IG-D": "www",
};

const API_REQUEST_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent": REQUEST_HEADERS["User-Agent"],
  "X-IG-App-ID": "936619743392459",
  "X-ASBD-ID": "129477",
  "X-IG-WWW-Claim": "0",
  "X-Requested-With": "XMLHttpRequest",
};

export const UPSTREAM_TIMEOUT_MS = 6500;
const HEAD_PROBE_TIMEOUT_MS = 2000;
const MAX_CAROUSEL_ITEMS = 20;
const MAX_HTML_BYTES = 8_000_000;

type FetchErrorKind =
  | "timeout"
  | "network"
  | "rate_limited"
  | "not_found"
  | "login_required"
  | "unexpected_format";

type FetchHtmlResult = {
  html: string;
  status: number;
  finalUrl: string;
  errorKind?: FetchErrorKind;
};

export function createTimedSignal(parentSignal?: AbortSignal, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  if (parentSignal?.aborted) {
    controller.abort();
  } else {
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      parentSignal?.removeEventListener("abort", abortFromParent);
    },
  };
}

export function decodeEscapedUnicode(value: string) {
  return value.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
}

export function cleanValue(value: string) {
  return decodeEscapedUnicode(value)
    .replace(/\\(["'])/g, "$1")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

export function extractAttribute(tag: string, attribute: string) {
  const match = tag.match(
    new RegExp(`${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"),
  );
  const raw = match?.[1] ?? match?.[2];
  return raw ? cleanValue(raw) : undefined;
}

export function extractMeta(html: string, key: string) {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];

  for (const tag of tags) {
    const name = extractAttribute(tag, "property") ?? extractAttribute(tag, "name");
    if (name?.toLowerCase() === key.toLowerCase()) {
      return extractAttribute(tag, "content");
    }
  }

  return undefined;
}

export function extractCanonical(html: string) {
  const tags = html.match(/<link\b[^>]*>/gi) ?? [];

  for (const tag of tags) {
    if (extractAttribute(tag, "rel")?.toLowerCase() === "canonical") {
      return extractAttribute(tag, "href");
    }
  }

  return undefined;
}

function extractUsername(html: string, description?: string) {
  const descriptionMatch = description?.match(/-\s*([a-z0-9._-]{1,50})\s+on\s+/i);
  if (descriptionMatch?.[1]) return descriptionMatch[1];

  const ownerMatch = html.match(
    /["\\']owner["\\']\s*:\s*\{[\s\S]{0,600}?["\\']username["\\']\s*:\s*["\\']([^"\\']+)["\\']/i,
  );
  if (ownerMatch?.[1]) return ownerMatch[1];

  const usernameMatch = html.match(
    /["\\']username["\\']\s*:\s*["\\']([a-z0-9._-]{1,50})["\\']/i,
  );
  return usernameMatch?.[1];
}

function extractInstagramUserId(html: string, username?: string) {
  const normalizedHtml = cleanValue(html);
  const userMatches = normalizedHtml.matchAll(
    /"xig_user_by_username"\s*:\s*\{\s*"pk"\s*:\s*"?(\d+)"?\s*,\s*"username"\s*:\s*"([^"]+)"/gi,
  );

  for (const match of userMatches) {
    if (!username || match[2].toLowerCase() === username.toLowerCase()) {
      return match[1];
    }
  }

  return (
    normalizedHtml.match(/"profile_id"\s*:\s*"(\d+)"/i)?.[1] ??
    normalizedHtml.match(/profilePage_(\d+)/i)?.[1]
  );
}

function mediaKey(value: string) {
  try {
    return new URL(value).pathname;
  } catch {
    return value;
  }
}

function inferMediaType(url: string, fallback: MediaItem["type"] = "image") {
  return /\.(mp4|mov|m4v)(?:$|[?#])/i.test(url) || /video/i.test(url)
    ? "video"
    : fallback;
}

function decodeVideoMetadata(value: string) {
  try {
    const url = new URL(value);
    let encoded = url.searchParams.get("efg");
    if (!encoded) return "";

    for (let index = 0; index < 2; index += 1) {
      try {
        encoded = decodeURIComponent(encoded);
      } catch {
        break;
      }
    }

    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return atob(padded);
  } catch {
    return "";
  }
}

function isAudioBearingProgressiveVideoUrl(value: string) {
  const metadata = decodeVideoMetadata(value);
  return /xpv_progressive|dash_baseline/i.test(metadata);
}

function progressiveVideoItemKey(value: string) {
  const metadata = decodeVideoMetadata(value);
  const assetMatch = metadata.match(/"xpv_asset_id"\s*:\s*(\d+)/i);
  return assetMatch?.[1] ? `asset:${assetMatch[1]}` : mediaKey(value);
}

function progressiveVideoQualityScore(value: string) {
  const metadata = decodeVideoMetadata(value);
  const bitrateMatch = metadata.match(/"bitrate"\s*:\s*(\d+)/i);
  const resolutionMatch = metadata.match(/(?:^|[._-])(\d{3,4})(?:[._-]|$)/);
  const bitrate = bitrateMatch ? Number(bitrateMatch[1]) : 0;
  const resolution = resolutionMatch ? Number(resolutionMatch[1]) : 0;
  return resolution * 1_000_000 + bitrate;
}

function extractAudioBearingProgressiveVideoUrls(
  html: string,
  isPostMediaUrl: (value: string) => boolean,
) {
  const normalizedHtml = cleanValue(html);
  const candidates = new Map<string, { url: string; score: number; order: number }>();

  const urlMatches = normalizedHtml.matchAll(
    /https?:\/\/[^"'\\\s<>]+?\.(?:mp4|mov|m4v)(?:\?[^"'\\\s<>]*)?/gi,
  );

  let order = 0;
  for (const match of urlMatches) {
    const url = cleanValue(match[0]);
    const itemKey = progressiveVideoItemKey(url);
    if (!isPostMediaUrl(url) || !isAudioBearingProgressiveVideoUrl(url)) {
      continue;
    }

    const score = progressiveVideoQualityScore(url);
    const existing = candidates.get(itemKey);
    if (!existing || score > existing.score) {
      candidates.set(itemKey, { url, score, order });
    }
    order += 1;
  }

  return [...candidates.values()]
    .sort((left, right) => left.order - right.order)
    .slice(0, MAX_CAROUSEL_ITEMS)
    .map((candidate) => candidate.url);
}

function mediaQualityScore(value: string) {
  try {
    const url = new URL(value);
    const source = `${url.pathname}${url.search}`;
    const sizedCandidates = [
      ...source.matchAll(/(?:^|[_=&])s(\d{2,5})x(\d{2,5})(?:_|&|$)/gi),
    ];
    const oneDimensionalCandidates = [
      ...source.matchAll(/(?:^|[_=&])(?:w|h)(\d{2,5})(?:_|&|$)/gi),
    ];

    if (!sizedCandidates.length && !oneDimensionalCandidates.length) {
      return 1_000_000_000;
    }

    return Math.max(
      ...sizedCandidates.map((match) => {
        const width = Number(match[1]);
        const height = Number(match[2]);
        return Math.max(width, height) * 1_000 + width * height;
      }),
      ...oneDimensionalCandidates.map((match) => Number(match[1]) * 1_000),
    );
  } catch {
    return 0;
  }
}

function addMediaCandidate(
  rawValue: string,
  media: MediaItem[],
  seen: Map<string, number>,
  fallbackType: MediaItem["type"],
  isPostMediaUrl: (value: string) => boolean,
  thumbnailUrl?: string,
) {
  const url = cleanValue(rawValue);
  if (!isPostMediaUrl(url)) return;

  const key = mediaKey(url);
  const score = mediaQualityScore(url);
  const existingScore = seen.get(key);
  const existingIndex = media.findIndex((item) => mediaKey(item.url) === key);
  const cleanThumbnail =
    thumbnailUrl && isPostMediaUrl(thumbnailUrl) ? cleanValue(thumbnailUrl) : undefined;

  if (existingIndex >= 0) {
    if (existingScore !== undefined && score <= existingScore) return;
    const previousThumbnail = media[existingIndex].thumbnailUrl;
    const type = inferMediaType(url, fallbackType);
    media[existingIndex] = {
      type,
      url,
      ...(type === "video" && (cleanThumbnail || previousThumbnail)
        ? { thumbnailUrl: cleanThumbnail ?? previousThumbnail }
        : {}),
    };
    seen.set(key, score);
    return;
  }

  const type = inferMediaType(url, fallbackType);
  seen.set(key, score);
  media.push({
    type,
    url,
    ...(type === "video" && cleanThumbnail ? { thumbnailUrl: cleanThumbnail } : {}),
  });
}

function extractHighestQualityVideoUrls(
  html: string,
  isPostMediaUrl: (value: string) => boolean,
) {
  const normalizedHtml = cleanValue(html);
  const matches = normalizedHtml.matchAll(
    /FBQualityLabel\s*=\s*["']?(\d+)p["']?[\s\S]{0,1800}?<BaseURL>\s*(https:\/\/[^<>"'\s]+?\.mp4[^<>"'\s]*)\s*<\/BaseURL>/gi,
  );
  const selectedUrls: string[] = [];
  let currentUrl: string | undefined;
  let currentQuality = 0;
  let previousQuality = 0;

  for (const match of matches) {
    const quality = Number(match[1]);
    const url = cleanValue(match[2]);
    if (!isPostMediaUrl(url)) continue;

    if (currentUrl && quality <= previousQuality) {
      selectedUrls.push(currentUrl);
      currentUrl = undefined;
      currentQuality = 0;
    }

    if (!currentUrl || quality >= currentQuality) {
      currentUrl = url;
      currentQuality = quality;
    }
    previousQuality = quality;
  }

  if (currentUrl) selectedUrls.push(currentUrl);
  return selectedUrls.slice(0, MAX_CAROUSEL_ITEMS);
}

function isVideoCoverUrl(value: string) {
  try {
    const url = new URL(value);
    const query = decodeURIComponent(url.search);
    if (/video[_-]?default[_-]?cover[_-]?frame|video[_-]?cover[_-]?frame/i.test(query)) {
      return true;
    }

    const encodedMetadata = url.searchParams.get("efg");
    if (encodedMetadata && typeof atob === "function") {
      const padded = encodedMetadata.replace(/-/g, "+").replace(/_/g, "/");
      const decodedMetadata = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
      return /video[_-]?default[_-]?cover[_-]?frame|video[_-]?cover[_-]?frame/i.test(
        decodedMetadata,
      );
    }
  } catch {
    return /video[_-]?default[_-]?cover[_-]?frame|video[_-]?cover[_-]?frame/i.test(value);
  }

  return false;
}

function collectMedia(
  value: unknown,
  media: MediaItem[],
  seen: Map<string, number>,
  isPostMediaUrl: (value: string) => boolean,
  fallbackType: MediaItem["type"] = "image",
  skipBranches = false,
  thumbnailUrl?: string,
) {
  if (typeof value === "string") {
    addMediaCandidate(value, media, seen, fallbackType, isPostMediaUrl, thumbnailUrl);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectMedia(
        item,
        media,
        seen,
        isPostMediaUrl,
        fallbackType,
        skipBranches,
        thumbnailUrl,
      );
    }
    return;
  }

  if (!value || typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  const isVideoRecord =
    record.media_type === 2 ||
    Object.keys(record).some((key) =>
      /video_versions|video_url|playable_url|video_dash_manifest|video_duration/i.test(key),
    ) ||
    /video/i.test(String(record.__typename ?? record.__isXIGPolarisMedia ?? ""));
  const recordThumbnail = isVideoRecord
    ? (Object.entries(record).find(
        ([key, child]) =>
          typeof child === "string" &&
          /display_uri|display_url|thumbnail/i.test(key) &&
          isPostMediaUrl(child),
      )?.[1] as string | undefined)
    : thumbnailUrl;

  for (const [key, child] of Object.entries(value)) {
    if (
      skipBranches &&
      [
        "comments",
        "comments_connection",
        "coauthor_producers",
        "polaris_ordered_timeline_connection",
        "related_topic_pills",
        "user",
      ].includes(key)
    ) {
      continue;
    }

    const childType = /video|playable/i.test(key) ? "video" : fallbackType;
    if (typeof child === "string") {
      if (isVideoRecord && /display_uri|display_url|thumbnail/i.test(key)) continue;
      if (/url|uri|src|candidate/i.test(key)) {
        addMediaCandidate(
          child,
          media,
          seen,
          childType,
          isPostMediaUrl,
          recordThumbnail,
        );
      }
      continue;
    }

    collectMedia(
      child,
      media,
      seen,
      isPostMediaUrl,
      childType,
      skipBranches,
      recordThumbnail,
    );
    if (media.length >= MAX_CAROUSEL_ITEMS) return;
  }
}

function extractTargetObjects(
  value: unknown,
  shortcode: string,
  matches: Record<string, unknown>[],
) {
  if (Array.isArray(value)) {
    for (const item of value) extractTargetObjects(item, shortcode, matches);
    return;
  }

  if (!value || typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  if (record.code === shortcode || record.shortcode === shortcode) {
    matches.push(record);
  }

  for (const child of Object.values(record)) {
    extractTargetObjects(child, shortcode, matches);
    if (matches.length >= 8) return;
  }
}

function removeVideoThumbnails(media: MediaItem[]) {
  const thumbnailKeys = new Set(
    media
      .filter((item) => item.type === "video" && item.thumbnailUrl)
      .map((item) => mediaKey(item.thumbnailUrl as string)),
  );

  return media.filter(
    (item) =>
      item.type === "video" ||
      (!thumbnailKeys.has(mediaKey(item.url)) && !isVideoCoverUrl(item.url)),
  );
}

type StoryVariant = {
  url: string;
  width: number;
  height: number;
  bitrate: number;
};

function readStoryVariants(value: unknown): StoryVariant[] {
  if (typeof value === "string") {
    return [{ url: cleanValue(value), width: 0, height: 0, bitrate: 0 }];
  }

  if (!Array.isArray(value)) return [];

  return value.flatMap((candidate) => {
    if (typeof candidate === "string") {
      return [{ url: cleanValue(candidate), width: 0, height: 0, bitrate: 0 }];
    }

    if (!candidate || typeof candidate !== "object") return [];
    const record = candidate as Record<string, unknown>;
    if (typeof record.url !== "string") return [];

    const width = Number(record.width);
    const height = Number(record.height);
    const bitrate = Number(record.bitrate);
    return [
      {
        url: cleanValue(record.url),
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0,
        bitrate: Number.isFinite(bitrate) ? bitrate : 0,
      },
    ];
  });
}

function storyVariantScore(variant: StoryVariant) {
  return (
    Math.max(variant.width, variant.height) * 1_000_000 +
    variant.width * variant.height +
    variant.bitrate +
    mediaQualityScore(variant.url)
  );
}

function chooseStoryVariant(
  value: unknown,
  isPostMediaUrl: (value: string) => boolean,
  preferAudio = false,
) {
  const variants = readStoryVariants(value).filter((variant) =>
    isPostMediaUrl(variant.url),
  );
  if (!variants.length) return undefined;

  const audioVariants = preferAudio
    ? variants.filter((variant) => isAudioBearingProgressiveVideoUrl(variant.url))
    : [];
  const pool = audioVariants.length ? audioVariants : variants;
  return [...pool].sort(
    (left, right) => storyVariantScore(right) - storyVariantScore(left),
  )[0];
}

function extractStoryItemRecords(payload: unknown) {
  const items: Record<string, unknown>[] = [];

  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }

    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.items)) {
      for (const item of record.items) {
        if (item && typeof item === "object") items.push(item as Record<string, unknown>);
      }
    }

    for (const child of Object.values(record)) visit(child);
  };

  visit(payload);
  return items;
}

function extractStoryMedia(
  payload: unknown,
  isPostMediaUrl: (value: string) => boolean,
) {
  const media: MediaItem[] = [];
  const seen = new Map<string, number>();
  const itemKeys = new Set<string>();

  for (const item of extractStoryItemRecords(payload)) {
    const carouselMedia = Array.isArray(item.carousel_media)
      ? item.carousel_media.filter(
          (child): child is Record<string, unknown> =>
            Boolean(child) && typeof child === "object",
        )
      : [];
    const records = carouselMedia.length ? carouselMedia : [item];

    for (const record of records) {
      const itemKey = String(record.id ?? record.pk ?? record.code ?? "");
      if (itemKey && itemKeys.has(itemKey)) continue;
      if (itemKey) itemKeys.add(itemKey);

      const imageVersions =
        record.image_versions2 && typeof record.image_versions2 === "object"
          ? (record.image_versions2 as Record<string, unknown>).candidates
          : undefined;
      const imageVariant = chooseStoryVariant(imageVersions, isPostMediaUrl);
      const videoVariant = chooseStoryVariant(
        record.video_versions ?? record.video_url,
        isPostMediaUrl,
        true,
      );
      const isVideo =
        Number(record.media_type) === 2 ||
        Boolean(videoVariant) ||
        typeof record.video_url === "string";

      if (isVideo && videoVariant) {
        addMediaCandidate(
          videoVariant.url,
          media,
          seen,
          "video",
          isPostMediaUrl,
          imageVariant?.url,
        );
      } else if (!isVideo && imageVariant) {
        addMediaCandidate(
          imageVariant.url,
          media,
          seen,
          "image",
          isPostMediaUrl,
        );
      }

      if (media.length >= MAX_CAROUSEL_ITEMS) return media;
    }
  }

  return removeVideoThumbnails(media).slice(0, MAX_CAROUSEL_ITEMS);
}

function extractMedia(
  html: string,
  isPostMediaUrl: (value: string) => boolean,
  shortcode?: string,
) {
  const media: MediaItem[] = [];
  const seen = new Map<string, number>();

  const add = (rawUrl: string | undefined, fallbackType: MediaItem["type"]) => {
    if (!rawUrl) return;
    addMediaCandidate(rawUrl, media, seen, fallbackType, isPostMediaUrl);
  };

  add(extractMeta(html, "og:video:secure_url"), "video");
  add(extractMeta(html, "og:video"), "video");
  add(extractMeta(html, "og:image"), "image");

  if (shortcode) {
    const targetObjects: Record<string, unknown>[] = [];
    const scriptMatches = html.matchAll(
      /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi,
    );

    for (const match of scriptMatches) {
      if (!match[1].includes(shortcode) && !match[1].includes("\\u")) continue;
      try {
        const payload = JSON.parse(match[1]);
        extractTargetObjects(payload, shortcode, targetObjects);
      } catch {
        // Some Instagram bootstrap scripts are not standalone JSON documents.
      }
    }

    for (const target of targetObjects) {
      collectMedia(target, media, seen, isPostMediaUrl, "image", true);
      if (media.length >= MAX_CAROUSEL_ITEMS) break;
    }
  }

  const progressiveVideoUrls = extractAudioBearingProgressiveVideoUrls(
    html,
    isPostMediaUrl,
  );
  const highestQualityVideoUrls = extractHighestQualityVideoUrls(
    html,
    isPostMediaUrl,
  );
  const preferredVideoUrls = progressiveVideoUrls.length
    ? progressiveVideoUrls
    : highestQualityVideoUrls;

  if (preferredVideoUrls.length) {
    const selectedVideoKeys = new Set(preferredVideoUrls.map((url) => mediaKey(url)));
    for (let index = media.length - 1; index >= 0; index -= 1) {
      if (
        media[index].type === "video" &&
        !selectedVideoKeys.has(mediaKey(media[index].url))
      ) {
        media.splice(index, 1);
      }
    }
  }
  for (const url of preferredVideoUrls) add(url, "video");

  const restrictFallback = media.length > 0;
  const knownMediaKeys = new Set(media.map((item) => mediaKey(item.url)));
  const addFallback = (rawUrl: string | undefined, fallbackType: MediaItem["type"]) => {
    if (!rawUrl) return;
    const cleanedUrl = cleanValue(rawUrl);
    if (
      restrictFallback &&
      fallbackType !== "video" &&
      !knownMediaKeys.has(mediaKey(cleanedUrl))
    ) {
      return;
    }
    add(cleanedUrl, fallbackType);
  };

  {
    const directMatches = html.matchAll(
      /https?:\\?\/\\?\/[^"'\\\s<>]+?\.(?:jpe?g|png|webp|mp4)(?:\?[^"'\\\s<>]*)?/gi,
    );
    for (const match of directMatches) {
      const url = cleanValue(match[0]);
      if (highestQualityVideoUrls.length && inferMediaType(url) === "video") continue;
      if (isPostMediaUrl(url)) addFallback(url, inferMediaType(url));
    }

    if (!highestQualityVideoUrls.length) {
      const videoMatches = html.matchAll(
        /["'](?:video_url|playable_url|video_versions)["']\s*:\s*["']([^"']+)["']/gi,
      );
      for (const match of videoMatches) addFallback(match[1], "video");
    }

    const displayMatches = html.matchAll(
      /["'](?:display_url|display_uri)["']\s*:\s*["']([^"']+)["']/gi,
    );
    for (const match of displayMatches) addFallback(match[1], "image");
  }

  return removeVideoThumbnails(media).slice(0, MAX_CAROUSEL_ITEMS);
}

export function getPostKind(pathname: string) {
  const segments = pathname.replace(/^\/+|\/+$/g, "").split("/");
  const marker = segments.find((segment) =>
    ["p", "reel", "reels", "tv", "stories"].includes(segment),
  );
  if (marker === "reel" || marker === "reels") return "reel";
  if (marker === "tv") return "video";
  if (marker === "stories") return "story";
  if (marker === "p") return "post";
  return "link";
}

export function getPostPath(url: URL) {
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const markerIndex = segments.findIndex((segment) =>
    ["p", "reel", "reels", "tv", "stories"].includes(segment),
  );

  if (markerIndex >= 0 && segments[markerIndex + 1]) {
    const marker = segments[markerIndex] === "reels" ? "reel" : segments[markerIndex];
    const length = marker === "stories" ? 3 : 2;
    const sliced = [marker, ...segments.slice(markerIndex + 1, markerIndex + length)];
    return `/${sliced.join("/")}`;
  }

  return `/${segments.join("/")}`;
}

export function extractInstagramShortcode(pathname: string): string | undefined {
  const segments = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const markerIndex = segments.findIndex((segment) =>
    ["p", "reel", "reels", "tv"].includes(segment),
  );
  if (markerIndex >= 0 && segments[markerIndex + 1]) {
    return segments[markerIndex + 1];
  }
  return undefined;
}

function getStoryUsername(url: URL) {
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const markerIndex = segments.findIndex((segment) => segment === "stories");
  const username = segments[markerIndex + 1];
  return markerIndex >= 0 && username && username !== "highlights"
    ? username
    : undefined;
}

function getSourceIdentity(value: string, fallbackUsername?: string, fallbackId?: string) {
  try {
    const segments = new URL(value).pathname
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean);
    const markerIndex = segments.findIndex((segment) =>
      ["p", "reel", "reels", "tv", "stories"].includes(segment),
    );
    const marker = segments[markerIndex];
    const pathUsername =
      marker === "stories"
        ? segments[markerIndex + 1] === "highlights"
          ? undefined
          : segments[markerIndex + 1]
        : markerIndex > 0
          ? segments[markerIndex - 1]
          : undefined;
    const username = pathUsername ?? fallbackUsername ?? "instagram";
    const storyId =
      marker === "stories" && segments[markerIndex + 1] === "highlights"
        ? segments[markerIndex + 2]
        : segments[markerIndex + 1];
    const postId = fallbackId ?? storyId ?? segments[segments.length - 1] ?? "media";

    return {
      sourceUsername: username || "instagram",
      sourceId: postId || "media",
    };
  } catch {
    return {
      sourceUsername: fallbackUsername ?? "instagram",
      sourceId: fallbackId ?? "media",
    };
  }
}

function getEmbedUrl(url: URL) {
  const path = getPostPath(url).replace(/\/$/, "");
  return `https://www.instagram.com${path}/embed/captioned/`;
}

function getPageFetchUrl(url: URL) {
  const pageUrl = new URL(`https://www.instagram.com${getPostPath(url)}`);
  pageUrl.searchParams.set("hl", url.searchParams.get("hl") ?? "en");
  pageUrl.searchParams.set("img_index", url.searchParams.get("img_index") ?? "1");
  return pageUrl.toString();
}

function getStoryProfileFetchUrl(url: URL) {
  const username = getStoryUsername(url);
  if (!username) return undefined;

  const profileUrl = new URL(`https://www.instagram.com/${username}/`);
  profileUrl.searchParams.set("hl", url.searchParams.get("hl") ?? "en");
  return profileUrl.toString();
}

function getMediaEndpointUrl(url: URL, index: number) {
  const path = getPostPath(url).replace(/\/$/, "");
  return `https://www.instagram.com${path}/media/?size=l&img_index=${index}`;
}

async function fetchHtmlDetailed(
  target: string,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
): Promise<FetchHtmlResult> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timedSignal = createTimedSignal(parentSignal);
  let currentUrl = target;

  try {
    for (let hop = 0; hop <= 3; hop += 1) {
      const response = await fetchFn(currentUrl, {
        headers: REQUEST_HEADERS,
        redirect: "manual",
        cache: "no-store",
        signal: timedSignal.signal,
      });

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        const nextUrl = new URL(location, currentUrl);
        if (
          !deps.isSafePublicUrl(nextUrl.toString()) ||
          !deps.isInstagramHost(nextUrl.hostname.toLowerCase())
        ) {
          return {
            html: "",
            status: response.status,
            finalUrl: currentUrl,
            errorKind: "unexpected_format",
          };
        }
        if (/\/accounts\/login/i.test(nextUrl.pathname)) {
          return {
            html: "",
            status: response.status,
            finalUrl: nextUrl.toString(),
            errorKind: "login_required",
          };
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (response.status === 429) {
        await response.body?.cancel();
        return {
          html: "",
          status: 429,
          finalUrl: currentUrl,
          errorKind: "rate_limited",
        };
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return {
          html: "",
          status: 404,
          finalUrl: currentUrl,
          errorKind: "not_found",
        };
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return {
          html: "",
          status: response.status,
          finalUrl: currentUrl,
          errorKind: "login_required",
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return {
          html: "",
          status: response.status,
          finalUrl: currentUrl,
          errorKind: "unexpected_format",
        };
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (
        contentType &&
        !contentType.includes("html") &&
        !contentType.includes("text/plain") &&
        !contentType.includes("xhtml")
      ) {
        await response.body?.cancel();
        return {
          html: "",
          status: response.status,
          finalUrl: currentUrl,
          errorKind: "unexpected_format",
        };
      }

      const html = await deps.readTextWithLimit(response, MAX_HTML_BYTES);
      return { html, status: response.status, finalUrl: currentUrl };
    }

    return {
      html: "",
      status: 310,
      finalUrl: currentUrl,
      errorKind: "login_required",
    };
  } catch (error) {
    const isAbort =
      timedSignal.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return {
      html: "",
      status: 0,
      finalUrl: currentUrl,
      errorKind: isAbort ? "timeout" : "network",
    };
  } finally {
    timedSignal.cleanup();
  }
}

async function fetchJson(
  target: string,
  referer: string,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timedSignal = createTimedSignal(parentSignal);

  try {
    const response = await fetchFn(target, {
      headers: { ...API_REQUEST_HEADERS, Referer: referer },
      redirect: "follow",
      cache: "no-store",
      signal: timedSignal.signal,
    });
    if (!response.ok) return undefined;
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  } finally {
    timedSignal.cleanup();
  }
}

async function fetchStoryMedia(
  url: URL,
  pageHtml: string,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
) {
  const username = getStoryUsername(url);
  const profileUrl = getStoryProfileFetchUrl(url);
  if (!username || !profileUrl) return [];

  let userId = extractInstagramUserId(pageHtml, username);
  if (!userId) {
    const profileResult = await fetchHtmlDetailed(profileUrl, deps, parentSignal);
    userId = extractInstagramUserId(profileResult.html, username);
  }
  if (!userId) return [];

  const endpoint = `https://www.instagram.com/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(userId)}`;
  const payload = await fetchJson(endpoint, profileUrl, deps, parentSignal);
  return extractStoryMedia(payload, deps.isPostMediaUrl);
}

async function fetchMediaEndpoint(
  target: string,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
): Promise<MediaItem | undefined> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timedSignal = createTimedSignal(parentSignal);

  try {
    const response = await fetchFn(target, {
      headers: REQUEST_HEADERS,
      redirect: "follow",
      cache: "no-store",
      signal: timedSignal.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const isImage = contentType.startsWith("image/");
    const isVideo = contentType.startsWith("video/");
    await response.body?.cancel();

    if (
      !response.ok ||
      (!isImage && !isVideo) ||
      !deps.isPostMediaUrl(response.url)
    ) {
      return undefined;
    }
    return { type: isVideo ? "video" : "image", url: response.url };
  } catch {
    return undefined;
  } finally {
    timedSignal.cleanup();
  }
}

async function fetchCarouselMedia(
  url: URL,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
) {
  if (getPostKind(url.pathname) === "story") return [];

  const firstMedia = await fetchMediaEndpoint(
    getMediaEndpointUrl(url, 0),
    deps,
    parentSignal,
  );
  return firstMedia ? [firstMedia] : [];
}

async function probeSingleMediaFileSize(
  mediaUrl: string,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
): Promise<number | undefined> {
  if (!deps.isPostMediaUrl(mediaUrl)) return undefined;
  const fetchFn = deps.fetchImpl ?? fetch;
  const timedSignal = createTimedSignal(parentSignal, HEAD_PROBE_TIMEOUT_MS);
  let target = mediaUrl;

  try {
    for (let hop = 0; hop <= 2; hop += 1) {
      const response = await fetchFn(target, {
        method: "HEAD",
        redirect: "manual",
        cache: "no-store",
        signal: timedSignal.signal,
      });

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        const nextUrl = new URL(location, target).toString();
        if (!deps.isPostMediaUrl(nextUrl)) return undefined;
        target = nextUrl;
        continue;
      }

      await response.body?.cancel();
      if (!response.ok || response.headers.get("content-encoding")) {
        return undefined;
      }
      const rawLength = response.headers.get("content-length");
      if (!rawLength) return undefined;
      const bytes = Number.parseInt(rawLength, 10);
      return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    timedSignal.cleanup();
  }
}

async function enrichMediaDetails(
  media: MediaItem[],
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
): Promise<MediaItem[]> {
  if (!media.length || parentSignal?.aborted) return media;

  // Probe up to 10 items concurrently with a tight 2s timeout so carousels stay snappy.
  const sizes = await Promise.all(
    media.map((item, index) =>
      index < 10
        ? probeSingleMediaFileSize(item.url, deps, parentSignal)
        : Promise.resolve(undefined),
    ),
  );

  return media.map((item, index) => {
    const fileSizeBytes = sizes[index];
    const expiresAt = deps.extractCdnUrlExpiry(item.url);
    return {
      ...item,
      ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
}

function classifyFailure(
  pageFetch: FetchHtmlResult,
  embedFetch: FetchHtmlResult | undefined,
  combinedHtml: string,
  kind: string,
  hasExpiredMedia: boolean,
): { errorCode: InstagramErrorCode; httpStatus: number; message: string } {
  if (hasExpiredMedia) {
    return {
      errorCode: "EXPIRED_MEDIA_URL",
      httpStatus: 410,
      message: "Instagram exposed only expired media URLs. Retry to fetch fresh URLs.",
    };
  }

  if (
    pageFetch.errorKind === "rate_limited" ||
    embedFetch?.errorKind === "rate_limited" ||
    /please wait a few minutes before you try again/i.test(combinedHtml)
  ) {
    return {
      errorCode: "UPSTREAM_RATE_LIMITED",
      httpStatus: 429,
      message: "Instagram temporarily rate-limited this request. Wait a moment and try again.",
    };
  }

  if (
    pageFetch.errorKind === "not_found" ||
    (embedFetch?.errorKind === "not_found" && !pageFetch.html) ||
    /sorry, this page isn['’]?t available|this account is private|the link you followed may be broken/i.test(
      combinedHtml,
    )
  ) {
    return {
      errorCode: "PRIVATE_OR_UNAVAILABLE",
      httpStatus: 404,
      message: "This Instagram post appears private, deleted, or unavailable to public requests.",
    };
  }

  if (
    pageFetch.errorKind === "timeout" &&
    (!embedFetch || embedFetch.errorKind === "timeout")
  ) {
    return {
      errorCode: "UPSTREAM_TIMEOUT",
      httpStatus: 504,
      message: "Instagram took too long to respond within the request budget. Try again.",
    };
  }

  if (
    pageFetch.errorKind === "network" &&
    (!embedFetch || embedFetch.errorKind === "network")
  ) {
    return {
      errorCode: "NETWORK_FAILURE",
      httpStatus: 502,
      message: "Could not reach Instagram due to a network failure. Try again.",
    };
  }

  if (
    pageFetch.errorKind === "login_required" ||
    /\/accounts\/login\/|log in to instagram/i.test(combinedHtml)
  ) {
    return {
      errorCode: "LOGIN_REQUIRED",
      httpStatus: 422,
      message:
        "Instagram gated this request behind a login wall. The public embed may still appear below.",
    };
  }

  if (
    pageFetch.errorKind === "unexpected_format" &&
    (!embedFetch || embedFetch.errorKind === "unexpected_format")
  ) {
    return {
      errorCode: "UNEXPECTED_FORMAT",
      httpStatus: 502,
      message: "Instagram returned an unexpected response format instead of post markup.",
    };
  }

  return {
    errorCode: "MEDIA_UNAVAILABLE",
    httpStatus: 422,
    message:
      kind === "story"
        ? "Instagram did not expose an active public story for this account."
        : "Instagram did not expose a direct media URL to this request. The public embed is still available below.",
  };
}

export async function expandInstagramShareUrl(
  sourceUrl: URL,
  deps: InstagramCoreDeps,
  parentSignal?: AbortSignal,
): Promise<URL> {
  if (!/^\/share\//i.test(sourceUrl.pathname)) return sourceUrl;

  const fetchFn = deps.fetchImpl ?? fetch;
  const shareUrl = new URL(`https://www.instagram.com${sourceUrl.pathname}`);

  for (let hop = 0; hop < 3; hop += 1) {
    const timedSignal = createTimedSignal(parentSignal);
    let next: URL | undefined;
    try {
      const response = await fetchFn(shareUrl.toString(), {
        headers: {
          Accept: "text/html",
          "User-Agent": "Mozilla/5.0 (compatible; LinkResolver/1.0)",
        },
        redirect: "manual",
        cache: "no-store",
        signal: timedSignal.signal,
      });
      const location = response.headers.get("location");
      if (location) {
        await response.body?.cancel();
        next = new URL(location, shareUrl);
      } else {
        const html = response.ok ? await deps.readTextWithLimit(response, 50_000) : "";
        const refresh = html.match(
          /http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>]+)/i,
        )?.[1];
        next = refresh ? new URL(cleanValue(refresh), shareUrl) : undefined;
      }
    } catch {
      next = undefined;
    } finally {
      timedSignal.cleanup();
    }

    if (
      !next ||
      !deps.isSafePublicUrl(next.toString()) ||
      !deps.isInstagramHost(next.hostname.toLowerCase())
    ) {
      return sourceUrl;
    }
    if (getPostKind(next.pathname) !== "link") return next;
    if (!/^\/share\//i.test(next.pathname)) return sourceUrl;
    shareUrl.pathname = next.pathname;
  }

  return sourceUrl;
}

export async function resolveInstagramTarget(
  sourceUrl: URL,
  deps: InstagramCoreDeps,
  requestSignal?: AbortSignal,
): Promise<InstagramResolveOutcome> {
  const cleanUrl = new URL(sourceUrl.toString());
  cleanUrl.search = "";
  cleanUrl.hash = "";

  const canonicalUrl = `https://www.instagram.com${getPostPath(cleanUrl)}`;
  const embedUrl = getEmbedUrl(cleanUrl);
  const kind = getPostKind(cleanUrl.pathname);
  const initialShortcode = extractInstagramShortcode(cleanUrl.pathname);
  const needsEmbed = (items: MediaItem[]) =>
    !items.length ||
    (["reel", "video"].includes(kind) && !items.some((item) => item.type === "video"));

  const [pageFetch, embedFetch] = await Promise.all([
    fetchHtmlDetailed(getPageFetchUrl(cleanUrl), deps, requestSignal),
    kind === "story"
      ? Promise.resolve<FetchHtmlResult | undefined>(undefined)
      : fetchHtmlDetailed(embedUrl, deps, requestSignal),
  ]);

  const pageHtml = pageFetch.html;
  const prefetchedEmbedHtml = embedFetch?.html ?? "";
  let html = pageHtml;
  let extractedMedia = extractMedia(pageHtml, deps.isPostMediaUrl, initialShortcode);

  if (kind === "story") {
    const storyMedia = await fetchStoryMedia(cleanUrl, pageHtml, deps, requestSignal);
    if (storyMedia.length) extractedMedia = storyMedia;
  }

  if (kind !== "story" && needsEmbed(extractedMedia)) {
    html = `${pageHtml}\n${prefetchedEmbedHtml}`;
    extractedMedia = extractMedia(html, deps.isPostMediaUrl, initialShortcode);
  }

  const pageDescription = extractMeta(pageHtml, "og:description");
  const embedDescription = extractMeta(prefetchedEmbedHtml, "og:description");
  const discoveredCanonical = extractCanonical(html);
  let resolvedCanonical = discoveredCanonical ?? canonicalUrl;

  try {
    const discoveredKind = getPostKind(new URL(resolvedCanonical, cleanUrl).pathname);
    if (kind !== "link" && discoveredKind === "link") resolvedCanonical = canonicalUrl;
  } catch {
    resolvedCanonical = canonicalUrl;
  }

  let resolvedKind = kind;
  try {
    resolvedKind = getPostKind(new URL(resolvedCanonical, cleanUrl).pathname);
  } catch {
    // Keep the inferred kind when canonical URL parsing fails.
  }

  const resolvedShortcode =
    initialShortcode ?? extractInstagramShortcode(new URL(resolvedCanonical, cleanUrl).pathname);
  const resolvedEmbedUrl = getEmbedUrl(new URL(resolvedCanonical, cleanUrl));

  const structuredOwner = deps.extractOwnerUsername(
    pageHtml,
    prefetchedEmbedHtml,
    resolvedShortcode,
  );
  const fallbackUsername =
    structuredOwner ??
    extractUsername(html, pageDescription ?? embedDescription);
  const identity = getSourceIdentity(
    resolvedCanonical,
    fallbackUsername,
    resolvedShortcode,
  );

  const endpointMedia = extractedMedia.length
    ? []
    : await fetchCarouselMedia(cleanUrl, deps, requestSignal);

  let media = extractedMedia.length
    ? ["reel", "video"].includes(resolvedKind)
      ? extractedMedia.filter((item) => item.type === "video")
      : extractedMedia
    : endpointMedia;

  // Drop media URLs that are already clearly expired beyond a 60s clock-skew buffer.
  const allExpired =
    media.length > 0 &&
    media.every((item) => deps.isCdnUrlExpired(item.url, Date.now() - 60_000));
  if (allExpired) {
    media = [];
  }

  const videoCount = media.filter((item) => item.type === "video").length;
  const ogImage = extractMeta(html, "og:image");
  const coverUrl =
    ogImage && deps.isPostMediaUrl(cleanValue(ogImage))
      ? cleanValue(ogImage)
      : undefined;
  if (videoCount === 1 && coverUrl) {
    media = media.map((item) =>
      item.type === "video" && !item.thumbnailUrl
        ? { ...item, thumbnailUrl: coverUrl }
        : item,
    );
  }

  media = await enrichMediaDetails(media, deps, requestSignal);

  const metadata = deps.extractMetadata({
    pageHtml,
    embedHtml: prefetchedEmbedHtml,
    shortcode:
      resolvedKind === "story" || resolvedKind === "link"
        ? undefined
        : resolvedShortcode,
    descriptions: [pageDescription, embedDescription],
    media,
  });

  if (!media.length) {
    const failure = classifyFailure(
      pageFetch,
      embedFetch,
      html,
      resolvedKind,
      allExpired,
    );
    return {
      httpStatus: failure.httpStatus,
      cacheTtl: { browserTtl: 0, cdnTtl: 0 },
      payload: {
        ok: true,
        status: "embed-only",
        platform: "instagram",
        kind: resolvedKind,
        canonicalUrl: resolvedCanonical,
        embedUrl: resolvedEmbedUrl,
        ...identity,
        ...metadata,
        media: [],
        errorCode: failure.errorCode,
        message: failure.message,
        retryable: true,
      },
    };
  }

  return {
    httpStatus: 200,
    cacheTtl:
      resolvedKind === "story"
        ? { browserTtl: 0, cdnTtl: 10 }
        : { browserTtl: 60, cdnTtl: 300 },
    payload: {
      ok: true,
      status: "ready",
      platform: "instagram",
      kind: resolvedKind,
      canonicalUrl: resolvedCanonical,
      embedUrl: resolvedEmbedUrl,
      ...identity,
      ...metadata,
      media,
    },
  };
}
