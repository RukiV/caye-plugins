const CATALOG_PROVIDER = "v.batcaveplugin:catalog";
const SOURCE_PROVIDER = "v.batcaveplugin:source";
const ACQUISITION_PROVIDER = "v.batcaveplugin:downloads";
const TOOLS_PROVIDER = "v.batcaveplugin:tools";
const LOGIN_ACTION = "v.batcaveplugin:login";
const CHECK_ACTION = "v.batcaveplugin:check";
const DEFAULT_BASE = "https://batcave.biz";
const ISSUE_KIND = "caye.manga:chapter";
const CHAPTER_KIND = "caye.manga:chapter";
const SEARCH_PATH = "/?do=search&subaction=search&story=";
const CATEGORY_PATH = "/ComicList/g=";
const READER_PATH = "/reader/";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
const CACHE_TTL = 900;
const ACQ_METHODS = ["acquisition.find", "acquisition.resolve"];
const SOURCE_METHODS = ["source.search", "source.read", "source.list", "source.find", "source.resolve"];

function baseUrl(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var raw = cfg.siteUrl || shared.siteUrl || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, "");
}

function firstFilter(filters, key) {
  var v = filters && filters[key];
  if (Array.isArray(v)) return v.length ? String(v[0]) : "";
  return v ? String(v) : "";
}

const NAMED_ENTITIES = {
  amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: " ",
  ndash: "-", mdash: "-", hellip: "...", lsquo: "'", rsquo: "'",
  ldquo: "\"", rdquo: "\"", deg: "°", reg: "®", copy: "©",
  trade: "™", middot: "·", bull: "•", times: "×", divide: "÷",
  eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", ouml: "ö",
  uuml: "ü", auml: "ä", aring: "å", oacute: "ó", iacute: "í", ntilde: "ñ"
};

function decodeEntities(value) {
  return String(value || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, function (all, ent) {
    if (ent.charAt(0) === "#") {
      var code = ent.charAt(1) === "x" || ent.charAt(1) === "X"
        ? parseInt(ent.slice(2), 16)
        : parseInt(ent.slice(1), 10);
      if (!isFinite(code) || code <= 0) return " ";
      try { return String.fromCodePoint(code); } catch (e) { return all; }
    }
    var key = ent.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : all;
  });
}

