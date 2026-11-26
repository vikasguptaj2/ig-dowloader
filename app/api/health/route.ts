import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * Lightweight health endpoint that verifies service readiness without
 * issuing upstream Instagram requests or exposing environment secrets.
 */
export function GET() {
  return NextResponse.json(
    {
      ok: true,
      status: "healthy",
      service: "downflow-instagram-downloader",
      version: "0.1.0",
      timestamp: new Date().toISOString(),
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
