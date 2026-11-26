import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

async function loadServiceWorkerHarness({ fetchImpl } = {}) {
  const source = await fs.readFile(path.join(PROJECT_ROOT, "public/sw.js"), "utf8");
  const listeners = new Map();
  const cacheMap = new Map();
  let skipWaitingCalled = false;
  let claimCalled = false;

  const openCache = async (name) => {
    if (!cacheMap.has(name)) cacheMap.set(name, new Map());
    const store = cacheMap.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) {
          store.set(u, new Response(`cached:${u}`, { status: 200 }));
        }
      },
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        return store.get(key);
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : req.url;
        store.set(key, res);
      },
    };
  };

  const sandbox = {
    URL,
    Headers,
    Response,
    Request,
    setTimeout,
    Promise,
    caches: {
      open: openCache,
      async keys() {
        return [...cacheMap.keys()];
      },
      async delete(key) {
        return cacheMap.delete(key);
      },
    },
    fetch: fetchImpl ?? (async () => new Response("network", { status: 200 })),
    self: {
      location: { origin: "http://localhost:3001" },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      async skipWaiting() {
        skipWaitingCalled = true;
      },
      clients: {
        async claim() {
          claimCalled = true;
        },
      },
    },
  };

  vm.runInNewContext(source, sandbox, { filename: "public/sw.js" });

  return {
    listeners,
    cacheMap,
    didSkipWaiting: () => skipWaitingCalled,
    didClaimClients: () => claimCalled,
  };
}

function makeFetchEvent(url, opts = {}) {
  const req = new Request(url, {
    method: opts.method ?? "GET",
    headers: opts.headers,
  });
  Object.defineProperty(req, "mode", { value: opts.mode ?? "cors" });
  Object.defineProperty(req, "destination", { value: opts.destination ?? "" });

  let respondedWith = null;
  const event = {
    request: req,
    respondWith(promise) {
      respondedWith = promise;
    },
  };
  return { event, getResponse: () => respondedWith };
}

test("service worker bypasses Turbopack HMR chunks, webpack-hmr, and RSC requests", async () => {
  const harness = await loadServiceWorkerHarness();
  const onFetch = harness.listeners.get("fetch");

  const bypassedUrls = [
    "http://localhost:3001/_next/static/chunks/%5Bturbopack%5D_browser_dev_hmr-client_hmr-client_ts_1mojsay._.js",
    "http://localhost:3001/_next/webpack-hmr",
    "http://localhost:3001/__nextjs_original-stack-frames",
    "http://localhost:3001/_next/static/development/_buildManifest.js",
    "http://localhost:3001/?_rsc=12345",
  ];

  for (const url of bypassedUrls) {
    const { event, getResponse } = makeFetchEvent(url, { destination: "script" });
    onFetch(event);
    assert.equal(getResponse(), null, `Expected bypass for ${url}`);
  }
});

test("service worker uses network-first for production JS chunks and avoids HTML cache poisoning", async () => {
  let networkCalls = 0;
  let returnHtml = false;
  let failNetwork = false;

  const harness = await loadServiceWorkerHarness({
    fetchImpl: async () => {
      networkCalls += 1;
      if (failNetwork) throw new Error("Offline");
      const body = returnHtml ? "<html>404</html>" : `console.log("v${networkCalls}");`;
      const res = new Response(body, {
        status: 200,
        headers: {
          "content-type": returnHtml ? "text/html" : "application/javascript",
        },
      });
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    },
  });

  const onFetch = harness.listeners.get("fetch");
  const chunkUrl = "http://localhost:3001/_next/static/chunks/app-abc123.js";

  // 1st online request: serves v1 from network and caches it
  const first = makeFetchEvent(chunkUrl, { destination: "script" });
  onFetch(first.event);
  const res1 = await first.getResponse();
  assert.equal(await res1.text(), 'console.log("v1");');

  // 2nd online request: fetches fresh v2 instead of serving stale v1
  const second = makeFetchEvent(chunkUrl, { destination: "script" });
  onFetch(second.event);
  const res2 = await second.getResponse();
  assert.equal(await res2.text(), 'console.log("v2");');

  // HTML response under a script path must NOT overwrite valid cached JS
  returnHtml = true;
  const htmlRes = makeFetchEvent(chunkUrl, { destination: "script" });
  onFetch(htmlRes.event);
  await (await htmlRes.getResponse()).text();

  // Offline fallback returns the valid cached JS ("v2"), not the poisoned HTML
  returnHtml = false;
  failNetwork = true;
  const offline = makeFetchEvent(chunkUrl, { destination: "script" });
  onFetch(offline.event);
  const resOffline = await offline.getResponse();
  assert.equal(await resOffline.text(), 'console.log("v2");');
});

