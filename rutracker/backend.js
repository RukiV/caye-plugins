const CATALOG_PROVIDER = "v.rutrackerplugin:catalog";
const SOURCE_PROVIDER = "v.rutrackerplugin:source";
const ACQUISITION_PROVIDER = "v.rutrackerplugin:downloads";
const TOOLS_PROVIDER = "v.rutrackerplugin:tools";
const CHECK_ACTION = "v.rutrackerplugin:check";
const DEFAULT_BASE = "https://rutracker.org";
const LOGIN_PATH = "/forum/login.php";
const TRACKER_PATH = "/forum/tracker.php";
const TOPIC_PATH = "/forum/viewtopic.php";
const DL_PATH = "/forum/dl.php";
function headersFor(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var ua = cfg.userAgent || shared.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
  return {
    "User-Agent": ua,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9"
  };
}
const CACHE_TTL = 900;
const SESSION_TTL = 604800;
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
  await cacheSetJson("optid:" + id, { fmt: fmt, nativeId: trackId }, SESSION_TTL);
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

// Session management

function parseSetCookieHeaders(headers) {
  var out = [];
  if (!headers) return out;
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (String(k).toLowerCase() === "set-cookie") {
      var v = headers[k];
      var arr = Array.isArray(v) ? v : [v];
      for (var j = 0; j < arr.length; j++) {
        var c = String(arr[j] || "");
        var sc = c.split(";")[0];
        var eq = sc.indexOf("=");
        if (eq !== -1) {
          out.push({ name: sc.slice(0, eq), value: sc.slice(eq + 1) });
        }
      }
    }
  }
  return out;
}

function cookieHeaderValue(cookieJar) {
  var parts = [];
  for (var i = 0; i < cookieJar.length; i++) {
    parts.push(cookieJar[i].name + "=" + cookieJar[i].value);
  }
  return parts.join("; ");
}

async function getSession(context) {
  var base = baseUrl(context);
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var cookiesRaw = cfg.cookies || shared.cookies || "";
  if (!cookiesRaw) throw { code: "unavailable", message: "RuTracker cookies not configured. Export cf_clearance and bb_session from your browser." };

  var credHash = shortHash(cookiesRaw);
  var cacheKey = "rt:session:" + credHash;
  var cached = cacheGetJson(cacheKey);
  if (cached && cached.cookies && cached.expiresAt && Date.now() < cached.expiresAt) {
    return cached.cookies;
  }

  // Parse cookies from various formats:
  // 1. "name=value; name2=value2" (cookie header format)
  // 2. Netscape cookies.txt format (tab-separated)
  // 3. JSON array of {name, value} objects
  var cookies = [];
  var trimmed = cookiesRaw.trim();
  if (trimmed.charAt(0) === "[") {
    try {
      var arr = JSON.parse(trimmed);
      for (var i = 0; i < arr.length; i++) {
        if (arr[i].name && arr[i].value) cookies.push({ name: arr[i].name, value: arr[i].value });
      }
    } catch (e) {}
  } else if (trimmed.indexOf("\t") !== -1 || trimmed.indexOf("\t") !== -1) {
    // Netscape format: domain\tflag\tpath\tsecure\texpiry\tname\tvalue
    var lines = trimmed.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var parts = lines[i].split("\t");
      if (parts.length >= 7) {
        cookies.push({ name: parts[5], value: parts[6] });
      }
    }
  } else {
    // Cookie header format: "name=value; name2=value2"
    var pairs = trimmed.split(";");
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf("=");
      if (eq !== -1) {
        var name = pairs[i].slice(0, eq).trim();
        var value = pairs[i].slice(eq + 1).trim();
        if (name && value) cookies.push({ name: name, value: value });
      }
    }
  }

  if (cookies.length === 0) {
    throw { code: "unavailable", message: "Could not parse cookies. Paste cf_clearance and bb_session from your browser." };
  }

  // Validate cookies by making a test request
  var testUrl = base + "/forum/index.php";
  var headers = Object.assign({}, headersFor(context));
  headers["Cookie"] = cookieHeaderValue(cookies);
  var res = await caye.http({ url: testUrl, headers: headers, timeoutMs: 15000 });
  if (res.status === 403 || isChallenge(res)) {
    throw { code: "unavailable", message: "Cloudflare challenge failed. Refresh cf_clearance cookie from your browser (expires ~30 min)." };
  }

  var expiresAt = Date.now() + 1800 * 1000; // 30 min (cf_clearance TTL)
  await cacheSetJson(cacheKey, { cookies: cookies, expiresAt: expiresAt }, 1800);
  return cookies;
}