function sanitizeFileName(name) {
  return String(name || "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 180);
}

function safePathPart(name) {
  return sanitizeFileName(name).replace(/\.+$/g, "").slice(0, 100);
}

function futureIso(minutes) {
  return new Date(Date.now() + (minutes || 15) * 60 * 1000).toISOString();
}

function shortHash(str) {
  var h1 = 0x811c9dc5;
  var h2 = 0x01000193;
  for (var i = 0; i < str.length; i++) {
    h1 ^= str.charCodeAt(i);
    h1 = (h1 * 16777619) >>> 0;
    h2 = ((h2 ^ str.charCodeAt(i)) * 2246822519) >>> 0;
  }
  return h1.toString(16) + h2.toString(16);
}

function cacheGetJson(key) {
  try {
    var v = caye.cache.get({ key: key });
    if (v && v.kind === "text") return JSON.parse(v.text || "{}");
  } catch (e) {}
  return null;
}

function cacheSetJson(key, data, ttlSeconds) {
  try {
    var s = JSON.stringify(data || {});
    if (s.length > 600000) return Promise.resolve();
    return caye.cache.set({ key: key, value: { kind: "text", text: s }, ttlSeconds: ttlSeconds });
  } catch (e) {}
  return Promise.resolve();
}

function cleanHttpUrl(url) {
  var u = String(url || "");
  if (u.indexOf("http://") === 0 || u.indexOf("https://") === 0) return u;
  return "";
}

function absoluteUrl(base, url) {
  var u = String(url || "");
  if (u.indexOf("http://") === 0 || u.indexOf("https://") === 0) return u;
  if (u.indexOf("//") === 0) return "https:" + u;
  return String(base || "").replace(/\/+$/, "") + "/" + u.replace(/^\/+/, "");
}

async function optionIdFor(fmt, trackId) {
  var plain = fmt + ":" + trackId;
  if (plain.length <= 200) return plain;
  var id = "bc" + shortHash(plain) + shortHash(plain.slice(7));
  await cacheSetJson("optid:" + id, { fmt: fmt, nativeId: trackId }, 604800);
  return id;
}

function sourceRefFor(type, nativeId) {
  return { providerId: SOURCE_PROVIDER, type: type, nativeId: nativeId };
}

function sourceSkeleton(format, expiresAt) {
  return {
    id: format,
    capabilities: ["pages"],
    origin: "http",
    expiresAt: expiresAt,
    tracks: [{ id: "image", kind: "image", language: "und", codec: format, label: format === "cbz" ? "CBZ" : "Reader" }],
    ranges: [],
    container: format,
    choices: { quality: format }
  };
}

async function parseOptionId(optionId) {
  var s = String(optionId || "");
  if (s.indexOf("bc") === 0) {
    var hit = await cacheGetJson("optid:" + s);
    if (hit && hit.nativeId) return hit;
  }
  var m = s.match(/\/(\d{5,})-([a-z0-9-]+)\.html$/i);
  if (m) return { kind: "issue", issueId: m[1], slug: m[2] };
  if (s.indexOf("img:") === 0) {
    return { kind: "image", url: s.slice(4) };
  }
  return null;
}

function buildDirectOption(params) {
  var fmt = params.fmt;
  var url = params.url;
  var opt = {
    id: params.id,
    name: params.name,
    kind: "direct",
    uri: url,
    files: [{
      id: "0",
      name: params.fileName,
      path: params.folder ? params.folder + "/" + params.fileName : params.fileName,
      itemIds: params.itemIds || []
    }],
    facts: params.facts || [],
    availability: "available",
    eligible: true,
    reasons: [],
    confirmed: Boolean(params.confirmed),
    best: Boolean(params.best),
    group: params.group || "",
    pageUrl: params.pageUrl
  };
  if (params.size > 0 && isFinite(params.size)) {
    opt.size = Math.round(params.size);
    opt.files[0].size = opt.size;
  }
  return opt;
}

// Challenge detection
function isChallenge(res, body) {
  if (!res) return false;
  var mitigated = "";
  if (res.headers) {
    var keys = Object.keys(res.headers);
    for (var i = 0; i < keys.length; i++) {
      if (String(keys[i]).toLowerCase() === "cf-mitigated") {
        mitigated = String(res.headers[keys[i]] || "").toLowerCase();
      }
    }
  }
  if (mitigated && mitigated !== "none") return true;
  var lower = String(body || "").toLowerCase();
  if (lower.indexOf("<title>just a moment...</title>") !== -1) return true;
  if (lower.indexOf("challenges.cloudflare.com") !== -1) return true;
  if (lower.indexOf("cf-browser-verification") !== -1) return true;
  if (lower.indexOf("attention required! | cloudflare") !== -1) return true;
  if (lower.indexOf("ddos-guard") !== -1) return true;
  var status = (res && res.status) || 0;
  if ((status === 403 || status === 503) && (lower.indexOf("just a moment") !== -1 || lower.indexOf("enable javascript and cookies to continue") !== -1)) return true;
  return false;
}

function makeChallengeError(url) {
  return {
    code: "challenge",
    url: url,
    message: "Batcave.biz asks you to confirm you are a person. Log in to Batcave in the opened window, then close it to save your session."
  };
}

async function fetchPage(context, url) {
  var res;
  try {
    res = await caye.http({ url: url, headers: HEADERS, timeoutMs: 15000 });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Could not reach Batcave: " + String(err.message || e) };
  }
  var status = (res && res.status) || 0;
  var body = String((res && res.body) || "");
  var finalUrl = String((res && res.url) || url);
  if (isChallenge(res, body)) throw makeChallengeError(finalUrl || url);
  if (status === 404) {
    return { status: 404, body: body, finalUrl: finalUrl, url: url, notFound: true };
  }
  if (status >= 500 || status === 403 || status === 503 || status === 0) {
    throw { code: "unavailable", message: "Batcave returned HTTP " + String(status || "error") + "." };
  }
  return { status: status, body: body, finalUrl: finalUrl, url: url };
}

// --- Comic page parsing ---
// Batcave comic page structure (DLE-based):
// <h1>Title</h1>
// <div class="full-story">description</div>
// <img src="cover.jpg" ...>
// Chapter list: <a href="/reader/<id>/...">Chapter N</a>

function parseComicPage(html, base) {
  var body = String(html || "");
  var out = {
    issueId: "",
    title: "",
    description: "",
    coverUrl: "",
    year: 0,
    chapters: [],
    pageUrl: ""
  };

  // Extract issue ID from canonical URL or body
  var idM = body.match(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']*)["']/i);
  if (idM) {
    var m2 = idM[1].match(/\/(\d{5,})-([a-z0-9-]+)\.html$/i);
    if (m2) out.issueId = m2[1];
  }
  if (!out.issueId) {
    var m3 = body.match(/\/(\d{5,})-([a-z0-9-]+)\.html/i);
    if (m3) out.issueId = m3[1];
  }

  // Title from h1
  var h1M = body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1M) {
    out.title = decodeEntities(h1M[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  }

  // Cover image - look for og:image or first img in content
  var ogM = body.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']*)["']/i);
  if (ogM) {
    out.coverUrl = absoluteUrl(base, ogM[1]);
  } else {
    var imgM = body.match(/<img[^>]+src=["']([^"']+\.(?:jpg|jpeg|png|webp|gif))["'][^>]*>/i);
    if (imgM) out.coverUrl = absoluteUrl(base, imgM[1]);
  }

  // Description from full-story or meta description
  var descM = body.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i);
  if (descM) {
    out.description = decodeEntities(descM[1]).trim();
  }

  // Year from page
  var yearM = body.match(/(\b19\d{2}\b|\b20\d{2}\b)/);
  if (yearM) out.year = parseInt(yearM[1], 10);

  // Chapter links - look for reader links
  var chapRe = /href=["']([^"']*\/reader\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var chapMatch;
  while ((chapMatch = chapRe.exec(body)) !== null) {
    var href = chapMatch[1];
    var chapName = decodeEntities(chapMatch[2].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    var chapIdM = href.match(/\/reader\/(\d+)/i);
    if (chapIdM) {
      out.chapters.push({
        chapterId: chapIdM[1],
        name: chapName || "Chapter",
        url: absoluteUrl(base, href)
      });
    }
  }

  return out;
}

// --- Search results parsing ---
// DLE search results: rows with comic links
function parseSearchResults(html, base) {
  var out = [];
  var body = String(html || "");

  // Find comic links: /<id>-<slug>.html
  var linkRe = /href=["']([^"']*\/\d{5,}-[a-z0-9-]+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var match;
  var seen = {};
  while ((match = linkRe.exec(body)) !== null) {
    var href = match[1];
    var title = decodeEntities(match[2].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    var idM = href.match(/\/(\d{5,})-([a-z0-9-]+)\.html$/i);
    if (!idM || seen[idM[1]]) continue;
    seen[idM[1]] = true;

    // Look for cover image near this link
    var start = Math.max(0, match.index - 2000);
    var end = Math.min(body.length, match.index + 2000);
    var window = body.slice(start, end);
    var imgM = window.match(/<img[^>]+src=["']([^"']+\.(?:jpg|jpeg|png|webp|gif))["'][^>]*>/i);
    var coverUrl = imgM ? absoluteUrl(base, imgM[1]) : "";

    out.push({
      issueId: idM[1],
      slug: idM[2],
      title: title || "Untitled",
      coverUrl: coverUrl,
      url: absoluteUrl(base, href)
    });
  }
  return out;
}

// --- Category/browse parsing ---
function parseCategoryResults(html, base) {
  return parseSearchResults(html, base);
}

// --- Reader page parsing ---
// Reader page contains image URLs for each page
function parseReaderPage(html, base) {
  var body = String(html || "");
  var out = { images: [], title: "", issueId: "" };

  // Issue ID from reader URL or body
  var idM = body.match(/\/reader\/(\d+)/i);
  if (idM) out.issueId = idM[1];

  // Image URLs - look for img tags with page images
  var imgRe = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  var imgMatch;
  while ((imgMatch = imgRe.exec(body)) !== null) {
    var src = imgMatch[1];
    // Filter out small icons, logos, etc.
    if (/\.(jpg|jpeg|png|webp)$/i.test(src)) {
      out.images.push(absoluteUrl(base, src));
    }
  }

  return out;
}

// --- Providers ---

async function searchComics(context, text) {
  var base = baseUrl(context);
  var url = base + SEARCH_PATH + encodeURIComponent(text);
  var page = await fetchPage(context, url);
  return parseSearchResults(page.body || "", base);
}

async function browseCategory(context, categoryId) {
  var base = baseUrl(context);
  var url = base + CATEGORY_PATH + categoryId + "/";
  var page = await fetchPage(context, url);
  return parseCategoryResults(page.body || "", base);
}

async function fetchComic(context, issueId) {
  var base = baseUrl(context);
  var url = base + "/" + issueId + "-unknown.html";
  // Try to find the real URL from search if we only have ID
  var page = await fetchPage(context, url);
  if (page.notFound) {
    // Search for it
    var results = await searchComics(context, issueId);
    for (var i = 0; i < results.length; i++) {
      if (results[i].issueId === issueId) {
        page = await fetchPage(context, results[i].url);
        break;
      }
    }
  }
  return parseComicPage(page.body || "", base);
}

// Catalog provider

async function catalogSpec(context) {
  return {
    methods: ["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"],
    kinds: [ISSUE_KIND],
    feeds: [
      { id: "recent", "name": "Recently added", kindIds: [ISSUE_KIND] },
      { id: "categories", "name": "Categories", kindIds: [ISSUE_KIND] }
    ],
    filters: [
      { key: "year" },
      { key: "sort", values: [
        { id: "relevance", label: "Relevance" },
        { id: "name", label: "Name" },
        { id: "year", label: "Year" }
      ] }
    ],
    connectionScopes: ["server"]
  };
}

async function catalogFind(context, query) {
  query = query || {};
  var text = query.text ? String(query.text).trim() : "";
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 0;
  var cursor = query.cursor ? String(query.cursor) : "0";
  var offset = parseInt(cursor, 10) || 0;

  if (!text) {
    // Browse recent - use category page 1 as fallback
    try {
      var results = await browseCategory(context, "1");
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { items: [], nextCursor: "", state: "partial" };
    }
    var items = results.slice(offset, offset + (limit || 50)).map(function (r) {
      return buildItem(r);
    });
    var nextCursor = results.length > offset + (limit || 50) ? String(offset + (limit || 50)) : "";
    return { items: items, nextCursor: nextCursor, state: "complete" };
  }

  var results = [];
  try {
    results = await searchComics(context, text);
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "partial" };
  }

  var items = results.slice(offset, offset + (limit || 50)).map(function (r) {
    return buildItem(r);
  });
  var nextCursor = results.length > offset + (limit || 50) ? String(offset + (limit || 50)) : "";
  return { items: items, nextCursor: nextCursor, state: "complete" };
}

function buildItem(comic) {
  var fields = {};
  fields["caye.manga:chapter"] = { kind: "text", text: comic.issueId };
  fields["caye.manga:title"] = { kind: "text", text: comic.title };
  if (comic.year) fields["caye.manga:year"] = { kind: "number", number: comic.year };
  if (comic.description) fields["caye.manga:description"] = { kind: "text", text: comic.description };
  if (comic.coverUrl) fields["caye.manga:coverUrl"] = { kind: "text", text: comic.coverUrl };

  var artwork = [];
  if (comic.coverUrl) {
    artwork.push({ role: "cover", mediaType: "image/jpeg", url: comic.coverUrl });
  }

  return {
    ref: {
      providerId: CATALOG_PROVIDER,
      type: "issue",
      nativeId: comic.issueId
    },
    kindId: ISSUE_KIND,
    name: comic.title,
    fields: fields,
    artwork: artwork.length ? artwork : undefined,
    childCount: comic.chapters ? comic.chapters.length : 0
  };
}

async function catalogRead(context, input) {
  input = input || {};
  var ref = input.ref || {};
  var nativeId = ref.nativeId || "";
  var details = input.details || [];

  if (!nativeId) {
    return {
      ref: { providerId: CATALOG_PROVIDER, type: "issue", nativeId: "unknown" },
      kindId: ISSUE_KIND,
      name: "Unknown Issue",
      fields: {},
      childCount: 0
    };
  }

  try {
    var comic = await fetchComic(context, nativeId);
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return {
      ref: { providerId: CATALOG_PROVIDER, type: "issue", nativeId: nativeId },
      kindId: ISSUE_KIND,
      name: "Unknown Issue",
      fields: {},
      childCount: 0
    };
  }

  var fields = {};
  fields["caye.manga:chapter"] = { kind: "text", text: comic.issueId };
  fields["caye.manga:title"] = { kind: "text", text: comic.title };
  if (comic.year) fields["caye.manga:year"] = { kind: "number", number: comic.year };
  if (comic.description) fields["caye.manga:description"] = { kind: "text", text: comic.description };
  if (comic.coverUrl) fields["caye.manga:coverUrl"] = { kind: "text", text: comic.coverUrl };

  var artwork = [];
  if (comic.coverUrl) {
    artwork.push({ role: "cover", mediaType: "image/jpeg", url: comic.coverUrl });
  }

  var children = [];
  if (details.indexOf("children") !== -1 && comic.chapters) {
    children = comic.chapters.map(function (c, idx) {
      return {
        ref: {
          providerId: CATALOG_PROVIDER,
          type: "chapter",
          nativeId: c.chapterId
        },
        kindId: CHAPTER_KIND,
        name: c.name,
        fields: {
          "caye.manga:chapter": { kind: "text", text: c.chapterId },
          "caye.manga:chapterUrl": { kind: "text", text: c.url }
        }
      };
    });
  }

  return {
    ref: { providerId: CATALOG_PROVIDER, type: "issue", nativeId: comic.issueId },
    kindId: ISSUE_KIND,
    name: comic.title,
    fields: fields,
    artwork: artwork.length ? artwork : undefined,
    children: children,
    childCount: comic.chapters ? comic.chapters.length : 0
  };
}

async function catalogBrowse(context, query) {
  query = query || {};
  var feed = query.feed || "recent";
  var cursor = query.cursor ? String(query.cursor) : "0";
  var offset = parseInt(cursor, 10) || 0;
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 50;

  if (feed === "recent") {
    try {
      var results = await browseCategory(context, "1");
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { items: [], nextCursor: "", state: "partial" };
    }
  } else if (feed === "categories") {
    try {
      var results = await browseCategory(context, query.categoryId || "1");
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { items: [], nextCursor: "", state: "partial" };
    }
  } else {
    return { items: [], nextCursor: "", state: "complete" };
  }

  var items = results.slice(offset, offset + limit).map(function (r) {
    return buildItem(r);
  });
  var nextCursor = results.length > offset + limit ? String(offset + limit) : "";
  return { items: items, nextCursor: nextCursor, state: "complete" };
}

// Downloads provider

async function acquisitionFind(context, query) {
  query = query || {};
  var text = query.text ? String(query.text).trim() : "";
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 0;

  if (!text) {
    if (query.itemId) {
      var info = null;
      try {
        info = await caye.request("getItem", { path: { itemId: String(query.itemId) } });
      } catch (e) {}
      var title = (info && (info.title || info.name)) || "";
      if (title) text = title;
    }
    if (!text) return { items: [], state: "complete" };
  }

  var results = [];
  try {
    results = await searchComics(context, text);
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], state: "partial" };
  }

  var confirmed = Boolean(query.itemId);
  var opts = [];
  var seen = {};
  for (var i = 0; i < results.length && (!limit || opts.length < limit); i++) {
    var r = results[i];
    var id = await optionIdFor("issue", r.issueId);
    if (seen[id]) continue;
    seen[id] = true;

    opts.push(buildDirectOption({
      id: id,
      name: sanitizeFileName(r.title + " [CBZ]"),
      fmt: "cbz",
      url: r.url,
      trackId: r.issueId,
      fileName: sanitizeFileName(r.title) + ".cbz",
      folder: safePathPart(r.title),
      size: 0,
      group: "batcave",
      pageUrl: r.url,
      itemIds: query && query.itemId ? [query.itemId] : [],
      best: false,
      confirmed: confirmed
    }));
  }

  var deduped = [];
  var seen2 = {};
  for (var i = 0; i < opts.length; i++) {
    var id = opts[i].id;
    if (!seen2[id]) { seen2[id] = true; deduped.push(opts[i]); }
  }

  return { items: deduped, state: deduped.length ? "complete" : "partial" };
}

