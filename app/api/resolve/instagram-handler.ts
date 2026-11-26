// Next.js wiring layer connecting instagram-core with metadata and security helpers.

import {
  expandInstagramShareUrl,
  resolveInstagramTarget,
  type InstagramCoreDeps,
} from "./instagram-core";
import {
  extractCdnUrlExpiry,
  extractStructuredOwnerUsername,
  instagramMetadata,
  isCdnUrlExpired,
} from "./instagram-metadata";
import {
  INSTAGRAM_SOURCE_HOSTS,
  isPostMediaUrl,
  isSafeGenericUrl,
  readTextWithLimit,
} from "./security";

const defaultDeps: InstagramCoreDeps = {
  extractMetadata: instagramMetadata,
  extractOwnerUsername: extractStructuredOwnerUsername,
  isPostMediaUrl,
  isInstagramHost: (hostname) => INSTAGRAM_SOURCE_HOSTS.has(hostname.toLowerCase()),
  isSafePublicUrl: isSafeGenericUrl,
  extractCdnUrlExpiry,
  isCdnUrlExpired,
  readTextWithLimit,
};

const REQUEST_BUDGET_MS = 15_000;

export function createRequestDeadline(requestSignal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeoutId = setTimeout(abort, REQUEST_BUDGET_MS);

  if (requestSignal.aborted) controller.abort();
  else requestSignal.addEventListener("abort", abort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      requestSignal.removeEventListener("abort", abort);
    },
  };
}

export function expandInstagramShareUrlForApi(
  sourceUrl: URL,
  signal?: AbortSignal,
) {
  return expandInstagramShareUrl(sourceUrl, defaultDeps, signal);
}

export function resolveInstagramPostForApi(
  sourceUrl: URL,
  signal?: AbortSignal,
) {
  return resolveInstagramTarget(sourceUrl, defaultDeps, signal);
}
