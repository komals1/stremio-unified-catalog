/**
 * Stremio Unified Catalog Merger (Cloudflare Worker)
 * - Round-robin interleaving + default deduplication (ID + normalized title/year)
 * - Manifest sort extra options: Normal, Year, Rating
 * - Trakt Hide Watched: movies hidden if watched; series/anime only hidden when caught up
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Content-Type": "application/json; charset=utf-8",
};

function decodeConfig(str) {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(decodeURIComponent(escape(atob(padded))));
    return {
      addons: Array.isArray(parsed.addons) ? parsed.addons : [],
      weights: Array.isArray(parsed.weights) ? parsed.weights : [],
      dedupe: parsed.dedupe !== false,
      hideWatched: Boolean(parsed.hideWatched),
      hideOnlyCaughtUpSeries: parsed.hideOnlyCaughtUpSeries !== false,
      traktUser: typeof parsed.traktUser === "string" ? parsed.traktUser : "",
      traktClientId: typeof parsed.traktClientId === "string" ? parsed.traktClientId : "",
    };
  } catch {
    return {
      addons: [],
      weights: [],
      dedupe: true,
      hideWatched: false,
      hideOnlyCaughtUpSeries: true,
      traktUser: "",
      traktClientId: "",
    };
  }
}

function normalizeManifestUrl(url) {
  let clean = (url || "").trim();
  if (clean.startsWith("stremio://")) clean = "https://" + clean.slice(10);
  if (!clean.endsWith("/manifest.json")) {
    clean = clean.replace(/\/$/, "") + "/manifest.json";
  }
  return clean;
}

function getBaseUrl(manifestUrl) {
  return manifestUrl.replace(/\/manifest\.json$/i, "");
}

function normalizeTitleKey(meta) {
  const title = (meta?.name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const yearMatch = String(meta?.releaseInfo || "").match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? yearMatch[0] : "";
  return title ? `${title}::${year}` : "";
}

async function fetchJsonWithHeaders(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, cf: { cacheTtl: 300 } });
    if (!res.ok) return { data: null, headers: res.headers };
    const data = await res.json();
    return { data, headers: res.headers };
  } catch {
    return { data: null, headers: new Headers() };
  }
}

async function fetchJson(url, headers = {}) {
  const { data } = await fetchJsonWithHeaders(url, headers);
  return data;
}

async function fetchPaginatedTrakt(baseUrl, headers) {
  const items = [];
  let page = 1;
  const limit = 250;

  while (page <= 20) {
    const sep = baseUrl.includes("?") ? "&" : "?";
    const { data, headers: resHeaders } = await fetchJsonWithHeaders(
      `${baseUrl}${sep}page=${page}&limit=${limit}`,
      headers
    );
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...data);

    const pageCount = Number(resHeaders.get("x-pagination-page-count") || "1");
    if (page >= pageCount) break;
    page += 1;
  }
  return items;
}

async function getWatchedSets(config) {
  const empty = {
    movieIds: new Set(),
    movieKeys: new Set(),
    caughtUpShowIds: new Set(),
    caughtUpShowKeys: new Set(),
  };

  if (!config.hideWatched || !config.traktUser || !config.traktClientId) {
    return empty;
  }

  const headers = {
    "Content-Type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": config.traktClientId.trim(),
  };
  const user = encodeURIComponent(config.traktUser.trim());

  const [movies, shows] = await Promise.all([
    fetchPaginatedTrakt(`https://api.trakt.tv/users/${user}/watched/movies`, headers),
    fetchPaginatedTrakt(
      `https://api.trakt.tv/users/${user}/watched/shows?extended=progress`,
      headers
    ),
  ]);

  const movieIds = new Set();
  const movieKeys = new Set();
  for (const entry of movies) {
    const m = entry?.movie;
    if (m?.ids?.imdb) movieIds.add(m.ids.imdb);
    const key = normalizeTitleKey({ name: m?.title, releaseInfo: m?.year ? String(m.year) : "" });
    if (key) movieKeys.add(key);
  }

  const caughtUpShowIds = new Set();
  const caughtUpShowKeys = new Set();
  for (const entry of shows) {
    const s = entry?.show;
    const progress = entry?.progress;
    const aired = Number(progress?.aired ?? entry?.aired ?? 0);
    const completed = Number(progress?.completed ?? entry?.completed ?? 0);
    const hasNextEpisode = Boolean(progress?.next_episode);

    // Hide series/anime only when caught up (unless user disables caught-up mode)
    const isCaughtUp = !config.hideOnlyCaughtUpSeries || (aired > 0 && completed >= aired && !hasNextEpisode);
    if (!isCaughtUp) continue;

    if (s?.ids?.imdb) caughtUpShowIds.add(s.ids.imdb);
    const key = normalizeTitleKey({ name: s?.title, releaseInfo: s?.year ? String(s.year) : "" });
    if (key) caughtUpShowKeys.add(key);
  }

  return { movieIds, movieKeys, caughtUpShowIds, caughtUpShowKeys };
}

function isHiddenByWatched(meta, requestedType, watchedSets, config) {
  if (!config.hideWatched) return false;
  const key = normalizeTitleKey(meta);

  if (requestedType === "movie") {
    return watchedSets.movieIds.has(meta.id) || (key && watchedSets.movieKeys.has(key));
  }

  // series or anime: only hide if caught up on Trakt
  return (
    watchedSets.caughtUpShowIds.has(meta.id) ||
    (key && watchedSets.caughtUpShowKeys.has(key))
  );
}

function parseYear(meta) {
  const m = String(meta?.releaseInfo || meta?.year || "").match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : 0;
}

function parseRating(meta) {
  const r = Number.parseFloat(String(meta?.imdbRating ?? meta?.rating ?? "0"));
  return Number.isFinite(r) ? r : 0;
}

function sortMetas(metas, sortMode) {
  if (!sortMode || sortMode === "Normal") return metas;
  const copy = [...metas];
  if (sortMode === "Year") {
    copy.sort((a, b) => parseYear(b) - parseYear(a));
  } else if (sortMode === "Rating") {
    copy.sort((a, b) => parseRating(b) - parseRating(a));
  }
  return copy;
}

function mergeRoundRobin(catalogResponses, watchedSets, requestedType, config) {
  const queues = catalogResponses
    .map((res, idx) => ({
      items: Array.isArray(res?.metas) ? res.metas : [],
      weight: Math.max(1, Number(config.weights?.[idx]) || 1),
      cursor: 0,
    }))
    .filter((q) => q.items.length > 0);

  const seenIds = new Set();
  const seenKeys = new Set();
  const metas = [];
  let addedInPass = true;

  while (addedInPass) {
    addedInPass = false;

    for (const q of queues) {
      let slotsLeft = q.weight;

      while (slotsLeft > 0 && q.cursor < q.items.length) {
        const meta = q.items[q.cursor++];
        if (!meta || !meta.id) continue;

        const titleKey = normalizeTitleKey(meta);

        if (config.dedupe) {
          if (seenIds.has(meta.id) || (titleKey && seenKeys.has(titleKey))) {
            continue;
          }
        }

        if (isHiddenByWatched(meta, requestedType, watchedSets, config)) {
          continue;
        }

        seenIds.add(meta.id);
        if (titleKey) seenKeys.add(titleKey);
        metas.push(meta);
        slotsLeft--;
        addedInPass = true;
      }
    }
  }

  return metas;
}

function buildCatalogExtra() {
  return [
    {
      name: "sort",
      isRequired: false,
      options: ["Normal", "Year", "Rating"],
    },
  ];
}

function buildManifest(hasConfig) {
  return {
    id: "org.custom.unifiedcatalog",
    version: "1.2.0",
    name: "Unified Catalogs",
    description:
      "Round-robin merged Movies, TV Shows, and Anime catalogs with Sort options (Normal, Year, Rating), default deduplication, and Trakt caught-up filtering.",
    resources: ["catalog"],
    types: ["movie", "series", "anime"],
    catalogs: [
      { type: "movie", id: "unified-movies", name: "All Movies", extra: buildCatalogExtra() },
      { type: "series", id: "unified-series", name: "All TV Shows", extra: buildCatalogExtra() },
      { type: "anime", id: "unified-anime", name: "All Anime", extra: buildCatalogExtra() },
    ],
    behaviorHints: {
      configurable: true,
      configurationRequired: !hasConfig,
    },
  };
}

function renderConfigurePage(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Unified Catalogs — Configure</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f1f5f9; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.5; }
    label { display: block; font-weight: 600; margin-top: 16px; margin-bottom: 6px; }
    textarea, input[type="text"] { width: 100%; box-sizing: border-box; background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; font-size: 14px; }
    textarea { min-height: 120px; font-family: monospace; }
    .row { display: flex; align-items: center; gap: 10px; margin-top: 14px; }
    button { margin-top: 22px; background: #6366f1; color: #fff; border: none; padding: 12px 18px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 15px; }
    .box { display: none; margin-top: 22px; background: #1e293b; padding: 16px; border-radius: 8px; border: 1px solid #334155; word-break: break-all; }
    a.install { display: inline-block; margin-top: 10px; background: #10b981; color: #052e16; font-weight: 700; padding: 10px 16px; border-radius: 8px; text-decoration: none; }
  </style>
</head>
<body>
  <h1>Unified Catalogs</h1>
  <label for="addons">Addon Manifest URLs (one per line)</label>
  <textarea id="addons" placeholder="https://v3-cinemeta.strem.io/manifest.json&#10;https://anime-kitsu.strem.fun/manifest.json"></textarea>

  <label for="weights">Optional Round-Robin Weights (comma-separated)</label>
  <input type="text" id="weights" placeholder="1,1,1" />

  <div class="row">
    <input type="checkbox" id="dedupe" checked />
    <label for="dedupe" style="margin:0;">Remove duplicate titles (default)</label>
  </div>

  <div class="row">
    <input type="checkbox" id="hideWatched" />
    <label for="hideWatched" style="margin:0;">Hide watched (via Trakt)</label>
  </div>

  <div class="row">
    <input type="checkbox" id="hideOnlyCaughtUpSeries" checked />
    <label for="hideOnlyCaughtUpSeries" style="margin:0;">Series/Anime: only hide when caught up (reappear on new episodes)</label>
  </div>

  <label for="traktUser">Trakt Username</label>
  <input type="text" id="traktUser" />

  <label for="traktClientId">Trakt API Client ID</label>
  <input type="text" id="traktClientId" />

  <button onclick="generate()">Generate Install Link</button>
  <div class="box" id="result">
    <div id="manifestUrl" style="font-family:monospace; color:#38bdf8;"></div>
    <a id="installBtn" class="install" href="#">Install in Stremio</a>
  </div>

  <script>
    function generate() {
      const addons = document.getElementById("addons").value.split(/\\n+/).map(s => s.trim()).filter(Boolean);
      const weights = document.getElementById("weights").value.split(",").map(s => Math.max(1, parseInt(s.trim(), 10) || 1));
      const dedupe = document.getElementById("dedupe").checked;
      const hideWatched = document.getElementById("hideWatched").checked;
      const hideOnlyCaughtUpSeries = document.getElementById("hideOnlyCaughtUpSeries").checked;
      const traktUser = document.getElementById("traktUser").value.trim();
      const traktClientId = document.getElementById("traktClientId").value.trim();

      const cfg = btoa(unescape(encodeURIComponent(JSON.stringify({
        addons, weights, dedupe, hideWatched, hideOnlyCaughtUpSeries, traktUser, traktClientId
      })))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");

      const manifestUrl = "${origin}/" + cfg + "/manifest.json";
      document.getElementById("manifestUrl").textContent = manifestUrl;
      document.getElementById("installBtn").href = manifestUrl.replace(/^https?:\\/\\//, "stremio://");
      document.getElementById("result").style.display = "block";
    }
  </script>
</body>
</html>`;
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" || path === "/configure" || /^\/[^/]+\/configure$/.test(path)) {
      return new Response(renderConfigurePage(url.origin), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/manifest.json") {
      return new Response(JSON.stringify(buildManifest(false)), { headers: CORS_HEADERS });
    }

    if (/^\/[^/]+\/manifest\.json$/.test(path)) {
      return new Response(JSON.stringify(buildManifest(true)), { headers: CORS_HEADERS });
    }

    const catalogMatch = path.match(
      /^\/([^/]+)\/catalog\/([^/]+)\/([^/.]+)(?:\/([^.]+))?\.json$/
    );
    if (catalogMatch) {
      const config = decodeConfig(catalogMatch[1]);
      const requestedType = catalogMatch[2];
      const extraSegment = catalogMatch[4] || "";
      const sortMatch = extraSegment.match(/(?:^|&)sort=([^&]+)/);
      const sortMode = sortMatch ? decodeURIComponent(sortMatch[1]) : "Normal";

      const normalizedAddons = (config.addons || []).map(normalizeManifestUrl);

      const [watchedSets, ...manifests] = await Promise.all([
        getWatchedSets(config),
        ...normalizedAddons.map((m) => fetchJson(m)),
      ]);

      const catalogUrls = [];
      manifests.forEach((manifest, idx) => {
        if (!manifest || !Array.isArray(manifest.catalogs)) return;
        const base = getBaseUrl(normalizedAddons[idx]);

        for (const cat of manifest.catalogs) {
          const isAnimeCat =
            cat.type === "anime" ||
            /anime|kitsu|mal|anilist/i.test(`${cat.id} ${cat.name || ""}`);

          const matches =
            (requestedType === "anime" && isAnimeCat) ||
            (requestedType === "movie" && cat.type === "movie" && !isAnimeCat) ||
            (requestedType === "series" && cat.type === "series" && !isAnimeCat);

          if (matches) {
            catalogUrls.push(`${base}/catalog/${cat.type}/${cat.id}.json`);
          }
        }
      });

      const results = await Promise.all(catalogUrls.map((u) => fetchJson(u)));
      const merged = mergeRoundRobin(results, watchedSets, requestedType, config);
      const metas = sortMetas(merged, sortMode);

      return new Response(JSON.stringify({ metas }), { headers: CORS_HEADERS });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: CORS_HEADERS,
    });
  },
};/**
 * Stremio Unified Catalog Merger (Cloudflare Worker)
 * - Round-robin interleaving + default deduplication (ID + normalized title/year)
 * - Manifest sort extra options: Normal, Year, Rating
 * - Trakt Hide Watched: movies hidden if watched; series/anime only hidden when caught up
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Content-Type": "application/json; charset=utf-8",
};

function decodeConfig(str) {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(decodeURIComponent(escape(atob(padded))));
    return {
      addons: Array.isArray(parsed.addons) ? parsed.addons : [],
      weights: Array.isArray(parsed.weights) ? parsed.weights : [],
      dedupe: parsed.dedupe !== false,
      hideWatched: Boolean(parsed.hideWatched),
      hideOnlyCaughtUpSeries: parsed.hideOnlyCaughtUpSeries !== false,
      traktUser: typeof parsed.traktUser === "string" ? parsed.traktUser : "",
      traktClientId: typeof parsed.traktClientId === "string" ? parsed.traktClientId : "",
    };
  } catch {
    return {
      addons: [],
      weights: [],
      dedupe: true,
      hideWatched: false,
      hideOnlyCaughtUpSeries: true,
      traktUser: "",
      traktClientId: "",
    };
  }
}

function normalizeManifestUrl(url) {
  let clean = (url || "").trim();
  if (clean.startsWith("stremio://")) clean = "https://" + clean.slice(10);
  if (!clean.endsWith("/manifest.json")) {
    clean = clean.replace(/\/$/, "") + "/manifest.json";
  }
  return clean;
}

function getBaseUrl(manifestUrl) {
  return manifestUrl.replace(/\/manifest\.json$/i, "");
}

function normalizeTitleKey(meta) {
  const title = (meta?.name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const yearMatch = String(meta?.releaseInfo || "").match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? yearMatch[0] : "";
  return title ? `${title}::${year}` : "";
}

async function fetchJsonWithHeaders(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, cf: { cacheTtl: 300 } });
    if (!res.ok) return { data: null, headers: res.headers };
    const data = await res.json();
    return { data, headers: res.headers };
  } catch {
    return { data: null, headers: new Headers() };
  }
}

async function fetchJson(url, headers = {}) {
  const { data } = await fetchJsonWithHeaders(url, headers);
  return data;
}

async function fetchPaginatedTrakt(baseUrl, headers) {
  const items = [];
  let page = 1;
  const limit = 250;

  while (page <= 20) {
    const sep = baseUrl.includes("?") ? "&" : "?";
    const { data, headers: resHeaders } = await fetchJsonWithHeaders(
      `${baseUrl}${sep}page=${page}&limit=${limit}`,
      headers
    );
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...data);

    const pageCount = Number(resHeaders.get("x-pagination-page-count") || "1");
    if (page >= pageCount) break;
    page += 1;
  }
  return items;
}

async function getWatchedSets(config) {
  const empty = {
    movieIds: new Set(),
    movieKeys: new Set(),
    caughtUpShowIds: new Set(),
    caughtUpShowKeys: new Set(),
  };

  if (!config.hideWatched || !config.traktUser || !config.traktClientId) {
    return empty;
  }

  const headers = {
    "Content-Type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": config.traktClientId.trim(),
  };
  const user = encodeURIComponent(config.traktUser.trim());

  const [movies, shows] = await Promise.all([
    fetchPaginatedTrakt(`https://api.trakt.tv/users/${user}/watched/movies`, headers),
    fetchPaginatedTrakt(
      `https://api.trakt.tv/users/${user}/watched/shows?extended=progress`,
      headers
    ),
  ]);

  const movieIds = new Set();
  const movieKeys = new Set();
  for (const entry of movies) {
    const m = entry?.movie;
    if (m?.ids?.imdb) movieIds.add(m.ids.imdb);
    const key = normalizeTitleKey({ name: m?.title, releaseInfo: m?.year ? String(m.year) : "" });
    if (key) movieKeys.add(key);
  }

  const caughtUpShowIds = new Set();
  const caughtUpShowKeys = new Set();
  for (const entry of shows) {
    const s = entry?.show;
    const progress = entry?.progress;
    const aired = Number(progress?.aired ?? entry?.aired ?? 0);
    const completed = Number(progress?.completed ?? entry?.completed ?? 0);
    const hasNextEpisode = Boolean(progress?.next_episode);

    // Hide series/anime only when caught up (unless user disables caught-up mode)
    const isCaughtUp = !config.hideOnlyCaughtUpSeries || (aired > 0 && completed >= aired && !hasNextEpisode);
    if (!isCaughtUp) continue;

    if (s?.ids?.imdb) caughtUpShowIds.add(s.ids.imdb);
    const key = normalizeTitleKey({ name: s?.title, releaseInfo: s?.year ? String(s.year) : "" });
    if (key) caughtUpShowKeys.add(key);
  }

  return { movieIds, movieKeys, caughtUpShowIds, caughtUpShowKeys };
}

function isHiddenByWatched(meta, requestedType, watchedSets, config) {
  if (!config.hideWatched) return false;
  const key = normalizeTitleKey(meta);

  if (requestedType === "movie") {
    return watchedSets.movieIds.has(meta.id) || (key && watchedSets.movieKeys.has(key));
  }

  // series or anime: only hide if caught up on Trakt
  return (
    watchedSets.caughtUpShowIds.has(meta.id) ||
    (key && watchedSets.caughtUpShowKeys.has(key))
  );
}

function parseYear(meta) {
  const m = String(meta?.releaseInfo || meta?.year || "").match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : 0;
}

function parseRating(meta) {
  const r = Number.parseFloat(String(meta?.imdbRating ?? meta?.rating ?? "0"));
  return Number.isFinite(r) ? r : 0;
}

function sortMetas(metas, sortMode) {
  if (!sortMode || sortMode === "Normal") return metas;
  const copy = [...metas];
  if (sortMode === "Year") {
    copy.sort((a, b) => parseYear(b) - parseYear(a));
  } else if (sortMode === "Rating") {
    copy.sort((a, b) => parseRating(b) - parseRating(a));
  }
  return copy;
}

function mergeRoundRobin(catalogResponses, watchedSets, requestedType, config) {
  const queues = catalogResponses
    .map((res, idx) => ({
      items: Array.isArray(res?.metas) ? res.metas : [],
      weight: Math.max(1, Number(config.weights?.[idx]) || 1),
      cursor: 0,
    }))
    .filter((q) => q.items.length > 0);

  const seenIds = new Set();
  const seenKeys = new Set();
  const metas = [];
  let addedInPass = true;

  while (addedInPass) {
    addedInPass = false;

    for (const q of queues) {
      let slotsLeft = q.weight;

      while (slotsLeft > 0 && q.cursor < q.items.length) {
        const meta = q.items[q.cursor++];
        if (!meta || !meta.id) continue;

        const titleKey = normalizeTitleKey(meta);

        if (config.dedupe) {
          if (seenIds.has(meta.id) || (titleKey && seenKeys.has(titleKey))) {
            continue;
          }
        }

        if (isHiddenByWatched(meta, requestedType, watchedSets, config)) {
          continue;
        }

        seenIds.add(meta.id);
        if (titleKey) seenKeys.add(titleKey);
        metas.push(meta);
        slotsLeft--;
        addedInPass = true;
      }
    }
  }

  return metas;
}

function buildCatalogExtra() {
  return [
    {
      name: "sort",
      isRequired: false,
      options: ["Normal", "Year", "Rating"],
    },
  ];
}

function buildManifest(hasConfig) {
  return {
    id: "org.custom.unifiedcatalog",
    version: "1.2.0",
    name: "Unified Catalogs",
    description:
      "Round-robin merged Movies, TV Shows, and Anime catalogs with Sort options (Normal, Year, Rating), default deduplication, and Trakt caught-up filtering.",
    resources: ["catalog"],
    types: ["movie", "series", "anime"],
    catalogs: [
      { type: "movie", id: "unified-movies", name: "All Movies", extra: buildCatalogExtra() },
      { type: "series", id: "unified-series", name: "All TV Shows", extra: buildCatalogExtra() },
      { type: "anime", id: "unified-anime", name: "All Anime", extra: buildCatalogExtra() },
    ],
    behaviorHints: {
      configurable: true,
      configurationRequired: !hasConfig,
    },
  };
}

function renderConfigurePage(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Unified Catalogs — Configure</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f1f5f9; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.5; }
    label { display: block; font-weight: 600; margin-top: 16px; margin-bottom: 6px; }
    textarea, input[type="text"] { width: 100%; box-sizing: border-box; background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; font-size: 14px; }
    textarea { min-height: 120px; font-family: monospace; }
    .row { display: flex; align-items: center; gap: 10px; margin-top: 14px; }
    button { margin-top: 22px; background: #6366f1; color: #fff; border: none; padding: 12px 18px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 15px; }
    .box { display: none; margin-top: 22px; background: #1e293b; padding: 16px; border-radius: 8px; border: 1px solid #334155; word-break: break-all; }
    a.install { display: inline-block; margin-top: 10px; background: #10b981; color: #052e16; font-weight: 700; padding: 10px 16px; border-radius: 8px; text-decoration: none; }
  </style>
</head>
<body>
  <h1>Unified Catalogs</h1>
  <label for="addons">Addon Manifest URLs (one per line)</label>
  <textarea id="addons" placeholder="https://v3-cinemeta.strem.io/manifest.json&#10;https://anime-kitsu.strem.fun/manifest.json"></textarea>

  <label for="weights">Optional Round-Robin Weights (comma-separated)</label>
  <input type="text" id="weights" placeholder="1,1,1" />

  <div class="row">
    <input type="checkbox" id="dedupe" checked />
    <label for="dedupe" style="margin:0;">Remove duplicate titles (default)</label>
  </div>

  <div class="row">
    <input type="checkbox" id="hideWatched" />
    <label for="hideWatched" style="margin:0;">Hide watched (via Trakt)</label>
  </div>

  <div class="row">
    <input type="checkbox" id="hideOnlyCaughtUpSeries" checked />
    <label for="hideOnlyCaughtUpSeries" style="margin:0;">Series/Anime: only hide when caught up (reappear on new episodes)</label>
  </div>

  <label for="traktUser">Trakt Username</label>
  <input type="text" id="traktUser" />

  <label for="traktClientId">Trakt API Client ID</label>
  <input type="text" id="traktClientId" />

  <button onclick="generate()">Generate Install Link</button>
  <div class="box" id="result">
    <div id="manifestUrl" style="font-family:monospace; color:#38bdf8;"></div>
    <a id="installBtn" class="install" href="#">Install in Stremio</a>
  </div>

  <script>
    function generate() {
      const addons = document.getElementById("addons").value.split(/\\n+/).map(s => s.trim()).filter(Boolean);
      const weights = document.getElementById("weights").value.split(",").map(s => Math.max(1, parseInt(s.trim(), 10) || 1));
      const dedupe = document.getElementById("dedupe").checked;
      const hideWatched = document.getElementById("hideWatched").checked;
      const hideOnlyCaughtUpSeries = document.getElementById("hideOnlyCaughtUpSeries").checked;
      const traktUser = document.getElementById("traktUser").value.trim();
      const traktClientId = document.getElementById("traktClientId").value.trim();

      const cfg = btoa(unescape(encodeURIComponent(JSON.stringify({
        addons, weights, dedupe, hideWatched, hideOnlyCaughtUpSeries, traktUser, traktClientId
      })))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");

      const manifestUrl = "${origin}/" + cfg + "/manifest.json";
      document.getElementById("manifestUrl").textContent = manifestUrl;
      document.getElementById("installBtn").href = manifestUrl.replace(/^https?:\\/\\//, "stremio://");
      document.getElementById("result").style.display = "block";
    }
  </script>
</body>
</html>`;
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" || path === "/configure" || /^\/[^/]+\/configure$/.test(path)) {
      return new Response(renderConfigurePage(url.origin), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/manifest.json") {
      return new Response(JSON.stringify(buildManifest(false)), { headers: CORS_HEADERS });
    }

    if (/^\/[^/]+\/manifest\.json$/.test(path)) {
      return new Response(JSON.stringify(buildManifest(true)), { headers: CORS_HEADERS });
    }

    const catalogMatch = path.match(
      /^\/([^/]+)\/catalog\/([^/]+)\/([^/.]+)(?:\/([^.]+))?\.json$/
    );
    if (catalogMatch) {
      const config = decodeConfig(catalogMatch[1]);
      const requestedType = catalogMatch[2];
      const extraSegment = catalogMatch[4] || "";
      const sortMatch = extraSegment.match(/(?:^|&)sort=([^&]+)/);
      const sortMode = sortMatch ? decodeURIComponent(sortMatch[1]) : "Normal";

      const normalizedAddons = (config.addons || []).map(normalizeManifestUrl);

      const [watchedSets, ...manifests] = await Promise.all([
        getWatchedSets(config),
        ...normalizedAddons.map((m) => fetchJson(m)),
      ]);

      const catalogUrls = [];
      manifests.forEach((manifest, idx) => {
        if (!manifest || !Array.isArray(manifest.catalogs)) return;
        const base = getBaseUrl(normalizedAddons[idx]);

        for (const cat of manifest.catalogs) {
          const isAnimeCat =
            cat.type === "anime" ||
            /anime|kitsu|mal|anilist/i.test(`${cat.id} ${cat.name || ""}`);

          const matches =
            (requestedType === "anime" && isAnimeCat) ||
            (requestedType === "movie" && cat.type === "movie" && !isAnimeCat) ||
            (requestedType === "series" && cat.type === "series" && !isAnimeCat);

          if (matches) {
            catalogUrls.push(`${base}/catalog/${cat.type}/${cat.id}.json`);
          }
        }
      });

      const results = await Promise.all(catalogUrls.map((u) => fetchJson(u)));
      const merged = mergeRoundRobin(results, watchedSets, requestedType, config);
      const metas = sortMetas(merged, sortMode);

      return new Response(JSON.stringify({ metas }), { headers: CORS_HEADERS });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: CORS_HEADERS,
    });
  },
};
