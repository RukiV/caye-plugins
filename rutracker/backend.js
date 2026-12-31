const CATALOG_PROVIDER = "v.rutrackerplugin:catalog";
const SOURCE_PROVIDER = "v.rutrackerplugin:source";
const ACQUISITION_PROVIDER = "v.rutrackerplugin:downloads";
const TOOLS_PROVIDER = "v.rutrackerplugin:tools";
const LOGIN_ACTION = "v.rutrackerplugin:login";
const CHECK_ACTION = "v.rutrackerplugin:check";
const DEFAULT_BASE = "https://rutracker.org";
const LOGIN_PATH = "/forum/login.php";
const TRACKER_PATH = "/forum/tracker.php";
const TOPIC_PATH = "/forum/viewtopic.php";
const DL_PATH = "/forum/dl.php";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
const CACHE_TTL = 900;
const ACQ_METHODS = ["acquisition.find", "acquisition.resolve"];

function baseUrl(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var raw = cfg.siteUrl || shared.siteUrl || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, "");
}

function preferredFormat(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  return (cfg.format || shared.format) === "torrent" ? "torrent" : "magnet";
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
  var id = "rt" + shortHash(plain) + shortHash(plain.slice(7));
  await cacheSetJson("optid:" + id, { fmt: fmt, nativeId: trackId }, 604800);
  return id;
}

async function parseOptionId(optionId) {
  var s = String(optionId || "");
  if (s.indexOf("magnet:") === 0) {
    var m = s.match(/xt=urn:btih:([a-fA-F0-9]{32,40})/);
    if (m) return { kind: "magnet", hash: m[1].toLowerCase() };
    return { kind: "magnet", hash: s };
  }
  if (s.indexOf("rt") === 0) {
    var hit = await cacheGetJson("optid:" + s);
    if (hit && hit.nativeId) return hit;
  }
  var m = s.match(/[?&]t=(\d+)/i);
  if (m) return { kind: "topic", topicId: m[1] };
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
    message: "RuTracker asks you to confirm you are a person. Log in to RuTracker in the opened window, then close it to save your session."
  };
}

async function fetchPage(context, url) {
  var res;
  try {
    res = await caye.http({ url: url, headers: HEADERS, timeoutMs: 15000 });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Could not reach RuTracker: " + String(err.message || e) };
  }
  var status = (res && res.status) || 0;
  var body = String((res && res.body) || "");
  var finalUrl = String((res && res.url) || url);
  if (isChallenge(res, body)) throw makeChallengeError(finalUrl || url);
  if (status === 404) {
    return { status: 404, body: body, finalUrl: finalUrl, url: url, notFound: true };
  }
  if (status >= 500 || status === 403 || status === 503 || status === 0) {
    throw { code: "unavailable", message: "RuTracker returned HTTP " + String(status || "error") + "." };
  }
  return { status: status, body: body, finalUrl: finalUrl, url: url };
}