test("service worker migrates outdated shell caches and preserves video device-download streaming", async () => {
  const harness = await loadServiceWorkerHarness({
    fetchImpl: async () =>
      new Response("video-bytes", {
        status: 200,
        headers: { "content-length": "11" },
      }),
  });

  harness.cacheMap.set("download-images-shell-v9", new Map([["/", new Response("old")]]));
  harness.cacheMap.set("downflow-shell-v9", new Map([["/", new Response("older")]]));

  let waitPromise;
  harness.listeners.get("install")({
    waitUntil(p) {
      waitPromise = p;
    },
  });
  await waitPromise;
  assert.equal(harness.didSkipWaiting(), true);
  assert.equal(harness.cacheMap.has("downflow-shell-v10"), true);

  harness.listeners.get("activate")({
    waitUntil(p) {
      waitPromise = p;
    },
  });
  await waitPromise;
  assert.equal(harness.didClaimClients(), true);
  assert.equal(harness.cacheMap.has("download-images-shell-v9"), false);
  assert.equal(harness.cacheMap.has("downflow-shell-v9"), false);
  assert.equal(harness.cacheMap.has("downflow-shell-v10"), true);

  // Capability message still responds with downflow-device-download-v1
  const channel = new MessageChannel();
  let timeoutId;
  try {
    const capPromise = new Promise((resolve, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error("Timed out waiting for service worker capability message")),
        1000,
      );
      channel.port1.onmessage = (e) => resolve(e.data);
    });
    harness.listeners.get("message")({
      data: { type: "device-download-capability" },
      ports: [channel.port2],
    });
    const cap = await capPromise;
    assert.deepEqual(cap, {
      capability: "downflow-device-download-v1",
    });
  } finally {
    clearTimeout(timeoutId);
    channel.port1.close();
    channel.port2.close();
  }

  // Device download route still streams video as attachment
  const dl = makeFetchEvent(
    "http://localhost:3001/__device-download?source=" +
      encodeURIComponent("https://scontent.cdninstagram.com/v/t50.2886-16/reel.mp4") +
      "&filename=clip.mp4",
  );
  harness.listeners.get("fetch")(dl.event);
  const dlRes = await dl.getResponse();
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") ?? "", /attachment; filename="clip\.mp4"/);
  assert.equal(await dlRes.text(), "video-bytes");
});

test("app/layout.tsx, app/page.tsx, and next.config.ts prevent dev SW registration and stale sw.js caching", async () => {
  const [layoutTsx, pageTsx, nextConfigTs] = await Promise.all([
    fs.readFile(path.join(PROJECT_ROOT, "app/layout.tsx"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "app/page.tsx"), "utf8"),
    fs.readFile(path.join(PROJECT_ROOT, "next.config.ts"), "utf8"),
  ]);

  assert.match(layoutTsx, /process\.env\.NODE_ENV !== "production"/);
  assert.match(layoutTsx, /unregister/);
  assert.match(pageTsx, /process\.env\.NODE_ENV !== "production"/);
  assert.match(pageTsx, /registration\.unregister\(\)/);
  assert.match(pageTsx, /updateViaCache:\s*"none"/);
  assert.match(nextConfigTs, /source:\s*"\/sw\.js"/);
  assert.match(nextConfigTs, /no-cache,\s*no-store,\s*must-revalidate/);
});