async function acquisitionResolve(context, input) {
  input = input || {};
  var optionId = input.optionId || "";

  if (!optionId) {
    var outId = await optionIdFor("issue", "unknown");
    return buildDirectOption({
      id: outId,
      name: sanitizeFileName("Batcave comic [CBZ]"),
      fmt: "cbz",
      url: "https://batcave.biz/",
      trackId: "",
      fileName: "batcave-comic.cbz",
      folder: "",
      size: 0,
      group: "batcave",
      pageUrl: "",
      itemIds: [],
      best: true,
      confirmed: false
    });
  }

  var outId = optionId && optionId.length <= 200 ? String(optionId) : null;
  var parsed = await parseOptionId(optionId);
  var base = baseUrl(context);
  var url = "";
  var pageUrl = "";

  if (parsed) {
    if (parsed.kind === "issue") {
      url = base + "/" + parsed.issueId + "-" + (parsed.slug || "unknown") + ".html";
      pageUrl = url;
    } else if (parsed.kind === "image") {
      url = parsed.url;
    }
  }

  if (!url) {
    try {
      var page = await fetchPage(context, optionId);
      url = page.finalUrl || optionId;
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      url = optionId;
    }
  }
  if (!url) url = "https://batcave.biz/";

  if (!outId) {
    outId = await optionIdFor("issue", url);
  }

  return buildDirectOption({
    id: outId,
    name: sanitizeFileName("Batcave download [CBZ]"),
    fmt: "cbz",
    url: url,
    trackId: "",
    fileName: "batcave-download.cbz",
    folder: "",
    size: 0,
    group: "batcave",
    pageUrl: pageUrl,
    itemIds: [],
    best: true,
    confirmed: true
  });
}

