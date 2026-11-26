import test from "node:test";
import assert from "node:assert/strict";
import {
  extractCdnUrlExpiry,
  extractStructuredOwnerUsername,
  instagramMetadata as get,
  isCdnUrlExpired,
  isGenericInstagramDescription,
} from "../app/api/resolve/instagram-metadata.ts";

const wrap = (value) =>
  `<script type="application/json">${JSON.stringify(value)}</script>`;

const run = (
  pageHtml = "",
  embedHtml = "",
  description = undefined,
  media = [{ type: "video" }],
) => get({ pageHtml, embedHtml, description, shortcode: "ABC123", media });

// Original 8 regression tests from Downflow_Caption_Metadata_Patch
test("exact matching caption, emoji, newline, Unicode hashtags and deduplication", () => {
  const text = "Hello 😃\n#भारत #Reels #reels @creator @creator test@example.com";
  const a = run(
    wrap({
      suggestions: [{ code: "OTHER", caption: { text: "wrong" } }],
      post: {
        code: "ABC123",
        caption: { text },
        like_count: 0,
        comment_count: 5,
        taken_at: 1700000000,
        video_duration: 12.5,
        original_width: 720,
        original_height: 1280,
      },
    }),
  );
  assert.equal(a.caption, text);
  assert.equal(a.captionStatus, "available");
  assert.equal(a.captionSource, "structured");
  assert.deepEqual(a.hashtags, ["#भारत", "#Reels"]);
  assert.deepEqual(a.mentions, ["@creator"]);
  assert.equal(a.postMetadata.likeCount, 0);
  assert.equal(a.postMetadata.commentCount, 5);
  assert.equal(a.postMetadata.durationSeconds, 12.5);
  assert.equal(a.postMetadata.width, 720);
  assert.equal(a.postMetadata.height, 1280);
  assert.equal(a.postMetadata.publishedAt, "2023-11-14T22:13:20.000Z");
});

test("embed caption found even when page already contains media", () => {
  const a = run(
    wrap({ code: "ABC123" }),
    wrap({
      shortcode: "ABC123",
      edge_media_to_caption: { edges: [{ node: { text: "From embed" } }] },
    }),
  );
  assert.equal(a.caption, "From embed");
  assert.equal(a.captionStatus, "available");
});

test("descriptions are not confused with verified original captions", () => {
  const a = run(
    wrap({ code: "OTHER", caption: "wrong" }),
    "",
    "123 likes - user: caption preview",
  );
  assert.equal(a.caption, undefined);
  assert.equal(a.captionStatus, "partial");
  assert.equal(a.captionSource, "og:description");
  assert.equal(a.captionPreview, "123 likes - user: caption preview");
  assert.deepEqual(a.hashtags, []);
});

test("missing and empty remain distinct", () => {
  assert.equal(run().captionStatus, "unavailable");
  assert.equal(run().caption, undefined);
  const emptyResult = run(wrap({ code: "ABC123", caption: { text: "" } }));
  assert.equal(emptyResult.captionStatus, "empty");
  assert.equal(emptyResult.caption, "");
});

test("unrelated values, invalid JSON and unsafe counts omitted", () => {
  const a = run(
    '<script type="application/json">bad</script>' +
      wrap({
        code: "ABC123",
        caption: { text: "ok" },
        like_count: 9007199254740992,
        comment_count: "99",
      }),
  );
  assert.equal(a.postMetadata.likeCount, undefined);
  assert.equal(a.postMetadata.commentCount, undefined);
});

test("carousel does not attribute single-item dimensions to all media", () => {
  const a = run(
    wrap({ code: "ABC123", original_width: 720, video_duration: 12 }),
    "",
    undefined,
    [{ type: "image" }, { type: "video" }],
  );
  assert.equal(a.postMetadata.mediaCount, 2);
  assert.equal(a.postMetadata.imageCount, 1);
  assert.equal(a.postMetadata.videoCount, 1);
  assert.equal(a.postMetadata.width, undefined);
  assert.equal(a.postMetadata.durationSeconds, undefined);
});

test("login boilerplate is unavailable", () => {
  assert.equal(run("", "", "Instagram").captionStatus, "unavailable");
});

test("longest is not guessed from other posts; structured text wins over metadata", () => {
  const a = run(
    wrap({ code: "ABC123", caption: "exact" }),
    wrap({ code: "OTHER", caption: "different longer caption" }),
    "description",
  );
  assert.equal(a.caption, "exact");
  assert.equal(a.captionPreview, undefined);
});

