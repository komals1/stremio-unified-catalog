/**
 * Stremio Unified Catalog Merger (Cloudflare Worker)
 * - Round-robin interleaving (with optional per-addon weights)
 * - Default deduplication (ID + normalized title/year fallback)
 * - Manifest sort extra options: Normal, Year, Rating
 * - Trakt Hide Watched: movies hidden if watched; series/anime only hidden when caught up
 * - Persistent /configure UI (URL + localStorage + Client ID default)
 * - /{config}/debug-trakt route for troubleshooting
 */

const DEFAULT_TRAKT_CLIENT_ID = "CpH0zPjhGbxDHTjB7juKf7s0gk1C_tS6e9lKPMi6KEE";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Content-Type": "application/json; charset=utf-8",
};

function buildTraktHeaders(clientId) {
  return {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": "StremioUnifiedCatalog/1.3 (Cloudflare Worker)",
    "trakt-api-version": "2",
    "trakt-api-key": (clientId || DEFAULT_TRAKT_CLIENT_ID).trim(),
  };
}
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
      traktClientId:
        typeof parsed.traktClientId === "string" && parsed.traktClientId.trim()
          ? parsed.traktClientId.trim()
          : DEFAULT_TRAKT_CLIENT_ID,
    };
  } catch {
    return {
      addons: [],
      weights: [],
      dedupe: true,
      hideWatched: false,
      hideOnlyCaughtUpSeries: true,
      traktUser: "",
      traktClientId: DEFAULT_TRAKT_CLIENT_ID,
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

function normalizeId(rawId) {
  if (!rawId) return "";
  return String(rawId).trim().toLowerCase().replace(/^imdb:/, "");
}

function normalizeTitleKey(meta) {
  const title = (meta?.name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const yearMatch = String(meta?.releaseInfo || meta?.year || "").match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? yearMatch[0] : "";
  return title ? `${title}::${year}` : "";
}

async function fetchJsonWithHeaders(url, headers = {}, cacheTtl = 120) {
  try {
    const res = await fetch(url, { headers, cf: { cacheTtl } });
    if (!res.ok) return { data: null, headers: res.headers, status: res.status };
    const data = await res.json();
    return { data, headers: res.headers, status: res.status };
  } catch {
    return { data: null, headers: new Headers(), status: 0 };
  }
}

async function fetchJson(url, headers = {}, cacheTtl = 120) {
  const { data } = await fetchJsonWithHeaders(url, headers, cacheTtl);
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
      headers,
      60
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
    const imdb = normalizeId(m?.ids?.imdb);
    if (imdb) movieIds.add(imdb);
    const key = normalizeTitleKey({
      name: m?.title,
      releaseInfo: m?.year ? String(m.year) : "",
    });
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

    const isCaughtUp =
      !config.hideOnlyCaughtUpSeries ||
      (aired > 0 && completed >= aired && !hasNextEpisode);
    if (!isCaughtUp) continue;

    const imdb = normalizeId(s?.ids?.imdb);
    if (imdb) caughtUpShowIds.add(imdb);
    const key = normalizeTitleKey({
      name: s?.title,
      releaseInfo: s?.year ? String(s.year) : "",
    });
    if (key) caughtUpShowKeys.add(key);
  }

  return { movieIds, movieKeys, caughtUpShowIds, caughtUpShowKeys };
}

function getCandidateIds(meta) {
  const ids = new Set();
  const primary = normalizeId(meta?.id);
  if (primary) ids.add(primary);
  const imdbId = normalizeId(meta?.imdb_id);
  if (imdbId) ids.add(imdbId);
  return ids;
}

function isHiddenByWatched(meta, requestedType, watchedSets, config) {
  if (!config.hideWatched) return false;
  const key = normalizeTitleKey(meta);
  const candidateIds = getCandidateIds(meta);

  if (requestedType === "movie") {
    for (const id of candidateIds) {
      if (watchedSets.movieIds.has(id)) return true;
    }
    return Boolean(key && watchedSets.movieKeys.has(key));
  }

  for (const id of candidateIds) {
    if (watchedSets.caughtUpShowIds.has(id)) return true;
  }
  return Boolean(key && watchedSets.caughtUpShowKeys.has(key));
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
        const candidateIds = getCandidateIds(meta);

        if (config.dedupe) {
          let dup = titleKey && seenKeys.has(titleKey);
          if (!dup) {
            for (const id of candidateIds) {
              if (seenIds.has(id)) {
                dup = true;
                break;
              }
            }
          }
          if (dup) continue;
        }

        if (isHiddenByWatched(meta, requestedType, watchedSets, config)) {
          continue;
        }

        for (const id of candidateIds) seenIds.add(id);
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
    version: "1.3.0",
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
  const defaultClientId = DEFAULT_TRAKT_CLIENT_ID;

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
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 22px; }
    button { background: #6366f1; color: #fff; border: none; padding: 12px 18px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 15px; }
    button.secondary { background: #334155; }
    .box { display: none; margin-top: 22px; background: #1e293b; padding: 16px; border-radius: 8px; border: 1px solid #334155; word-break: break-all; }
    a.install { display: inline-block; margin-top: 10px; background: #10b981; color: #052e16; font-weight: 700; padding: 10px 16px; border-radius: 8px; text-decoration: none; }
    .status { margin-top: 10px; color: #38bdf8; font-size: 14px; }
  </style>
</head>
<body>
  <h1>Unified Catalogs</h1>

  <label for="existingUrl">Load from Existing Manifest URL (optional)</label>
  <div style="display:flex; gap:8px;">
    <input type="text" id="existingUrl" placeholder="${origin}/<config>/manifest.json" />
    <button type="button" class="secondary" style="margin:0; white-space:nowrap;" onclick="loadFromInput()">Load</button>
  </div>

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
  <input type="text" id="traktClientId" value="${defaultClientId}" />

  <div class="actions">
    <button type="button" onclick="generate()">Generate &amp; Save Install Link</button>
    <button type="button" class="secondary" onclick="clearSaved()">Clear Saved Draft</button>
  </div>
  <div class="status" id="status"></div>

  <div class="box" id="result">
    <div id="manifestUrl" style="font-family:monospace; color:#38bdf8;"></div>
    <a id="installBtn" class="install" href="#">Install in Stremio</a>
  </div>

  <script>
    const STORAGE_KEY = "stremio_unified_catalog_cfg_v1";
    const FALLBACK_CLIENT_ID = "${defaultClientId}";

    function decodeCfg(b64url) {
      const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(decodeURIComponent(escape(atob(padded))));
    }

    function encodeCfg(obj) {
      return btoa(unescape(encodeURIComponent(JSON.stringify(obj))))
        .replace(/\\+/g, "-")
        .replace(/\\//g, "_")
        .replace(/=+$/, "");
    }

    function applyConfig(cfg, statusMsg) {
      if (!cfg || typeof cfg !== "object") return;
      document.getElementById("addons").value = Array.isArray(cfg.addons) ? cfg.addons.join("\\n") : "";
      document.getElementById("weights").value = Array.isArray(cfg.weights) ? cfg.weights.join(",") : "";
      document.getElementById("dedupe").checked = cfg.dedupe !== false;
      document.getElementById("hideWatched").checked = Boolean(cfg.hideWatched);
      document.getElementById("hideOnlyCaughtUpSeries").checked = cfg.hideOnlyCaughtUpSeries !== false;
      document.getElementById("traktUser").value = cfg.traktUser || "";
      document.getElementById("traktClientId").value = cfg.traktClientId || FALLBACK_CLIENT_ID;
      if (statusMsg) document.getElementById("status").textContent = statusMsg;
    }

    function loadFromInput() {
      const raw = document.getElementById("existingUrl").value.trim();
      const match = raw.match(/\\/([^/]+)\\/(?:manifest\\.json|configure)/);
      if (!match) {
        document.getElementById("status").textContent = "Could not find a config segment in that URL.";
        return;
      }
      try {
        const cfg = decodeCfg(match[1]);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
        applyConfig(cfg, "Loaded settings from manifest URL.");
      } catch {
        document.getElementById("status").textContent = "Invalid config segment in URL.";
      }
    }

    function generate() {
      const addons = document.getElementById("addons").value.split(/\\n+/).map(s => s.trim()).filter(Boolean);
      const weights = document.getElementById("weights").value.split(",").map(s => Math.max(1, parseInt(s.trim(), 10) || 1));
      const dedupe = document.getElementById("dedupe").checked;
      const hideWatched = document.getElementById("hideWatched").checked;
      const hideOnlyCaughtUpSeries = document.getElementById("hideOnlyCaughtUpSeries").checked;
      const traktUser = document.getElementById("traktUser").value.trim();
      const traktClientId = document.getElementById("traktClientId").value.trim() || FALLBACK_CLIENT_ID;

      const cfg = { addons, weights, dedupe, hideWatched, hideOnlyCaughtUpSeries, traktUser, traktClientId };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));

      const encoded = encodeCfg(cfg);
      const manifestUrl = "${origin}/" + encoded + "/manifest.json";
      document.getElementById("manifestUrl").textContent = manifestUrl;
      document.getElementById("installBtn").href = manifestUrl.replace(/^https?:\\/\\//, "stremio://");
      document.getElementById("result").style.display = "block";
      document.getElementById("status").textContent = "Saved locally and generated install link.";
    }

    function clearSaved() {
      localStorage.removeItem(STORAGE_KEY);
      applyConfig({ addons: [], weights: [], dedupe: true, hideWatched: false, hideOnlyCaughtUpSeries: true, traktUser: "", traktClientId: FALLBACK_CLIENT_ID }, "Cleared saved browser draft.");
    }

    (function init() {
      const pathMatch = window.location.pathname.match(/^\\/([^/]+)\\/configure$/);
      if (pathMatch && pathMatch[1] !== "configure") {
        try {
          const cfg = decodeCfg(pathMatch[1]);
          localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
          applyConfig(cfg, "Loaded settings from URL.");
          return;
        } catch {}
      }
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        try {
          applyConfig(JSON.parse(saved), "Restored last saved browser draft.");
        } catch {}
      }
    })();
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

    const debugMatch = path.match(/^\/([^/]+)\/debug-trakt$/);
    if (debugMatch) {
      const config = decodeConfig(debugMatch[1]);
      const headers = {
        "Content-Type": "application/json",
        "trakt-api-version": "2",
        "trakt-api-key": config.traktClientId,
      };
      const user = encodeURIComponent(config.traktUser.trim());
      const res = await fetch(
        `https://api.trakt.tv/users/${user}/watched/movies?page=1&limit=10`,
        { headers, cf: { cacheTtl: 0 } }
      );
      const text = await res.text();
      return new Response(
        JSON.stringify(
          {
            status: res.status,
            hideWatched: config.hideWatched,
            traktUser: config.traktUser,
            hasClientId: Boolean(config.traktClientId),
            sample: text.slice(0, 600),
          },
          null,
          2
        ),
        { headers: CORS_HEADERS }
      );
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
        ...normalizedAddons.map((m) => fetchJson(m, {}, 300)),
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

      const results = await Promise.all(catalogUrls.map((u) => fetchJson(u, {}, 120)));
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