// Tools provider

async function actionRun(context, input) {
  input = input || {};
  var actionId = (input && input.actionId) || "";

  if (actionId === LOGIN_ACTION) {
    var base = baseUrl(context);
    throw makeChallengeError(base + "/");
  }

  if (actionId === CHECK_ACTION) {
    try {
      var page = await fetchPage(context, baseUrl(context) + "/");
      var ok = page && page.status >= 200 && page.status < 400;
      return { kind: "text", text: ok ? "Batcave connection OK." : "Batcave check failed (HTTP " + String(page.status) + ")." };
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { kind: "text", text: "Batcave connection failed: " + String(e.message || e) };
    }
  }

  return { kind: "text", text: "Unknown action." };
}

// Source provider

async function sourceSearch(context, query) {
  query = query || {};
  var q = query.q ? String(query.q).trim() : "";
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var limit = query.limit ? Math.min(Math.max(query.limit, 1), 200) : 20;
  try {
    var results = await searchComics(context, q);
    var items = results.slice(0, limit).map(function (r) {
      var rec = { ref: sourceRefFor("issue", r.issueId), name: r.title };
      if (r.year) rec.year = r.year;
      return rec;
    });
    return { items: items, nextCursor: "", state: "complete" };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "complete" };
  }
}

async function sourceRead(context, ref) {
  ref = ref || {};
  var rawId = String((ref && ref.nativeId) || "").trim();
  if (!rawId) {
    var emptyRef = sourceRefFor("issue", "unknown");
    if (ref.providerId) emptyRef.providerId = ref.providerId;
    return { ref: emptyRef, name: "Unknown" };
  }
  try {
    var comic = await fetchComic(context, rawId);
    var rec = { ref: sourceRefFor("issue", comic.issueId), name: comic.title || "Unknown" };
    if (ref.providerId) rec.ref.providerId = ref.providerId;
    return rec;
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    var emptyRef = sourceRefFor("issue", "unknown");
    if (ref.providerId) emptyRef.providerId = ref.providerId;
    return { ref: emptyRef, name: "Unknown" };
  }
}