// Additional upgrade tests
test("login-wall page og:description falls back independently to embed description", () => {
  const result = get({
    pageHtml: "",
    embedHtml: "",
    shortcode: "ABC123",
    descriptions: [
      "Create an account or log in to Instagram - Share what you're into with the people who get you.",
      "420 likes, 12 comments - creator on May 1, 2025: Real preview text",
    ],
    media: [{ type: "image" }],
  });

  assert.equal(result.captionStatus, "partial");
  assert.equal(
    result.captionPreview,
    "420 likes, 12 comments - creator on May 1, 2025: Real preview text",
  );
  assert.equal(
    isGenericInstagramDescription("See Instagram photos and videos from @creator"),
    true,
  );
  assert.equal(isGenericInstagramDescription("Log in • Instagram"), true);
});

test("large unrelated hydration script does not starve later shortcode script", () => {
  const largeUnrelated = {
    filler: Array.from({ length: 160_000 }, (_, i) => i),
    other: { code: "OTHER", caption: { text: "wrong" } },
  };
  const pageHtml =
    wrap(largeUnrelated) +
    wrap({
      item: {
        shortcode: "ABC123",
        caption: { text: "Found after large script" },
        ig_play_count: 9876,
      },
    });

  const result = run(pageHtml);
  assert.equal(result.caption, "Found after large script");
  assert.equal(result.postMetadata.playCount, 9876);
});

test("extracts reliable captioned embed markup while stripping username and comments", () => {
  const embedHtml = `
    <link rel="canonical" href="https://www.instagram.com/reel/ABC123/" />
    <div class="Embed">
      <div class="Caption">
        <a class="CaptionUsername" href="https://www.instagram.com/creator/">creator</a>
        Line one &#x1F525;<br />Line two #Automation @instaops &amp; Co.
        <div class="CaptionComments">
          <a class="CaptionComment" href="#">other_user</a> nice!
        </div>
      </div>
    </div>
  `;

  const result = run("", embedHtml);
  assert.equal(result.captionStatus, "available");
  assert.equal(result.captionSource, "embed-html");
  assert.equal(
    result.caption,
    "Line one 🔥\nLine two #Automation @instaops & Co.",
  );
  assert.deepEqual(result.hashtags, ["#Automation"]);
  assert.deepEqual(result.mentions, ["@instaops"]);
});

test("rejects embed caption markup if canonical URL belongs to another post", () => {
  const embedHtml = `
    <link rel="canonical" href="https://www.instagram.com/p/DIFFERENT/" />
    <div class="Caption">
      <a class="CaptionUsername" href="#">someone</a>Wrong post caption
    </div>
  `;

  const result = run("", embedHtml);
  assert.equal(result.captionStatus, "unavailable");
  assert.equal(result.caption, undefined);
});

test("extracts inline script gql_data payload and exact post owner username", () => {
  const pageHtml = `
    <script>
      window.__additionalDataLoaded('feed', {"gql_data":{"shortcode_media":{"shortcode":"ABC123","owner":{"username":"real_creator"},"edge_media_to_caption":{"edges":[{"node":{"text":"Inline payload caption"}}]},"edge_media_preview_comment":{"count":14},"like_count":-1}}});
    </script>
  `;

  const result = run(pageHtml);
  assert.equal(result.captionStatus, "available");
  assert.equal(result.caption, "Inline payload caption");
  assert.equal(result.postMetadata.commentCount, 14);
  assert.equal(result.postMetadata.likeCount, undefined);
  assert.equal(
    extractStructuredOwnerUsername(pageHtml, "", "ABC123"),
    "real_creator",
  );
});

test("parses Instagram CDN oe expiration timestamp accurately", () => {
  const futureEpochSec = Math.floor((Date.now() + 3600_000) / 1000);
  const pastEpochSec = Math.floor((Date.now() - 3600_000) / 1000);
  const futureUrl = `https://scontent.cdninstagram.com/v/t51.2885-15/123.jpg?oe=${futureEpochSec.toString(16)}`;
  const pastUrl = `https://scontent.cdninstagram.com/v/t51.2885-15/123.jpg?oe=${pastEpochSec.toString(16)}`;

  assert.ok(extractCdnUrlExpiry(futureUrl));
  assert.equal(isCdnUrlExpired(futureUrl), false);
  assert.equal(isCdnUrlExpired(pastUrl), true);
});