function isChallenge(res) {
  if (!res) return false;
  if (res.headers) {
    var cf = res.headers["cf-mitigated"] || res.headers["CF-Mitigated"] || "";
    if (String(cf).toLowerCase().indexOf("challenge") !== -1) return true;
  }
  var body = String(res.body || "").toLowerCase();
  return body.indexOf("just a moment") !== -1 || body.indexOf("cf-challenge") !== -1 || body.indexOf("checking your browser") !== -1;
}

async function getPageWithSession(context, url, referer) {
  var cookies = await getSession(context);
  var headers = Object.assign({}, headersFor(context));
  if (cookies.length) headers["Cookie"] = cookieHeaderValue(cookies);
  if (referer) headers["Referer"] = referer;
  return await caye.http({ url: url, headers: headers, timeoutMs: 15000 });
}

function isLoginPage(body) {
  var b = String(body || "").toLowerCase();
  return b.indexOf("login_username") !== -1 || b.indexOf("login_password") !== -1 || b.indexOf("\u0412\u0445\u043e\u0434") !== -1;
}

// Search parsing - based on real RuTracker fixtures
// Table id="tor-tbl" contains <tr> rows with:
// <td id="NNNNNNN"> (topic id on first td)
// <a class="med tLink ..." data-topic_id="NNNNNNN" href="viewtopic.php?t=NNNNNNN">Title</a>
// <a class="small tr-dl dl-stub" href=".../dl.php?t=NNNNNNN">1.52&nbsp;GB &#8595;</a> (size in dl-stub)
// <b class="seedmed">N</b> (seeders)
// <td class="...leechmed...">N</td> (leechers)
function parseSearchResults(html, base) {
  var out = [];
  var body = String(html || "");

  // Find the tor-tbl table
  var tblMatch = body.match(/<table[^>]*id=["']?tor-tbl["']?[^>]*>([\s\S]*?)<\/table>/i);
  if (!tblMatch) return out;
  var tbl = tblMatch[1];

  // Find each <tr> ... </tr> within the table
  var rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  var rowMatch;
  while ((rowMatch = rowRegex.exec(tbl)) !== null) {
    var row = rowMatch[1];

    // Must contain a tLink and dl.php to be a torrent row
    if (!/tLink/i.test(row) || !/dl\.php/i.test(row)) continue;

    // Topic ID: data-topic_id on tLink, or id on first td
    var tidM = row.match(/data-topic_id=["']?(\d+)["']?/i);
    if (!tidM) tidM = row.match(/id=["']?(\d{5,})["']?/i);
    if (!tidM) tidM = row.match(/viewtopic\.php\?t=(\d+)/i);
    if (!tidM) continue;
    var topicId = tidM[1];

    // Title: tLink content
    var titleM = row.match(/class="[^"]*tLink[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    var title = titleM
      ? decodeEntities(titleM[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()
      : "RuTracker torrent " + topicId;

    // Size: inside dl-stub link, e.g. "1.52&nbsp;GB &#8595;"
    var dlStubM = row.match(/class="[^"]*dl-stub[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    var sizeLabel = dlStubM ? decodeEntities(dlStubM[1]).replace(/[\s\u00a0]+/g, " ").trim() : "";
    var sizeBytes = 0;
    var sizeM = sizeLabel.match(/(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB)/i);
    if (sizeM) {
      var num = parseFloat(sizeM[1].replace(",", "."));
      var unit = sizeM[2].toUpperCase();
      var mult = { KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 }[unit] || 1;
      sizeBytes = num * mult;
    }

    // Seeders: <b class="seedmed">N</b> or data-ts_text
    var seedM = row.match(/<b class="[^"]*seedmed[^"]*">(\d+)<\/b>/i);
    if (!seedM) seedM = row.match(/data-ts_text=["']?(\d+)["']?/i);
    var seeders = seedM ? parseInt(seedM[1], 10) : 0;

    // Leechers
    var leechM = row.match(/class="[^"]*leechmed[^"]*"[^>]*>\s*(\d+)\s*</i);
    var leechers = leechM ? parseInt(leechM[1], 10) : 0;

    // DL URL (https, for kind "direct" uri)
    var dlUrl = absoluteUrl(base, base + DL_PATH + "?t=" + topicId);

    // Magnet is on the topic page, not search page - leave empty here
    var magnet = "";

    out.push({
      topicId: topicId,
      title: title,
      size: sizeBytes,
      seeders: seeders,
      leechers: leechers,
      magnet: magnet,
      dlUrl: dlUrl,
      pageUrl: absoluteUrl(base, base + TOPIC_PATH + "?t=" + topicId)
    });
  }
  return out;
}

// Topic page parsing - extract magnet link
function parseTopicPage(html, base) {
  var body = String(html || "");
  var out = { magnets: [], dlUrls: [], title: "", topicId: "" };

  // Topic ID
  var tidM = body.match(/viewtopic\.php\?t=(\d+)/i);
  if (tidM) out.topicId = tidM[1];

  // Magnet links
  var magRe = /magnet:\?[^\s"'<>]+/gi;
  var magMatch;
  while ((magMatch = magRe.exec(body)) !== null) {
    out.magnets.push(magMatch[0]);
  }

  // DL links
  var dlRe = /dl\.php\?t=(\d+)/gi;
  var dlMatch;
  while ((dlMatch = dlRe.exec(body)) !== null) {
    out.dlUrls.push(base + DL_PATH + "?t=" + dlMatch[1]);
  }

  // Title - look for h1 or topic title
  var h1M = body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1M) {
    out.title = decodeEntities(h1M[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  }

  return out;
}

async function searchTorrents(context, text) {
  var base = baseUrl(context);
  var url = base + TRACKER_PATH + "?nm=" + encodeURIComponent(text);
  var res = await getPageWithSession(context, url, base + "/");
  if (res.status >= 300 || isLoginPage(res.body) || isChallenge(res)) {
    var cookies = await getSession(context);
    var headers = Object.assign({}, headersFor(context));
    if (cookies.length) headers["Cookie"] = cookieHeaderValue(cookies);
    headers["Referer"] = base + "/";
    res = await caye.http({ url: url, headers: headers, timeoutMs: 15000 });
  }
  return parseSearchResults(res.body || "", base);
}

async function fetchTopicInfo(context, topicId) {
  var base = baseUrl(context);
  var url = base + TOPIC_PATH + "?t=" + topicId;
  var res = await getPageWithSession(context, url, base + "/");
  if (res.status >= 300 || isLoginPage(res.body) || isChallenge(res)) {
    var cookies = await getSession(context);
    var headers = Object.assign({}, headersFor(context));
    if (cookies.length) headers["Cookie"] = cookieHeaderValue(cookies);
    headers["Referer"] = base + "/";
    res = await caye.http({ url: url, headers: headers, timeoutMs: 15000 });
  }
  return parseTopicPage(res.body || "", base);
}

// Download option building

async function torrentOptionsFromResults(context, results, query, confirmed) {
  var fmtWant = preferredFormat(context);
  var base = baseUrl(context);
  var out = [];
  var seen = {};
  for (var i = 0; i < results.length; i++) {
    var r = results[i];
    // uri must be https for kind "direct"; dl.php serves the .torrent file
    var url = r.dlUrl || (base + DL_PATH + "?t=" + r.topicId);
    if (!url || url.indexOf("dl.php") === -1) continue;

    // For magnet preference, still use dl.php as uri (Caye rejects magnet: scheme for direct kind)
    // Store the magnet link in pageUrl when available
    var pageUrl = r.magnet || r.pageUrl || url;
    var fmt = r.magnet ? "magnet" : "torrent";
    if (fmtWant === "torrent" && r.magnet) fmt = "torrent";

    var id = await optionIdFor(fmt, r.topicId);
    if (seen[id]) continue;
    seen[id] = true;

    var fileName = sanitizeFileName(r.title) + ".torrent";
    out.push(buildDirectOption({
      id: id,
      name: sanitizeFileName(r.title + " [" + fmt.toUpperCase() + "]"),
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

  // {} probe: return a valid placeholder option without network
  if (!optionId) {
    var fmt = preferredFormat(context);
    var outId = await optionIdFor(fmt, "unknown");
    return buildDirectOption({
      id: outId,
      name: sanitizeFileName("RuTracker download [" + fmt.toUpperCase() + "]"),
      fmt: fmt,
      url: "https://rutracker.org/forum/dl.php?t=0",
      trackId: "",
      fileName: "rutracker-download." + (fmt === "torrent" ? "torrent" : "magnet"),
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
      // Magnet option - use dl.php as https uri, store magnet in pageUrl
      var m = parsed.hash.match(/([a-fA-F0-9]{32,40})/i);
      var hash = m ? m[1] : "unknown";
      fileName = sanitizeFileName("rutracker-" + hash) + ".torrent";
      pageUrl = "magnet:?xt=urn:btih:" + hash;
      url = base + DL_PATH + "?t=" + hash;
      fmt = "torrent";
    } else if (parsed.kind === "topic") {
      var wantTorrent = preferredFormat(context) === "torrent";
      url = base + DL_PATH + "?t=" + parsed.topicId;
      fmt = "torrent";
      fileName = sanitizeFileName("rutracker-" + parsed.topicId) + ".torrent";
      pageUrl = base + TOPIC_PATH + "?t=" + parsed.topicId;
    }
  }

  if (!url) {
    var cookies = await getSession(context);
    var headers = Object.assign({}, headersFor(context));
    if (cookies.length) headers["Cookie"] = cookieHeaderValue(cookies);
    try {
      var res = await caye.http({ url: optionId, headers: headers, timeoutMs: 15000 });
      url = res.url || optionId;
    } catch (e) {
      url = optionId;
    }
  }
  if (!url) url = "https://rutracker.org/forum/dl.php?t=0";

  // Try to resolve the actual download URL by fetching dl.php with auth cookies
  // so Caye's download manager gets a direct, fetchable URI
  if (url.indexOf("dl.php") !== -1 || url.indexOf("rutracker.org/forum/dl") !== -1) {
    try {
       var cookies2 = await getSession(context);
      var headers2 = Object.assign({}, headersFor(context));
      if (cookies2.length) headers2["Cookie"] = cookieHeaderValue(cookies2);
      var res2 = await caye.http({ url: url, headers: headers2, timeoutMs: 15000 });
      if (res2 && res2.url && res2.url !== url) {
        url = res2.url;
      }
    } catch (e) {}
  }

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
  if (!input || input.actionId !== CHECK_ACTION) {
    return { kind: "text", text: "Unknown action." };
  }
  try {
    await getSession(context);
    return { kind: "text", text: "RuTracker connection OK." };
  } catch (e) {
    return { kind: "text", text: "RuTracker connection failed: " + String(e.message || e) };
  }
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