async function sourceList(context, ref) {
  ref = ref || {};
  var rawId = String((ref && ref.nativeId) || "").trim();
  var choices = { quality: [{ id: "cbz", label: "CBZ" }] };
  if (!rawId) return { installments: [], choices };
  try {
    var comic = await fetchComic(context, rawId);
    var installments = comic.chapters.map(function (c, idx) {
      return {
        number: idx + 1,
        name: c.name,
        ref: sourceRefFor("chapter", c.chapterId)
      };
    });
    return { installments: installments, choices: choices };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { installments: [], choices: choices };
  }
}

async function sourceFind(context, ref) {
  ref = ref || {};
  var rawId = String((ref && ref.nativeId) || "");
  if (!rawId) {
    return { items: [], state: "missing" };
  }
  try {
    var comic = await fetchComic(context, rawId);
    var pages = comic.chapters.map(function (c, idx) {
      return { id: String(idx + 1), name: c.name || ("Page " + (idx + 1)) };
    });
    if (pages.length === 0) pages = [{ id: "1", name: "Page 1" }];
    var expiresAt = futureIso(15);
    return {
      items: [{
        id: "pages",
        capabilities: ["pages"],
        origin: "http",
        expiresAt: expiresAt,
        tracks: [],
        ranges: [],
        pages: pages
      }],
      state: "complete"
    };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    var expiresAt = futureIso(15);
    return {
      items: [sourceSkeleton("cbz", expiresAt)],
      state: "complete"
    };
  }
}

