// Pure Instagram caption, engagement, and media metadata parser.
// Reuses already-fetched page and embed HTML without issuing upstream requests.

export type CaptionStatus = "available" | "empty" | "partial" | "unavailable";
export type CaptionSource = "structured" | "embed-html" | "og:description";

export type MediaDescriptor = {
  type: "image" | "video";
  url?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  fileSizeBytes?: number;
  expiresAt?: string;
};

export type InstagramPostMetadata = {
  publishedAt?: string;
  likeCount?: number;
  commentCount?: number;
  playCount?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  fileSizeBytes?: number;
  mediaCount: number;
  imageCount: number;
  videoCount: number;
};

export type InstagramMetadata = {
  caption?: string;
  captionStatus: CaptionStatus;
  captionSource?: CaptionSource;
  captionPreview?: string;
  captionNotice?: string;
  hashtags: string[];
  mentions: string[];
  postMetadata: InstagramPostMetadata;
};

export type InstagramMetadataInput = {
  pageHtml: string;
  embedHtml: string;
  shortcode?: string;
  description?: string;
  descriptions?: readonly (string | undefined)[];
  media: readonly MediaDescriptor[];
};

type RecordValue = Record<string, unknown>;

const MAX_SCRIPT_LENGTH = 8_000_000;
const MAX_INLINE_SCRIPT_LENGTH = 2_000_000;
const PER_SCRIPT_NODE_BUDGET = 150_000;
const TOTAL_NODE_BUDGET = 450_000;
const MAX_TARGET_MATCHES = 32;

const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const positiveSafeInt = (value: unknown): number | undefined => {
  const n = finiteNonNegative(value);
  return n !== undefined && Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

const count = (value: unknown): number | undefined => {
  const n = finiteNonNegative(value);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
};

/**
 * Decodes HTML named and numeric entities while protecting against invalid code points.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(amp|lt|gt|quot|apos|nbsp|#x[0-9a-f]+|#\d+);/gi,
    (entity, token: string) => {
      const lower = token.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      if (lower === "nbsp") return " ";

      const codePoint = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      if (
        !Number.isInteger(codePoint) ||
        codePoint < 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

/**
 * Detects generic Instagram login walls, registration prompts, and error boilerplate
 * so they are never returned as an original caption or preview.
 */
export function isGenericInstagramDescription(value: string | undefined): boolean {
  if (!value) return true;
  const normalized = decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
  if (!normalized) return true;

  return (
    /^(?:instagram|log in|login|sign up|sign in)(?:\s*[•·|\-–—:]\s*instagram)?[.! ]*$/i.test(
      normalized,
    ) ||
    /^create an account or log in to instagram\b/i.test(normalized) ||
    /^log in to instagram\b/i.test(normalized) ||
    /^welcome back to instagram\b/i.test(normalized) ||
    /^see instagram photos and videos\b/i.test(normalized) ||
    /^join instagram\b/i.test(normalized) ||
    /^watch reels and (?:discover|enjoy|connect)\b/i.test(normalized) ||
    /^(?:get|download) the instagram app\b/i.test(normalized) ||
    /^(?:sorry,?\s*)?this (?:page|content|post|reel|video|story) isn['’]?t available\b/i.test(
      normalized,
    ) ||
    /^something went wrong\b/i.test(normalized)
  );
}

function collectShortcodeObjects(
  root: unknown,
  shortcode: string,
  found: RecordValue[],
  remainingTotalBudget: { value: number },
): void {
  let scriptBudget = PER_SCRIPT_NODE_BUDGET;
  const stack: unknown[] = [root];

  while (
    stack.length > 0 &&
    scriptBudget-- > 0 &&
    remainingTotalBudget.value-- > 0 &&
    found.length < MAX_TARGET_MATCHES
  ) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push(value[index]);
      }
      continue;
    }

    const obj = record(value);
    if (!obj) continue;

    if (obj.code === shortcode || obj.shortcode === shortcode) {
      found.push(obj);
    }

    for (const child of Object.values(obj)) {
      if (child && typeof child === "object") {
        stack.push(child);
      }
    }
  }
}

