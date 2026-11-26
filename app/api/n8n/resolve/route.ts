import { NextResponse } from "next/server";
import {
  createRequestDeadline,
  expandInstagramShareUrlForApi,
  resolveInstagramPostForApi,
} from "../../resolve/instagram-handler";
import {
  MAX_N8N_JSON_BODY_BYTES,
  checkEndpointRateLimit,
  readJsonBodyWithLimit,
  validateInstagramSourceUrl,
  validateN8nApiKey,
} from "../../resolve/security";

export const maxDuration = 30;
export const runtime = "nodejs";

function n8nJsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
) {
  return NextResponse.json(payload, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

async function resolveAuthorizedInstagram(
  request: Request,
  rawUrl: string | undefined,
) {
  const rateLimit = checkEndpointRateLimit("n8n", request);
  if (!rateLimit.allowed) {
    return n8nJsonResponse(
      {
        ok: false,
        errorCode: "RATE_LIMIT_EXCEEDED",
        error: "Rate limit exceeded. Retry after the specified interval.",
      },
      429,
      {
        "Retry-After": String(rateLimit.retryAfterSeconds),
        "X-RateLimit-Limit": String(rateLimit.limit),
        "X-RateLimit-Remaining": "0",
      },
    );
  }

  if (!rawUrl?.trim()) {
    return n8nJsonResponse(
      {
        ok: false,
        errorCode: "MISSING_URL",
        error: "Provide an Instagram URL via ?url= or JSON body { \"url\": \"...\" }.",
      },
      400,
    );
  }

  const validated = validateInstagramSourceUrl(rawUrl);
  if (!validated.ok) {
    return n8nJsonResponse(
      {
        ok: false,
        errorCode: validated.errorCode,
        error: validated.error,
      },
      422,
    );
  }

  const deadline = createRequestDeadline(request.signal);
  try {
    const expanded = await expandInstagramShareUrlForApi(
      validated.url,
      deadline.signal,
    );
    const revalidated = validateInstagramSourceUrl(expanded.toString());
    const targetUrl = revalidated.ok ? revalidated.url : validated.url;
    const outcome = await resolveInstagramPostForApi(targetUrl, deadline.signal);

    if (outcome.payload.status !== "ready" || !outcome.payload.media.length) {
      return n8nJsonResponse(
        {
          ...outcome.payload,
          ok: false,
          error:
            outcome.payload.message ??
            "Instagram did not expose downloadable media for this request.",
        },
        outcome.httpStatus,
        {
          "X-RateLimit-Limit": String(rateLimit.limit),
          "X-RateLimit-Remaining": String(rateLimit.remaining),
        },
      );
    }

    return n8nJsonResponse(outcome.payload, 200, {
      "X-RateLimit-Limit": String(rateLimit.limit),
      "X-RateLimit-Remaining": String(rateLimit.remaining),
    });
  } catch {
    return n8nJsonResponse(
      {
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: "Unexpected server error while resolving Instagram media.",
      },
      500,
    );
  } finally {
    deadline.cleanup();
  }
}

export async function GET(request: Request) {
  const auth = validateN8nApiKey(request);
  if (!auth.ok) {
    return n8nJsonResponse(
      { ok: false, errorCode: auth.errorCode, error: auth.error },
      auth.status,
    );
  }

  const urlParam = new URL(request.url).searchParams.get("url") ?? undefined;
  return resolveAuthorizedInstagram(request, urlParam);
}

export async function POST(request: Request) {
  const auth = validateN8nApiKey(request);
  if (!auth.ok) {
    return n8nJsonResponse(
      { ok: false, errorCode: auth.errorCode, error: auth.error },
      auth.status,
    );
  }

  const body = await readJsonBodyWithLimit(request, MAX_N8N_JSON_BODY_BYTES);
  if (!body.ok) {
    return n8nJsonResponse(
      { ok: false, errorCode: body.errorCode, error: body.error },
      body.status,
    );
  }

  const rawUrl = typeof body.data.url === "string" ? body.data.url : undefined;
  return resolveAuthorizedInstagram(request, rawUrl);
}
