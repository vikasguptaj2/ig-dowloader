"use client";

import { useEffect, useRef, useState } from "react";
import type {
  CaptionSource,
  CaptionStatus,
  InstagramMetadata,
  MediaDescriptor,
} from "./api/resolve/instagram-metadata";

export type InstagramMetadataPanelResult = Partial<InstagramMetadata> & {
  ok?: boolean;
  status?: string;
  platform?: string;
  kind?: string;
  canonicalUrl: string;
  embedUrl?: string;
  sourceUsername?: string;
  sourceId?: string;
  errorCode?: string;
  message?: string;
  media?: readonly MediaDescriptor[];
};

const STATUS_LABELS: Record<CaptionStatus, string> = {
  available: "Caption available",
  partial: "Open Graph preview only",
  empty: "Caption empty",
  unavailable: "Caption unavailable",
};

const SOURCE_LABELS: Record<CaptionSource, string> = {
  structured: "Structured JSON",
  "embed-html": "Captioned embed",
  "og:description": "og:description",
};

function formatNumber(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value.toLocaleString("en-US");
}

function formatBytes(bytes: number | undefined): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPublishedAt(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(parsed));
  } catch {
    return iso;
  }
}

function sanitizeJsonFileName(username?: string, sourceId?: string): string {
  const cleanPart = (raw: string | undefined, fallback: string) =>
    (raw ?? "")
      .replace(/[^a-z0-9._-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || fallback;
  return `${cleanPart(username, "instagram")}-${cleanPart(sourceId, "post")}-metadata.json`;
}

export default function InstagramMetadataPanel({
  result,
}: {
  result: InstagramMetadataPanelResult;
}) {
  const [statusMessage, setStatusMessage] = useState("");
  const statusTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  const announce = (text: string) => {
    setStatusMessage(text);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage("");
      statusTimerRef.current = null;
    }, 3200);
  };

  async function copyText(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      announce(`${label} copied.`);
    } catch {
      announce("Clipboard unavailable. Select and copy manually.");
    }
  }

  function downloadJson() {
    try {
      const json = JSON.stringify(result, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = sanitizeJsonFileName(result.sourceUsername, result.sourceId);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      announce("Metadata JSON downloaded.");
    } catch {
      announce("Unable to download metadata JSON in this browser.");
    }
  }

  const metadata = result.postMetadata;
  const captionStatus: CaptionStatus = result.captionStatus ?? "unavailable";
  const mediaList = result.media ?? [];
  const primaryMediaUrl = mediaList[0]?.url;

  const detailFields: Array<{ label: string; value: string | number | undefined; title?: string }> = [
    {
      label: "Creator",
      value: result.sourceUsername ? `@${result.sourceUsername.replace(/^@/, "")}` : undefined,
    },
    { label: "Shortcode", value: result.sourceId },
    { label: "Media type", value: result.kind },
    {
      label: "Published",
      value: formatPublishedAt(metadata?.publishedAt),
      title: metadata?.publishedAt,
    },
    { label: "Likes", value: formatNumber(metadata?.likeCount) },
    { label: "Comments", value: formatNumber(metadata?.commentCount) },
    { label: "Plays", value: formatNumber(metadata?.playCount) },
    { label: "Media items", value: formatNumber(metadata?.mediaCount) },
    {
      label: "Images / Videos",
      value:
        metadata !== undefined
          ? `${metadata.imageCount} / ${metadata.videoCount}`
          : undefined,
    },
    {
      label: "Source dimensions",
      value:
        metadata?.width && metadata?.height
          ? `${metadata.width} × ${metadata.height}`
          : undefined,
    },
    {
      label: "Duration",
      value:
        metadata?.durationSeconds !== undefined
          ? `${Number(metadata.durationSeconds.toFixed(2))} s`
          : undefined,
    },
    { label: "File size", value: formatBytes(metadata?.fileSizeBytes) },
  ].filter((entry) => entry.value !== undefined);

  return (
    <section
      className="ig-metadata-panel"
      aria-label="Instagram caption and metadata"
    >
      <header className="ig-metadata-header">
        <div className="ig-metadata-title-group">
          <h3 className="ig-metadata-heading">Caption &amp; metadata</h3>
          <div className="ig-metadata-badges">
            <span className={`ig-status-badge is-${captionStatus}`}>
              {STATUS_LABELS[captionStatus]}
            </span>
            {result.captionSource ? (
              <span className="ig-source-badge">
                {SOURCE_LABELS[result.captionSource]}
              </span>
            ) : null}
          </div>
        </div>

        <div className="ig-action-row">
          {captionStatus === "available" && result.caption ? (
            <button
              className="ig-action-button is-primary"
              type="button"
              onClick={() => void copyText(result.caption!, "Caption")}
            >
              Copy caption
            </button>
          ) : null}
          {captionStatus === "partial" && result.captionPreview ? (
            <button
              className="ig-action-button is-primary"
              type="button"
              onClick={() => void copyText(result.captionPreview!, "Description preview")}
            >
              Copy preview
            </button>
          ) : null}
          {primaryMediaUrl ? (
            <button
              className="ig-action-button"
              type="button"
              onClick={() => void copyText(primaryMediaUrl, "Direct media URL")}
            >
              Copy media URL
            </button>
          ) : null}
          <button
            className="ig-action-button"
            type="button"
            onClick={() => void copyText(JSON.stringify(result, null, 2), "Complete JSON")}
          >
            Copy JSON
          </button>
          <button
            className="ig-action-button"
            type="button"
            onClick={downloadJson}
          >
            Download JSON
          </button>
        </div>
      </header>

      <div className="ig-caption-section">
        {captionStatus === "available" && result.caption ? (
          <div className="ig-caption-body" tabIndex={0} aria-label="Original caption">
            {result.caption}
          </div>
        ) : captionStatus === "partial" && result.captionPreview ? (
          <>
            <p className="ig-caption-note">
              {result.captionNotice ??
                "Public description preview (not verified as the full original caption):"}
            </p>
            <div className="ig-caption-body" tabIndex={0} aria-label="Caption preview">
              {result.captionPreview}
            </div>
          </>
        ) : captionStatus === "empty" ? (
          <p className="ig-caption-note">
            {result.captionNotice ?? "The exposed caption field is empty."}
          </p>
        ) : (
          <p className="ig-caption-note">
            {result.captionNotice ??
              "Original caption unavailable. You can still download the media or enter a caption manually in InstaOps."}
          </p>
        )}
      </div>

      {result.hashtags?.length || result.mentions?.length ? (
        <div className="ig-tokens-grid">
          {result.hashtags?.length ? (
            <div className="ig-token-group">
              <span className="ig-token-label">Hashtags</span>
              <div className="ig-token-list">
                {result.hashtags.map((tag) => (
                  <span className="ig-token" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {result.mentions?.length ? (
            <div className="ig-token-group">
              <span className="ig-token-label">Mentions</span>
              <div className="ig-token-list">
                {result.mentions.map((mention) => (
                  <span className="ig-token" key={mention}>
                    {mention}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {detailFields.length ? (
        <dl className="ig-metadata-grid">
          {detailFields.map((field) => (
            <div className="ig-metadata-cell" key={field.label}>
              <dt>{field.label}</dt>
              <dd title={field.title}>{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {mediaList.length > 1 ? (
        <div className="ig-media-urls">
          <span className="ig-token-label">Direct media URLs</span>
          <ul className="ig-media-url-list">
            {mediaList.map((item, index) => (
              <li className="ig-media-url-row" key={`${item.url ?? index}-${index}`}>
                <span className="ig-media-url-meta">
                  {String(index + 1).padStart(2, "0")} · {item.type.toUpperCase()}
                  {formatBytes(item.fileSizeBytes)
                    ? ` · ${formatBytes(item.fileSizeBytes)}`
                    : ""}
                </span>
                {item.url ? (
                  <button
                    className="ig-action-button is-compact"
                    type="button"
                    onClick={() => void copyText(item.url!, `Item ${index + 1} URL`)}
                  >
                    Copy URL
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <footer className="ig-metadata-footer">
        <p className="ig-metadata-disclaimer">
          Only metadata exposed by Instagram is displayed. Unavailable fields are omitted, never fabricated as zero.
        </p>
        <span className="ig-copy-status" role="status" aria-live="polite">
          {statusMessage}
        </span>
      </footer>
    </section>
  );
}