// Search parsing - based on real RuTracker fixtures
function parseSearchResults(html, base) {
  var out = [];
  var body = String(html || "");

  var tblMatch = body.match(/<table[^>]*id=["']?tor-tbl["']?[^>]*>([\s\S]*?)<\/table>/i);
  if (!tblMatch) return out;
  var tbl = tblMatch[1];

  var rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  var rowMatch;
  while ((rowMatch = rowRegex.exec(tbl)) !== null) {
    var row = rowMatch[1];

    if (!/tLink/i.test(row) || !/dl\.php/i.test(row)) continue;

    var tidM = row.match(/data-topic_id=["']?(\d+)["']?/i);
    if (!tidM) tidM = row.match(/id=["']?(\d{5,})["']?/i);
    if (!tidM) tidM = row.match(/viewtopic\.php\?t=(\d+)/i);
    if (!tidM) continue;
    var topicId = tidM[1];

    var titleM = row.match(/class="[^"]*tLink[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    var title = titleM
      ? decodeEntities(titleM[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()
      : "RuTracker torrent " + topicId;

    var sizeBytes = 0;
    // Try data-ts_text on the size cell first (bytes, most reliable)
    var sizeCellM = row.match(/class="[^"]*tor-size[^"]*"[^>]*data-ts_text=["']?(\d+)["']?/i);
    if (!sizeCellM) sizeCellM = row.match(/data-ts_text=["']?(\d+)["']?[^>]*class="[^"]*tor-size/i);
    if (sizeCellM) {
      sizeBytes = parseInt(sizeCellM[1], 10) || 0;
    } else {
      // Fallback: parse human-readable from dl-stub link
      var dlStubM = row.match(/class="[^"]*dl-stub[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
      var sizeLabel = dlStubM ? decodeEntities(dlStubM[1]).replace(/[\s\u00a0]+/g, " ").trim() : "";
      var sizeM = sizeLabel.match(/(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB)/i);
      if (sizeM) {
        var num = parseFloat(sizeM[1].replace(",", "."));
        var unit = sizeM[2].toUpperCase();
        var mult = { KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 }[unit] || 1;
        sizeBytes = num * mult;
      }
    }

    var dlUrl = absoluteUrl(base, base + DL_PATH + "?t=" + topicId);

    out.push({
      topicId: topicId,
      title: title,
      size: sizeBytes,
      dlUrl: dlUrl,
      pageUrl: absoluteUrl(base, base + TOPIC_PATH + "?t=" + topicId)
    });
  }
  return out;
}

function parseTopicPage(html, base) {
  var body = String(html || "");
  var out = { magnets: [], dlUrls: [], title: "", topicId: "" };

  var tidM = body.match(/viewtopic\.php\?t=(\d+)/i);
  if (tidM) out.topicId = tidM[1];

  var magRe = /magnet:\?[^\s"'<>]+/gi;
  var magMatch;
  while ((magMatch = magRe.exec(body)) !== null) {
    out.magnets.push(magMatch[0]);
  }

  var dlRe = /dl\.php\?t=(\d+)/gi;
  var dlMatch;
  while ((dlMatch = dlRe.exec(body)) !== null) {
    out.dlUrls.push(base + DL_PATH + "?t=" + dlMatch[1]);
  }

  var h1M = body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1M) {
    out.title = decodeEntities(h1M[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  }

  return out;
}

async function searchTorrents(context, text) {
  var base = baseUrl(context);
  var url = base + TRACKER_PATH + "?nm=" + encodeURIComponent(text);
  var page = await fetchPage(context, url);
  return parseSearchResults(page.body || "", base);
}

async function fetchTopicInfo(context, topicId) {
  var base = baseUrl(context);
  var url = base + TOPIC_PATH + "?t=" + topicId;
  var page = await fetchPage(context, url);
  return parseTopicPage(page.body || "", base);
}

// Download option building

async function torrentOptionsFromResults(context, results, query, confirmed) {
  var fmtWant = preferredFormat(context);
  var base = baseUrl(context);
  var out = [];
  var seen = {};
  for (var i = 0; i < results.length; i++) {
    var r = results[i];
    var url = r.dlUrl || (base + DL_PATH + "?t=" + r.topicId);
    if (!url || url.indexOf("dl.php") === -1) continue;

    var pageUrl = r.pageUrl || url;
    var fmt = "torrent";

    var id = await optionIdFor(fmt, r.topicId);
    if (seen[id]) continue;
    seen[id] = true;

    var fileName = sanitizeFileName(r.title) + ".torrent";
    out.push(buildDirectOption({
      id: id,
      name: sanitizeFileName(r.title + " [TORRENT]"),
      fmt: fmt,
      url: url,
      trackId: r.topicId,
      fileName: fileName,
      folder: "",
      size: r.size,
      group: "rutracker",
      pageUrl: pageUrl,
      itemIds: query && query.itemId ? [query.itemId] : [],
      best: false,
      confirmed: confirmed
    }));
  }
  return out;
}

// Providers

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
    results = await searchTorrents(context, text);
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], state: "partial" };
  }

  var confirmed = Boolean(query.itemId);
  var opts = await torrentOptionsFromResults(context, results, query, confirmed);

  var deduped = [];
  var seen = {};
  for (var i = 0; i < opts.length; i++) {
    var id = opts[i].id;
    if (!seen[id]) { seen[id] = true; deduped.push(opts[i]); }
  }

  var cap = limit || 50;
  return { items: deduped.slice(0, cap), state: deduped.length ? "complete" : "partial" };
}

async function acquisitionResolve(context, input) {
  input = input || {};
  var optionId = input.optionId || "";

  // {} probe
  if (!optionId) {
    var fmt = preferredFormat(context);
    var outId = await optionIdFor(fmt, "unknown");
    return buildDirectOption({
      id: outId,
      name: sanitizeFileName("RuTracker download [" + fmt.toUpperCase() + "]"),
      fmt: fmt,
      url: "https://rutracker.org/forum/dl.php?t=0",
      trackId: "",
      fileName: "rutracker-download.torrent",
      folder: "",
      size: 0,
      group: "rutracker",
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
  var fmt = "torrent";
  var fileName = "download";
  var size = 0;
  var pageUrl = "";

  if (parsed) {
    if (parsed.kind === "magnet") {
      var m = parsed.hash.match(/([a-fA-F0-9]{32,40})/i);
      var hash = m ? m[1] : "unknown";
      fileName = sanitizeFileName("rutracker-" + hash) + ".torrent";
      pageUrl = "magnet:?xt=urn:btih:" + hash;
      url = base + DL_PATH + "?t=" + hash;
    } else if (parsed.kind === "topic") {
      url = base + DL_PATH + "?t=" + parsed.topicId;
      fileName = sanitizeFileName("rutracker-" + parsed.topicId) + ".torrent";
      pageUrl = base + TOPIC_PATH + "?t=" + parsed.topicId;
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
  if (!url) url = "https://rutracker.org/forum/dl.php?t=0";

  if (!outId) {
    outId = await optionIdFor(fmt, url);
  }

  return buildDirectOption({
    id: outId,
    name: sanitizeFileName(fileName.replace(/\.(magnet|torrent)$/i, "") + " [" + fmt.toUpperCase() + "]"),
    fmt: fmt,
    url: url,
    trackId: "",
    fileName: fileName,
    folder: "",
    size: size,
    group: "rutracker",
    pageUrl: pageUrl,
    itemIds: [],
    best: true,
    confirmed: true
  });
}

async function actionRun(context, input) {
  input = input || {};
  var actionId = (input && input.actionId) || "";

  if (actionId === LOGIN_ACTION) {
    var base = baseUrl(context);
    throw makeChallengeError(base + "/forum/index.php");
  }

  if (actionId === CHECK_ACTION) {
    try {
      var page = await fetchPage(context, baseUrl(context) + "/forum/index.php");
      var ok = page && page.status >= 200 && page.status < 400;
      return { kind: "text", text: ok ? "RuTracker connection OK." : "RuTracker check failed (HTTP " + String(page.status) + ")." };
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { kind: "text", text: "RuTracker connection failed: " + String(e.message || e) };
    }
  }

  return { kind: "text", text: "Unknown action." };
}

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