function targets(html: string, shortcode: string): RecordValue[] {
  const found: RecordValue[] = [];
  const totalBudget = { value: TOTAL_NODE_BUDGET };

  for (const match of html.matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    if (totalBudget.value <= 0 || found.length >= MAX_TARGET_MATCHES) break;
    const raw = match[1];
    if (!raw || raw.length > MAX_SCRIPT_LENGTH) continue;
    // Skip unrelated hydration scripts quickly unless unicode escapes might hide the code.
    if (!raw.includes(shortcode) && !raw.includes("\\u")) continue;

    let root: unknown;
    try {
      root = JSON.parse(raw);
    } catch {
      continue;
    }

    collectShortcodeObjects(root, shortcode, found, totalBudget);
  }

  return found;
}

function extractBalancedJsonObject(source: string, startIndex: number): string | undefined {
  if (source[startIndex] !== "{") return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIndex, index + 1);
      }
    }
  }

  return undefined;
}

function inlineScriptTargets(html: string, shortcode: string): RecordValue[] {
  const found: RecordValue[] = [];
  const totalBudget = { value: TOTAL_NODE_BUDGET };

  for (const match of html.matchAll(
    /<script\b(?![^>]*type\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    if (totalBudget.value <= 0 || found.length >= MAX_TARGET_MATCHES) break;
    const body = match[1];
    if (!body || body.length > MAX_INLINE_SCRIPT_LENGTH) continue;
    if (!body.includes(shortcode)) continue;

    for (const anchor of body.matchAll(
      /(?:window\.__additionalDataLoaded\s*\(\s*[^,]+,|window\._sharedData\s*=|"(?:gql_data|shortcode_media)"\s*:)\s*(\{)/g,
    )) {
      if (found.length >= MAX_TARGET_MATCHES || totalBudget.value <= 0) break;
      const braceIndex = (anchor.index ?? 0) + anchor[0].length - 1;
      const slice = extractBalancedJsonObject(body, braceIndex);
      if (!slice || !slice.includes(shortcode)) continue;

      try {
        const parsed = JSON.parse(slice);
        collectShortcodeObjects(parsed, shortcode, found, totalBudget);
      } catch {
        // Ignore non-JSON JS object literals.
      }
    }
  }

  return found;
}

function captionText(obj: RecordValue): string | undefined {
  if (typeof obj.caption === "string") return obj.caption;
  const direct = record(obj.caption)?.text;
  if (typeof direct === "string") return direct;

  const edgeToCaption = record(obj.edge_media_to_caption);
  const edges = edgeToCaption?.edges;
  if (Array.isArray(edges)) {
    const texts = edges
      .map((edge) => record(record(edge)?.node)?.text)
      .filter((text): text is string => typeof text === "string");
    if (texts.length > 0) return texts.join("\n");
  }

  const nodes = edgeToCaption?.nodes;
  if (Array.isArray(nodes)) {
    const texts = nodes
      .map((node) => record(node)?.text)
      .filter((text): text is string => typeof text === "string");
    if (texts.length > 0) return texts.join("\n");
  }

  return undefined;
}

function extractBalancedDivInnerHtml(html: string, openTagStart: number): string | undefined {
  const openTagEnd = html.indexOf(">", openTagStart);
  if (openTagEnd < 0) return undefined;

  const tagMatcher = /<\/?div\b[^>]*>/gi;
  tagMatcher.lastIndex = openTagEnd + 1;
  let depth = 1;

  for (const tag of html.matchAll(tagMatcher)) {
    const token = tag[0];
    if (token.startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(openTagEnd + 1, tag.index ?? openTagEnd + 1);
      }
    } else if (!token.endsWith("/>")) {
      depth += 1;
    }
  }

  return undefined;
}

function embedMatchesShortcode(embedHtml: string, shortcode: string): boolean {
  if (!embedHtml.includes(shortcode)) return false;

  const escapedShortcode = shortcode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const permalinkPattern = new RegExp(
    `/(?:p|reel|reels|tv)/${escapedShortcode}(?:[/?#"']|$)`,
  );
  if (!permalinkPattern.test(embedHtml)) return false;

  const canonicalMatch = embedHtml.match(
    /<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["']([^"']+)["']/i,
  ) ??
    embedHtml.match(
      /<meta\b[^>]*property\s*=\s*["']og:url["'][^>]*content\s*=\s*["']([^"']+)["']/i,
    );

  if (canonicalMatch?.[1] && !permalinkPattern.test(canonicalMatch[1])) {
    return false;
  }

  return true;
}

function extractEmbedHtmlCaption(embedHtml: string, shortcode: string): string | undefined {
  if (!embedHtml || !embedMatchesShortcode(embedHtml, shortcode)) return undefined;

  const captionOpenMatch = embedHtml.match(
    /<div\b[^>]*class\s*=\s*["'][^"']*\bCaption\b[^"']*["'][^>]*>/i,
  );
  if (!captionOpenMatch || captionOpenMatch.index === undefined) return undefined;

  let inner = extractBalancedDivInnerHtml(embedHtml, captionOpenMatch.index);
  if (!inner) return undefined;

  // Strip the trailing CaptionComments block and leading CaptionUsername link.
  const commentsMatch = inner.match(
    /<div\b[^>]*class\s*=\s*["'][^"']*\bCaptionComments\b[^"']*["'][^>]*>/i,
  );
  if (commentsMatch?.index !== undefined) {
    inner = inner.slice(0, commentsMatch.index);
  }

  inner = inner.replace(
    /<a\b[^>]*class\s*=\s*["'][^"']*\bCaptionUsername\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,
    "",
  );

  const normalized = decodeHtmlEntities(
    inner
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t\n]+|[ \t\n]+$/g, "");

  if (!normalized || isGenericInstagramDescription(normalized)) return undefined;
  return normalized;
}

function uniqueTokens(text: string, pattern: RegExp): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const value = match[1];
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(value);
    }
  }
  return out;
}

function timestamp(value: unknown): string | undefined {
  const n = finiteNonNegative(value);
  if (n === undefined) return undefined;
  // Instagram structured taken_at values are Unix seconds (or occasionally ms).
  if (n >= 1_000_000_000 && n <= 4_102_444_800) {
    return new Date(n * 1000).toISOString();
  }
  if (n >= 1_000_000_000_000 && n <= 4_102_444_800_000) {
    return new Date(n).toISOString();
  }
  return undefined;
}

/**
 * Reads the expiration timestamp from an Instagram CDN URL's hex `oe` query parameter.
 */
export function extractCdnUrlExpiry(urlString: string): string | undefined {
  try {
    const url = new URL(urlString);
    const oe = url.searchParams.get("oe")?.trim();
    if (!oe || !/^[0-9a-f]{6,12}$/i.test(oe)) return undefined;
    const seconds = Number.parseInt(oe, 16);
    if (!Number.isSafeInteger(seconds) || seconds < 1_000_000_000 || seconds > 4_102_444_800) {
      return undefined;
    }
    return new Date(seconds * 1000).toISOString();
  } catch {
    return undefined;
  }
}

/**
 * Checks whether a CDN URL carries an `oe` hex timestamp that has already elapsed.
 */
export function isCdnUrlExpired(urlString: string, nowMs = Date.now()): boolean {
  const expiresAt = extractCdnUrlExpiry(urlString);
  if (!expiresAt) return false;
  const expiryMs = Date.parse(expiresAt);
  return Number.isFinite(expiryMs) && expiryMs <= nowMs;
}

/**
 * Extracts the post author's username only from exact shortcode-matched payloads.
 */
export function extractStructuredOwnerUsername(
  pageHtml: string,
  embedHtml: string,
  shortcode?: string,
): string | undefined {
  if (!shortcode) return undefined;
  const matches = [
    ...targets(pageHtml, shortcode),
    ...targets(embedHtml, shortcode),
    ...inlineScriptTargets(pageHtml, shortcode),
    ...inlineScriptTargets(embedHtml, shortcode),
  ];

  for (const obj of matches) {
    const rawUsername =
      record(obj.user)?.username ??
      record(obj.owner)?.username ??
      record(record(obj.caption)?.user)?.username;
    if (typeof rawUsername === "string") {
      const cleaned = rawUsername.trim().replace(/^@/, "");
      if (/^[a-z0-9._-]{1,50}$/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return undefined;
}

export function instagramMetadata(input: InstagramMetadataInput): InstagramMetadata {
  const matches = input.shortcode
    ? [
        ...targets(input.pageHtml, input.shortcode),
        ...targets(input.embedHtml, input.shortcode),
      ]
    : [];

  if (input.shortcode && matches.length === 0) {
    matches.push(
      ...inlineScriptTargets(input.pageHtml, input.shortcode),
      ...inlineScriptTargets(input.embedHtml, input.shortcode),
    );
  }

  // Only exact shortcode-matched objects can supply a structured original caption.
  const withText = matches.map((obj) => ({ obj, text: captionText(obj) }));
  const selected =
    withText.find((entry) => typeof entry.text === "string" && entry.text.trim().length > 0) ??
    withText.find((entry) => typeof entry.text === "string");

  let caption: string | undefined = selected?.text;
  let captionSource: CaptionSource | undefined =
    caption !== undefined ? "structured" : undefined;

  if (caption === undefined && input.shortcode) {
    const embedCaption = extractEmbedHtmlCaption(input.embedHtml, input.shortcode);
    if (embedCaption !== undefined) {
      caption = embedCaption;
      captionSource = "embed-html";
    }
  }

  const descriptionCandidates = [
    ...(input.descriptions ?? []),
    input.description,
  ];
  const usefulDescription = descriptionCandidates
    .map((candidate) => candidate?.trim())
    .find((candidate) => candidate && !isGenericInstagramDescription(candidate));

  const captionStatus: CaptionStatus =
    caption !== undefined
      ? caption.trim().length > 0
        ? "available"
        : "empty"
      : usefulDescription
        ? "partial"
        : "unavailable";

  const imageCount = input.media.filter((item) => item.type === "image").length;
  const videoCount = input.media.filter((item) => item.type === "video").length;
  const postMetadata: InstagramPostMetadata = {
    mediaCount: input.media.length,
    imageCount,
    videoCount,
  };

  // No inferred values: absent metadata remains absent, and unsafe IDs/strings are not coerced.
  for (const obj of matches) {
    postMetadata.publishedAt ??= timestamp(obj.taken_at ?? obj.taken_at_timestamp);
    postMetadata.likeCount ??= count(
      obj.like_count ??
        record(obj.edge_media_preview_like)?.count ??
        record(obj.edge_liked_by)?.count,
    );
    postMetadata.commentCount ??= count(
      obj.comment_count ??
        record(obj.edge_media_to_parent_comment)?.count ??
        record(obj.edge_media_to_comment)?.count ??
        record(obj.edge_media_preview_comment)?.count,
    );
    postMetadata.playCount ??= count(
      obj.play_count ??
        obj.ig_play_count ??
        obj.fb_play_count ??
        obj.video_play_count ??
        obj.video_view_count,
    );

    if (input.media.length === 1) {
      postMetadata.width ??= count(
        obj.original_width ?? record(obj.dimensions)?.width,
      );
      postMetadata.height ??= count(
        obj.original_height ?? record(obj.dimensions)?.height,
      );
      if (videoCount === 1) {
        const msDuration = finiteNonNegative(obj.video_duration_ms);
        postMetadata.durationSeconds ??=
          finiteNonNegative(obj.video_duration) ??
          (msDuration !== undefined ? msDuration / 1000 : undefined);
      }
      postMetadata.fileSizeBytes ??= positiveSafeInt(
        obj.file_size ?? obj.byte_size,
      );
    }
  }

  if (input.media.length === 1) {
    const single = input.media[0];
    postMetadata.width ??= positiveSafeInt(single?.width);
    postMetadata.height ??= positiveSafeInt(single?.height);
    if (videoCount === 1) {
      postMetadata.durationSeconds ??= finiteNonNegative(single?.durationSeconds);
    }
    postMetadata.fileSizeBytes ??= positiveSafeInt(single?.fileSizeBytes);
  }

  const captionNotice =
    captionStatus === "empty"
      ? "The exposed caption field is empty."
      : captionStatus === "partial"
        ? "Structured caption unavailable; showing Open Graph description preview."
        : captionStatus === "unavailable"
          ? "Original caption was not exposed by Instagram."
          : undefined;

  return {
    ...(caption !== undefined && captionSource
      ? { caption, captionSource }
      : {}),
    ...(caption === undefined && usefulDescription
      ? { captionPreview: usefulDescription, captionSource: "og:description" as const }
      : {}),
    captionStatus,
    ...(captionNotice ? { captionNotice } : {}),
    hashtags: uniqueTokens(
      caption ?? "",
      /(?:^|[^\p{L}\p{N}_])(#(?:[\p{L}\p{M}\p{N}_])+)/gu,
    ),
    mentions: uniqueTokens(
      caption ?? "",
      /(?:^|[^\p{L}\p{N}_.@])(@[A-Za-z0-9_](?:[A-Za-z0-9_.]{0,28}[A-Za-z0-9_])?)(?![A-Za-z0-9_.])/gu,
    ),
    postMetadata,
  };
}