async function sourceResolve(context, input) {
  input = input || {};
  var ref = input.ref || {};
  var rawId = String(ref.nativeId || "");
  var pageId = input.pageId ? String(input.pageId) : "";
  if (!rawId) {
    var probeFormat = "cbz";
    var probeHandleRes = await caye.http({ url: baseUrl(context) + "/", mode: "handle", timeoutMs: 15000 });
    if (!probeHandleRes || !probeHandleRes.handle) {
      throw { code: "unavailable", message: "Could not open handle." };
    }
    var ph = probeHandleRes.handle;
    var phExp = ph.expiresAt;
    var phExpTime = phExp ? Date.parse(phExp) : NaN;
    if (!isFinite(phExpTime) || phExpTime <= Date.now() + 1000) phExp = futureIso(30);
    else if (phExpTime > Date.now() + 23 * 3600 * 1000) phExp = new Date(Date.now() + 23 * 3600 * 1000).toISOString();
    var out = {
      id: String((input && input.sourceId) || probeFormat),
      capabilities: ["pages"],
      origin: "http",
      expiresAt: phExp,
      handle: ph,
      tracks: [],
      ranges: [],
      container: probeFormat,
      choices: { quality: probeFormat }
    };
    if (ph.size > 0 && isFinite(ph.size)) out.size = Math.round(ph.size);
    return out;
  }
  try {
    var comic = await fetchComic(context, rawId);
    var url = baseUrl(context) + "/" + rawId + "-unknown.html";
    if (pageId && comic.chapters && comic.chapters.length > 0) {
      var idx = parseInt(pageId, 10) - 1;
      if (idx >= 0 && idx < comic.chapters.length) {
        url = comic.chapters[idx].url;
      } else {
        url = comic.chapters[0].url;
      }
    } else if (comic.chapters && comic.chapters[0]) {
      url = comic.chapters[0].url;
    }
    var res = await caye.http({ url: url, mode: "handle", timeoutMs: 30000 });
    if (!res || !res.handle) {
      throw { code: "unavailable", message: "Could not open stream handle." };
    }
    var exp = res.handle.expiresAt;
    var expTime = exp ? Date.parse(exp) : NaN;
    if (!isFinite(expTime) || expTime <= Date.now() + 1000) exp = futureIso(30);
    else if (expTime > Date.now() + 23 * 3600 * 1000) exp = new Date(Date.now() + 23 * 3600 * 1000).toISOString();
    var out = {
      id: String((input && input.sourceId) || "pages"),
      capabilities: ["pages"],
      origin: "http",
      expiresAt: exp,
      handle: res.handle,
      tracks: [],
      ranges: [],
      container: "pages",
      choices: { quality: "pages" }
    };
    if (res.handle.size > 0 && isFinite(res.handle.size)) out.size = Math.round(res.handle.size);
    return out;
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    throw { code: "unavailable", message: "Could not open Batcave comic stream." };
  }
}

caye.register(CATALOG_PROVIDER, {
  catalog: {
    spec: catalogSpec,
    find: catalogFind,
    read: catalogRead,
    browse: catalogBrowse
  }
});

caye.register(ACQUISITION_PROVIDER, {
  acquisition: {
    find: acquisitionFind,
    resolve: acquisitionResolve
  }
});

caye.register(TOOLS_PROVIDER, {
  action: {
    async run(context, input) {
      return actionRun(context, input);
    }
  }
});

caye.register(SOURCE_PROVIDER, {
  source: {
    search: sourceSearch,
    read: sourceRead,
    list: sourceList,
    find: sourceFind,
    resolve: sourceResolve
  }
});
