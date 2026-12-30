/**
 * Stremio Unified Catalog Merger + Hide Watched (Cloudflare Worker)
 * Zero dependencies. Deploy directly to Cloudflare Workers free tier.
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Content-Type": "application/json; charset=utf-8",
};

function encodeConfig(obj) {
  return btoa(unescape(encodeURIComponent(JSON.stringify(obj))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeConfig(str) {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(padded))));
  } catch {
    return { addons: [], traktUser: "", traktClientId: "", hideWatched: false };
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

async function fetchJson(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, cf: { cacheTtl: 300 } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getWatchedIds(config) {
  const watched = new Set();
  if (!config.hideWatched || !config.traktUser || !config.traktClientId) {
    return watched;
  }
  const headers = {
    "Content-Type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": config.traktClientId.trim(),
  };
  const user = encodeURIComponent(config.traktUser.trim());

  const [movies, shows] = await Promise.all([
    fetchJson(`https://api.trakt.tv/users/${user}/watched/movies`, headers),
    fetchJson(`https://api.trakt.tv/users/${user}/watched/shows`, headers),
  ]);

  if (Array.isArray(movies)) {
    for (const item of movies) {
      if (item?.movie?.ids?.imdb) watched.add(item.movie.ids.imdb);
    }
  }
  if (Array.isArray(shows)) {
    for (const item of shows) {
      if (item?.show?.ids?.imdb) watched.add(item.show.ids.imdb);
    }
  }
  return watched;
}

function buildManifest(hasConfig) {
  return {
    id: "org.custom.unifiedcatalog",
    version: "1.0.0",
    name: "Unified Catalogs",
    description:
      "Combines multiple Stremio catalog addons into unified Movies, TV Shows, and Anime catalogs with optional Trakt Hide Watched.",
    resources: ["catalog"],
    types: ["movie", "series", "anime"],
    catalogs: [
      { type: "movie", id: "unified-movies", name: "All Movies" },
      { type: "series", id: "unified-series", name: "All TV Shows" },
      { type: "anime", id: "unified-anime", name: "All Anime" },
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
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f1f5f9; max-width: 680px; margin: 40px auto; padding: 0 20px; line-height: 1.5; }
    h1 { margin-bottom: 6px; }
    p.sub { color: #94a3b8; margin-top: 0; }
    label { display: block; font-weight: 600; margin-top: 18px; margin-bottom: 6px; }
    textarea, input[type="text"] { width: 100%; box-sizing: border-box; background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; font-size: 14px; }
    textarea { min-height: 120px; font-family: monospace; }
    .row { display: flex; align-items: center; gap: 10px; margin-top: 16px; }
    button { margin-top: 22px; background: #6366f1; color: #fff; border: none; padding: 12px 18px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 15px; }
    button:hover { background: #4f46e5; }
    .box { display: none; margin-top: 22px; background: #1e293b; padding: 16px; border-radius: 8px; border: 1px solid #334155; word-break: break-all; }
    a.install { display: inline-block; margin-top: 10px; background: #10b981; color: #052e16; font-weight: 700; padding: 10px 16px; border-radius: 8px; text-decoration: none; }
  </style>
</head>
<body>
  <h1>Unified Catalogs</h1>
  <p class="sub">Paste your Stremio catalog addon manifest URLs (one per line) to merge them into All Movies, All TV Shows, and All Anime.</p>

  <label for="addons">Addon Manifest URLs (one per line)</label>
  <textarea id="addons" placeholder="https://v3-cinemeta.strem.io/manifest.json&#10;https://anime-kitsu.strem.fun/manifest.json"></textarea>

  <div class="row">
    <input type="checkbox" id="hideWatched" />
    <label for="hideWatched" style="margin:0;">Hide watched Movies &amp; Shows (via Trakt)</label>
  </div>

  <label for="traktUser">Trakt Username (optional, for Hide Watched)</label>
  <input type="text" id="traktUser" placeholder="your_trakt_username" />

  <label for="traktClientId">Trakt API Client ID (optional, from trakt.tv/oauth/applications)</label>
  <input type="text" id="traktClientId" placeholder="Paste your Trakt Client ID" />

  <button onclick="generate()">Generate Install Link</button>

  <div class="box" id="result">
    <strong>Your Stremio Manifest URL:</strong>
    <div id="manifestUrl" style="margin-top:6px; font-family:monospace; color:#38bdf8;"></div>
    <a id="installBtn" class="install" href="#">Install in Stremio</a>
  </div>

  <script>
    function generate() {
      const addons = document.getElementById("addons").value
        .split(/\\n+/)
        .map(s => s.trim())
        .filter(Boolean);
      const hideWatched = document.getElementById("hideWatched").checked;
      const traktUser = document.getElementById("traktUser").value.trim();
      const traktClientId = document.getElementById("traktClientId").value.trim();

      const cfg = btoa(unescape(encodeURIComponent(JSON.stringify({
        addons, hideWatched, traktUser, traktClientId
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

    // Landing & configuration page
    if (path === "/" || path === "/configure" || /^\/[^/]+\/configure$/.test(path)) {
      return new Response(renderConfigurePage(url.origin), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Default unconfigured manifest
    if (path === "/manifest.json") {
      return new Response(JSON.stringify(buildManifest(false)), {
        headers: CORS_HEADERS,
      });
    }

    // Configured manifest: /{config}/manifest.json
    const manifestMatch = path.match(/^\/([^/]+)\/manifest\.json$/);
    if (manifestMatch) {
      return new Response(JSON.stringify(buildManifest(true)), {
        headers: CORS_HEADERS,
      });
    }

    // Configured catalog: /{config}/catalog/{type}/{id}.json
    const catalogMatch = path.match(/^\/([^/]+)\/catalog\/([^/]+)\/([^/.]+)(?:\/[^.]+)?\.json$/);
    if (catalogMatch) {
      const config = decodeConfig(catalogMatch[1]);
      const requestedType = catalogMatch[2];
      const normalizedAddons = (config.addons || []).map(normalizeManifestUrl);

      const [watchedIds, ...manifests] = await Promise.all([
        getWatchedIds(config),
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
      const seen = new Set();
      const metas = [];

      for (const res of results) {
        if (!res || !Array.isArray(res.metas)) continue;
        for (const meta of res.metas) {
          if (!meta || !meta.id) continue;
          if (seen.has(meta.id)) continue;
          if (watchedIds.has(meta.id)) continue;
          seen.add(meta.id);
          metas.push(meta);
        }
      }

      return new Response(JSON.stringify({ metas }), { headers: CORS_HEADERS });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: CORS_HEADERS,
    });
  },
};
