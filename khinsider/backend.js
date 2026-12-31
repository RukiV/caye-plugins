const CATALOG_PROVIDER = "v.khinsiderplugin:catalog";
const SOURCE_PROVIDER = "v.khinsiderplugin:source";
const ACQUISITION_PROVIDER = "v.khinsiderplugin:downloads";
const TOOLS_PROVIDER = "v.khinsiderplugin:tools";
const CHECK_ACTION = "v.khinsiderplugin:check";
const ALBUM_KIND = "caye.music:album";
const TRACK_KIND = "caye.music:track";
const DEFAULT_BASE = "https://downloads.khinsider.com";
const MIRROR_BASE = "https://khinsider.squid.wtf";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Sec-Fetch-Dest": "document",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
const CDN_HEADERS = { "User-Agent": HEADERS["User-Agent"] };
const CATALOG_METHODS = ["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"];
const SOURCE_METHODS = ["source.search", "source.read", "source.list", "source.find", "source.resolve"];
const ACQ_METHODS = ["acquisition.find", "acquisition.resolve"];
const FEEDS = [
  { id: "recent", name: "Recently added", kindIds: [ALBUM_KIND] },
  { id: "soundtracks", name: "Soundtracks", kindIds: [ALBUM_KIND] },
  { id: "gamerips", name: "Gamerips", kindIds: [ALBUM_KIND] }
];
const FILTERS = [
  { key: "year" },
  {
    key: "sort",
    values: [
      { id: "relevance", label: "Relevance" },
      { id: "name", label: "Name" },
      { id: "year", label: "Year" }
    ]
  }
];
const CACHE_TTL = 900;
const STREAM_TTL = 21600;

function baseUrl(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var raw = cfg.siteUrl || shared.siteUrl || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, "");
}

function preferredFormat(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  return (cfg.format || shared.format) === "flac" ? "flac" : "mp3";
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

function stripToLines(raw) {
  var s = String(raw || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  return s.split("\n").map(function (line) {
    return line.replace(/[\s ]+/g, " ").trim();
  }).filter(function (line) { return line.length > 0; }).join("\n");
}

function cleanText(text) {
  if (!text) return "";
  return stripToLines(text).replace(/\n/g, " ").replace(/\s+/g, " ").trim();
}

function slugFromUrl(url) {
  var m = String(url || "").match(/\/game-soundtracks\/album\/([^\/?#]+)/);
  return m ? m[1] : "";
}

function trackNativeId(value) {
  var s = String(value || "").trim();
  var m = s.match(/\/game-soundtracks\/album\/([^\s?#]+\/[^\s?#]+)/i);
  if (m) return m[1];
  return s.replace(/^\/+/, "");
}

function albumSlug(nativeId) {
  return trackNativeId(nativeId).split("/")[0];
}

function resolveUrl(raw, base) {
  if (!raw) return "";
  var value = String(raw).trim();
  if (value.indexOf("//") === 0) return "https:" + value;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.charAt(0) === "/") return base + value;
  return base + "/" + value;
}

function cleanHttpUrl(url) {
  var s = String(url || "").trim().replace(/\s+/g, "%20");
  return /^https:\/\//i.test(s) && s.length <= 2000 ? s : "";
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function sameTrackId(a, b) {
  var sa = String(a || "");
  var sb = String(b || "");
  if (sa === sb) return true;
  if (safeDecode(sa) === safeDecode(sb)) return true;
  return safeDecode(safeDecode(sa)) === safeDecode(safeDecode(sb));
}

function trackPageUrl(base, nativeId) {
  return base + "/game-soundtracks/album/" + trackNativeId(nativeId).replace(/\s+/g, "%20");
}

function parseDurationSeconds(text) {
  var m = String(text || "").trim().match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return 0;
  if (m[3] !== undefined) return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function parseSizeBytes(text) {
  var m = String(text || "").match(/([\d.]+)\s*(KB|MB|GB)/i);
  if (!m) return 0;
  var num = parseFloat(m[1]);
  var unit = m[2].toUpperCase();
  var mult = unit === "GB" ? 1073741824 : unit === "KB" ? 1024 : 1048576;
  return num > 0 ? Math.round(num * mult) : 0;
}

function mapReleaseType(rawType) {
  var t = String(rawType || "").trim().toLowerCase();
  if (!t) return "";
  if (t.indexOf("soundtrack") !== -1) return "Soundtrack";
  if (t === "single" || t.indexOf("single") !== -1) return "Single";
  if (t === "ep") return "EP";
  if (t.indexOf("compilation") !== -1) return "Compilation";
  if (t.indexOf("arrangement") !== -1 || t.indexOf("gamerip") !== -1 || t.indexOf("remix") !== -1 || t.indexOf("remaster") !== -1) return "Album";
  return "Album";
}

function normalizeCoverUrl(raw, base) {
  var cover = cleanHttpUrl(resolveUrl(decodeEntities(raw || ""), base || DEFAULT_BASE));
  if (!cover) return "";
  cover = cover.replace("/thumbs_small/", "/").replace("/thumbs/", "/");
  if (cover.indexOf("https://") !== 0) return "";
  return cover;
}

function coverArtworkUrls(cover) {
  var normalized = normalizeCoverUrl(cover, DEFAULT_BASE);
  if (!normalized) return [];
  var mediaType = /\.png(?:\?|$)/i.test(normalized) ? "image/png" : "image/jpeg";
  return [{ role: "cover", mediaType: mediaType, url: normalized }];
}

function isChallenge(res, body) {
  var headers = res.headers || {};
  if (headers["cf-mitigated"] || headers["CF-Mitigated"]) return true;
  return /Just a moment\.\.\.|cf-browser-verification|Checking your browser|Attention Required! \| Cloudflare|DDoS-Guard|ddos-guard/i.test(body || "");
}

function busyWait(ms) {
  var start = Date.now();
  while (Date.now() - start < ms) {}
}

async function cacheGetJson(key) {
  try {
    var hit = await caye.cache.get({ key: key });
    if (hit && hit.kind === "text" && typeof hit.text === "string") return JSON.parse(hit.text);
  } catch (e) {}
  return null;
}

async function cacheSetJson(key, value, ttlSeconds) {
  try {
    var text = JSON.stringify(value);
    if (text.length > 600000) return;
    await caye.cache.set({ key: key, value: { kind: "text", text: text }, ttlSeconds: ttlSeconds || CACHE_TTL });
  } catch (e) {}
}

async function pauseMs(ms) {
  if (caye && typeof caye.sleep === "function") {
    try { await caye.sleep(ms); return; } catch (e) {}
  }
  busyWait(ms);
}

async function getPage(url, opts) {
  var timeoutMs = (opts && opts.timeoutMs) || 11000;
  var retries = opts && typeof opts.retries === "number" ? opts.retries : 1;
  var key = "page:" + url;
  var hit = await cacheGetJson(key);
  if (hit && typeof hit.body === "string") {
    return { body: hit.body, finalUrl: hit.finalUrl || url };
  }

  var res = null;
  var status = 200;
  var body = "";
  var maxAttempts = retries + 1;
  for (var attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      res = await caye.http({ url: url, headers: HEADERS, timeoutMs: timeoutMs });
    } catch (e) {
      if (attempt < maxAttempts - 1) { await pauseMs(1200); continue; }
      throw { code: "unavailable", message: "KHInsider request failed." };
    }
    status = res.status === undefined ? 200 : res.status;
    body = res.body || "";
    if (status === 429 || status === 404 || (status >= 200 && status < 300)) break;
    if (status !== 403 && status !== 503 && !isChallenge(res, body)) break;
    if (attempt < maxAttempts - 1) await pauseMs(1200 * (attempt + 1));
  }
  if (status === 429) {
    var retry = parseInt((res.headers && res.headers["retry-after"]) || "60", 10) || 60;
    throw { code: "rate-limited", message: "KHInsider rate limit reached.", retry_after: retry };
  }
  if (status === 404) {
    throw { code: "not-found", message: "KHInsider has no page at this address." };
  }
  if (status === 403 || status === 503 || isChallenge(res, body)) {
    throw { code: "unavailable", message: "KHInsider rejected the request (HTTP " + status + ")." };
  }
  if (status < 200 || status >= 300) {
    throw { code: "unavailable", message: "KHInsider returned HTTP " + status + "." };
  }
  var finalUrl = res.url || url;
  await cacheSetJson(key, { body: body, finalUrl: finalUrl }, CACHE_TTL);
  return { body: body, finalUrl: finalUrl };
}

async function getJson(url, timeoutMs) {
  var key = "json:" + url;
  var hit = await cacheGetJson(key);
  if (hit !== null && hit !== undefined) return hit;
  var res = await caye.http({ url: url, headers: HEADERS, timeoutMs: timeoutMs || 20000 });
  var status = res.status === undefined ? 200 : res.status;
  if (status < 200 || status >= 300) {
    throw { code: "unavailable", message: "Mirror returned HTTP " + status + "." };
  }
  var data = JSON.parse(res.body || "{}");
  await cacheSetJson(key, data, CACHE_TTL);
  return data;
}

function albumItem(slug, name, fields, summary) {
  return {
    ref: { providerId: CATALOG_PROVIDER, type: "album", nativeId: slug },
    kindId: ALBUM_KIND,
    name: name || slug,
    fields: fields || {},
    state: "complete"
  };
}

function albumFields(meta) {
  var fields = {};
  if (meta.year > 0) fields["caye.music:year"] = { kind: "number", number: meta.year };
  var rt = mapReleaseType(meta.albumType);
  if (rt) fields["caye.music:releaseType"] = { kind: "text", text: rt };
  if (meta.catalogNumber && meta.catalogNumber.toUpperCase() !== "N/A" && meta.catalogNumber !== "-") {
    fields["caye.music:catalognumber"] = { kind: "text", text: meta.catalogNumber };
  }
  if (meta.publisher) fields["caye.music:label"] = { kind: "text", text: meta.publisher };
  var total = 0;
  var tracks = meta.tracks || [];
  for (var i = 0; i < tracks.length; i++) total += tracks[i].durationSeconds || 0;
  if (total > 0) fields["caye.music:runtime"] = { kind: "number", number: total };
  return fields;
}

function trackFields(track) {
  var fields = {};
  if (track.number > 0) fields["caye:number"] = { kind: "number", number: track.number };
  fields["caye.music:disc"] = { kind: "number", number: track.disc > 0 ? track.disc : 1 };
  if (track.durationSeconds > 0) fields["caye.music:runtime"] = { kind: "number", number: track.durationSeconds };
  return fields;
}

function sourceRefFor(type, nativeId) {
  return { providerId: SOURCE_PROVIDER, type: type, nativeId: nativeId };
}

function trackItem(track, album, artwork) {
  var item = {
    ref: { providerId: CATALOG_PROVIDER, type: "track", nativeId: track.nativeId },
    kindId: TRACK_KIND,
    name: track.name,
    fields: trackFields(track),
    equivalents: [sourceRefFor("track", track.nativeId)],
    state: "complete"
  };
  if (artwork && artwork.length) item.artwork = artwork;
  return item;
}

function squidSlug(item) {
  return slugFromUrl(item && (item.url || item.albumId || item.id)) || "";
}

function squidAlbumItem(item) {
  var slug = squidSlug(item);
  if (!slug) return null;
  var fields = {};
  var year = parseInt(item.year, 10);
  if (year > 0) fields["caye.music:year"] = { kind: "number", number: year };
  var rt = mapReleaseType(item.albumType);
  if (rt) fields["caye.music:releaseType"] = { kind: "text", text: rt };
  var out = albumItem(slug, item.title || slug, fields);
  out.equivalents = [sourceRefFor("album", slug)];
  var artwork = coverArtworkUrls(item && (item.icon || item.cover || item.thumbnail || ""));
  if (artwork.length) out.artwork = artwork;
  return out;
}

function extractCells(rowHtml) {
  var cells = [];
  var re = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
  var m;
  while ((m = re.exec(rowHtml)) !== null) {
    cells.push({ attrs: m[1] || "", html: m[2] || "", text: cleanText(m[2]) });
  }
  return cells;
}

function findCell(cells, cls) {
  for (var i = 0; i < cells.length; i++) {
    if (cells[i].attrs.indexOf(cls) !== -1) return cells[i];
  }
  return null;
}

function findAlbumLink(cellHtml) {
  var re = /<a\b[^>]*href=["']([^"']*\/game-soundtracks\/album\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(cellHtml)) !== null) {
    var label = cleanText(m[2]);
    var slug = slugFromUrl(m[1]);
    if (slug && label) return { href: m[1], slug: slug, label: label };
  }
  return null;
}

function unescapeJsString(s) {
  return String(s || "").replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|\r?\n|[\s\S])/g, function (_, esc) {
    if (esc === "n") return "\n";
    if (esc === "r") return "\r";
    if (esc === "t") return "\t";
    if (esc.charAt(0) === "x") return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc.charAt(0) === "u") return String.fromCharCode(parseInt(esc.slice(1), 16));
    return esc;
  });
}

function packerDigit(n) {
  if (n < 36) return n.toString(36);
  return String.fromCharCode(n + 29);
}

function packerKey(num, base) {
  if (num === 0) return "0";
  var s = "";
  while (num > 0) {
    s = packerDigit(num % base) + s;
    num = Math.floor(num / base);
  }
  return s;
}

function stripJsonTrailingCommas(raw) {
  var out = "";
  var quote = null;
  var esc = false;
  for (var i = 0; i < raw.length; i++) {
    var ch = raw.charAt(i);
    if (quote) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === ",") {
      var j = i + 1;
      while (j < raw.length && /\s/.test(raw.charAt(j))) j++;
      if (raw.charAt(j) === "]" || raw.charAt(j) === "}") continue;
    }
    out += ch;
  }
  return out;
}

function parsePlayerTracks(html) {
  try {
    var m = String(html || "").match(/eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('((?:[^'\\]|\\.)*)',(\d+),(\d+),'((?:[^'\\]|\\.)*)'\.split\('\|'\)\s*,\s*0,\s*\{\}\)\)/);
    if (!m) return [];
    var base = parseInt(m[2], 10) || 62;
    var count = parseInt(m[3], 10) || 0;
    var parts = unescapeJsString(m[4]).split("|");
    var dict = {};
    for (var i = 0; i < count; i++) {
      var key = packerKey(i, base);
      if (i < parts.length && parts[i]) dict[key] = parts[i];
    }
    var code = unescapeJsString(m[1]).replace(/\b[0-9A-Za-z]+\b/g, function (w) {
      return Object.prototype.hasOwnProperty.call(dict, w) ? dict[w] : w;
    });
    var idx = code.indexOf("tracks=");
    if (idx === -1) return [];
    var start = code.indexOf("[", idx + 7);
    if (start === -1) return [];
    var depth = 0;
    var quote = null;
    var esc = false;
    var end = -1;
    for (var p = start; p < code.length; p++) {
      var ch = code.charAt(p);
      if (quote) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "\"" || ch === "'") { quote = ch; continue; }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) { end = p + 1; break; }
      }
    }
    if (end === -1) return [];
    var arr = JSON.parse(stripJsonTrailingCommas(code.slice(start, end)));
    if (!Array.isArray(arr)) return [];
    return arr.filter(function (row) {
      return row && typeof row.file === "string" && row.file.indexOf("vgmtreasurechest.com/") !== -1;
    });
  } catch (e) {
    return [];
  }
}

function parseSearchRows(html, finalUrl, base) {
  var redirectSlug = slugFromUrl(finalUrl);
  if (redirectSlug && redirectSlug.indexOf("/") === -1) {
    var meta = parseAlbumMeta(html, redirectSlug, base);
    return {
      rows: [{ slug: redirectSlug, name: meta.title, type: meta.albumType, year: meta.year, cover: meta.cover || "" }],
      total: 1
    };
  }
  var tableMatch = String(html || "").match(/<table\b[^>]*class=["'][^"']*albumList[^"']*["'][^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) return { rows: [], total: 0 };
  var totalMatch = String(html).match(/Found\s+([\d,]+)\s+(?:matching\s+albums?|albums\s+matching\s+song\s+names?)/i);
  var total = totalMatch ? parseInt(totalMatch[1].replace(/,/g, ""), 10) : 0;
  var rows = [];
  var seen = {};
  var rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  var rm;
  while ((rm = rowRe.exec(tableMatch[1])) !== null) {
    if (/<th\b/i.test(rm[1])) continue;
    var cells = extractCells(rm[1]);
    var link = null;
    var slug = "";
    for (var i = 0; i < cells.length; i++) {
      link = findAlbumLink(cells[i].html);
      if (link) { slug = link.slug; break; }
    }
    if (!slug || seen[slug]) continue;
    seen[slug] = true;
    var year = 0;
    var type = "";
    var cover = "";
    for (var c = 0; c < cells.length; c++) {
      var t = cells[c].text;
      if (!year && /^(?:19|20)\d{2}$/.test(t)) year = parseInt(t, 10);
      if (!type && /^(gamerip|soundtrack|single|arrangement|remix|compilation|inspired by)/i.test(t)) type = t;
      if (!cover) {
        var img = cells[c].html.match(/<img\b[^>]*src=["']([^"']+)["']/i);
        if (img) cover = normalizeCoverUrl(img[1], base);
      }
    }
    if (!cover) {
      var rowImg = rm[1].match(/<img\b[^>]*src=["']([^"']+)["']/i);
      if (rowImg) cover = normalizeCoverUrl(rowImg[1], base);
    }
    rows.push({ slug: slug, name: link.label || slug, type: type, year: year, cover: cover });
  }
  return { rows: rows, total: total };
}

function parseAlbumMeta(html, slug, base) {
  var raw = String(html || "");
  var baseUrlValue = base || DEFAULT_BASE;
  var h2Match = raw.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i);
  var title = h2Match ? cleanText(h2Match[1]) : slug;

  var start = h2Match ? h2Match.index : 0;
  var endIdx = raw.indexOf('id="songlist"', start);
  var infoHtml = raw.slice(start, endIdx > start ? endIdx : start + 20000);
  var flat = stripToLines(infoHtml);

  function field(pattern) {
    var m = flat.match(pattern);
    return m ? cleanText(m[1]) : "";
  }

  var yearMatch = flat.match(/Year:\s*((?:19|20)\d{2})/);
  var countMatch = flat.match(/Number of Files:\s*([\d,]+)/);
  var descMatch = raw.match(/<h2>\s*Description\s*<\/h2>([\s\S]*?)(?:<h2\b|<div\b[^>]*id=["']songlist)/i);
  var description = descMatch ? stripToLines(descMatch[1]).replace(/\n/g, "\n\n") : "";

  var cover = "";
  var coverBox = raw.match(/<div\b[^>]*class=["'][^"']*albumImage[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  if (coverBox) {
    var aHref = coverBox[1].match(/<a\b[^>]*href=["']([^"']+)["']/i);
    var imgSrc = coverBox[1].match(/<img\b[^>]*src=["']([^"']+)["']/i);
    cover = (aHref && aHref[1]) || (imgSrc && imgSrc[1]) || "";
  }
  if (!cover) {
    var og = raw.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
      raw.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
    if (og) cover = og[1];
  }
  cover = normalizeCoverUrl(cover, baseUrlValue);

  var playlist = parsePlayerTracks(raw);
  var bySongId = {};
  for (var p = 0; p < playlist.length; p++) {
    var sid = String(playlist[p].songid || "");
    if (sid) bySongId[sid] = playlist[p];
  }

  var tracks = [];
  var seen = {};
  var currentDisc = 1;
  var songIdx = raw.indexOf('id="songlist"');
  if (songIdx !== -1) {
    var songHtml = raw.slice(songIdx);
    var rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    var rm;
    while ((rm = rowRe.exec(songHtml)) !== null) {
      if (rm[1].indexOf("songlist_header") !== -1) continue;
      var cells = extractCells(rm[1]);
      var headerText = cells.length === 1 ? cells[0].text : "";
      var discHeader = headerText.match(/^(?:Disc|Disk)\s+(\d+)/i);
      if (discHeader) { currentDisc = parseInt(discHeader[1], 10) || 1; continue; }
      if (/<th\b/i.test(rm[1]) && !cells.length) continue;
      var titleCell = findCell(cells, "album-track-title");
      var mPath = null;
      var link = null;
      if (titleCell) {
        var aMatch = titleCell.html.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (aMatch) {
          mPath = aMatch[1].match(/\/game-soundtracks\/album\/([^\/?#"']+\/[^?#"']+)/);
          if (mPath) link = { nativeId: mPath[1], label: cleanText(aMatch[2]) || cleanText(titleCell.html) };
        }
      }
      if (!link) {
        for (var c = 0; c < cells.length; c++) {
          var mA = cells[c].html.match(/<a\b[^>]*href=["']([^"']*\/game-soundtracks\/album\/[^"']+\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
          if (!mA) continue;
          var mm = mA[1].match(/\/game-soundtracks\/album\/([^\/?#"']+\/[^?#"']+)/);
          if (mm) { link = { nativeId: mm[1], label: cleanText(mA[2]) }; break; }
        }
      }
      if (!link || !link.nativeId || seen[link.nativeId]) continue;
      seen[link.nativeId] = true;

      var sidMatch = rm[1].match(/songid=["'](\d+)["']/);
      var sid = sidMatch ? sidMatch[1] : "";
      var pl = (sid && bySongId[sid]) ? bySongId[sid] : (playlist[tracks.length] || null);

      var numCell = findCell(cells, "album-track-number");
      var durCell = findCell(cells, "album-track-duration");
      var sizeCell = findCell(cells, "album-track-size");

      var disc = currentDisc;
      var number = 0;
      if (numCell) {
        var multi = numCell.text.match(/^(\d+)\s*[-.](\d{1,3})$/);
        if (multi && parseInt(multi[1], 10) <= 20 && numCell.text.indexOf("-") !== -1) {
          disc = parseInt(multi[1], 10);
          number = parseInt(multi[2], 10);
        } else {
          var nm = numCell.text.match(/^(\d+)/);
          if (nm) number = parseInt(nm[1], 10);
        }
      }
      if (!number && pl && typeof pl.track === "number") number = pl.track;
      if (!number) number = tracks.length + 1;

      var duration = "";
      if (durCell) {
        var dm = durCell.text.match(/^(\d{1,3}:\d{2}(?::\d{2})?)$/);
        if (dm) duration = dm[1];
      }
      if (!duration && pl && pl.length) duration = String(pl.length).trim();

      var mp3Url = "";
      if (pl && typeof pl.file === "string") {
        var cand = cleanHttpUrl("https://" + pl.file.replace(/^https?:\/\//i, ""));
        if (cand.indexOf("vgmtreasurechest.com/") !== -1) mp3Url = cand;
      }
      var mp3Size = sizeCell ? parseSizeBytes(sizeCell.text) : 0;

      var cleanName = pl && typeof pl.name === "string" && pl.name.trim() ? cleanText(pl.name) : (link.label || "");
      if (!cleanName) cleanName = cleanText(safeDecode(link.nativeId.split("/").pop())).replace(/\.mp3$/i, "");

      tracks.push({
        nativeId: link.nativeId,
        name: cleanName,
        number: number,
        duration: duration,
        durationSeconds: parseDurationSeconds(duration),
        disc: disc,
        songId: sid,
        mp3Url: mp3Url,
        mp3Size: mp3Size
      });
    }
  }

  var parts = [];
  var platforms = field(/Platforms:\s*([^\n]+)/);
  var albumType = field(/Album type:\s*([^\n]+)/);
  var developer = field(/Developed by:\s*([^\n]+)/);
  var publisher = field(/Published by:\s*([^\n]+)/);
  if (platforms) parts.push("Platforms: " + platforms);
  if (albumType) parts.push("Album type: " + albumType);
  if (developer) parts.push("Developed by: " + developer);
  if (publisher) parts.push("Published by: " + publisher);
  if (description) parts.push(description);

  return {
    slug: slug,
    title: title,
    year: yearMatch ? parseInt(yearMatch[1], 10) : 0,
    fileCount: countMatch ? parseInt(countMatch[1].replace(/,/g, ""), 10) : tracks.length,
    platforms: platforms,
    albumType: albumType,
    catalogNumber: field(/Catalog Number:\s*([^\n]+)/),
    developer: developer,
    publisher: publisher,
    dateAdded: field(/Date Added:\s*([^\n|]+)/),
    uploader: field(/Uploaded by:\s*([^\n]+)/),
    totalFilesize: field(/Total Filesize:\s*([^\n]+)/),
    description: description,
    summary: parts.join("\n"),
    cover: cover,
    tracks: tracks
  };
}

async function fetchAlbumMeta(context, slug) {
  var base = baseUrl(context);
  var result = await getPage(base + "/game-soundtracks/album/" + slug);
  return parseAlbumMeta(result.body, slug, base);
}

async function searchAlbumRows(context, q, filters, searchType) {
  var base = baseUrl(context);
  var sort = firstFilter(filters, "sort");
  var year = firstFilter(filters, "year");
  var url = base + "/search?search=" + encodeURIComponent(q) + "&type=" + (searchType || "album");
  if (sort && sort !== "relevance") url += "&sort=" + encodeURIComponent(sort);
  if (year) url += "&album_year=" + encodeURIComponent(year);
  var result = await getPage(url, { timeoutMs: 12000, retries: 0 });
  return parseSearchRows(result.body, result.finalUrl, base);
}

async function find(context, query) {
  var q = query && query.q ? String(query.q).trim() : "";
  var limit = query && query.limit ? Math.min(Math.max(query.limit, 1), 200) : 50;
  var offset = Math.max(0, parseInt((query && query.cursor) || "0", 10) || 0);
  var filters = (query && query.filters) || {};
  if (!q && !firstFilter(filters, "year")) return { items: [], nextCursor: "", state: "complete" };
  try {
    var parsed = await searchAlbumRows(context, q, filters, "album");
    var all = parsed.rows || [];
    var _seenAll = {};
    var _dedupedAll = [];
    for (var _iA = 0; _iA < all.length; _iA++) {
      var _slugA = all[_iA] && all[_iA].slug;
      if (_slugA && !_seenAll[_slugA]) {
        _seenAll[_slugA] = true;
        _dedupedAll.push(all[_iA]);
      }
    }
    var rows = _dedupedAll.slice(offset, offset + limit);
    var items = rows.map(function (row) {
      var fields = {};
      if (row.year) fields["caye.music:year"] = { kind: "number", number: row.year };
      var rt = mapReleaseType(row.type);
      if (rt) fields["caye.music:releaseType"] = { kind: "text", text: rt };
      var item = albumItem(row.slug, row.name, fields);
      item.equivalents = [sourceRefFor("album", row.slug)];
      var artwork = coverArtworkUrls(row.cover);
      if (artwork.length) item.artwork = artwork;
      return item;
    });
    var nextCursor = offset + rows.length < all.length ? String(offset + rows.length) : "";
    return { items: items, nextCursor: nextCursor, state: "complete" };
  } catch (e) {
    var params = "q=" + encodeURIComponent(q);
    var sort = firstFilter(filters, "sort");
    var year = firstFilter(filters, "year");
    if (sort && sort !== "relevance") params += "&sort=" + encodeURIComponent(sort);
    if (year) params += "&album_year=" + encodeURIComponent(year);
    var data = await getJson(MIRROR_BASE + "/api/search?" + params, 10000);
    var mall = Array.isArray(data.items) ? data.items : [];
    var fallback = mall.slice(offset, offset + limit).map(squidAlbumItem).filter(function (x) { return x !== null; });
    var mNext = offset + fallback.length < mall.length ? String(offset + fallback.length) : "";
    return { items: fallback, nextCursor: mNext, state: "complete" };
  }
}

async function browse(context, query) {
  var feed = query && query.feed ? String(query.feed) : "recent";
  var limit = query && query.limit ? Math.min(Math.max(query.limit, 1), 200) : 50;
  var page = parseInt((query && query.cursor) || "1", 10) || 1;
  var section = feed === "recent" ? "top100_newly_added" : "browse_all";
  var filters = (query && query.filters) || {};
  var year = firstFilter(filters, "year");
  var sort = firstFilter(filters, "sort");
  var params = "section=" + section + "&page=" + page;
  if (year) params += "&slug=" + encodeURIComponent(year);
  try {
    var data = await getJson(MIRROR_BASE + "/api/browse?" + params, 15000);
    var rows = Array.isArray(data.items) ? data.items : [];
    if (feed === "soundtracks") {
      rows = rows.filter(function (r) { return /soundtrack/i.test(r.albumType || ""); });
    } else if (feed === "gamerips") {
      rows = rows.filter(function (r) { return /gamerip/i.test(r.albumType || ""); });
    }
    var items = rows.slice(0, limit).map(squidAlbumItem).filter(function (x) { return x !== null; });
    var next = (data.pagination && data.pagination.nextPage) ? String(data.pagination.nextPage) : "";
    return { items: items, nextCursor: next, state: feed === "recent" ? "complete" : "partial" };
  } catch (e) {
    var base = baseUrl(context);
    var url = base + "/search?search=&type=album&page=" + page;
    if (sort && sort !== "relevance") url += "&sort=" + encodeURIComponent(sort);
    if (year) url += "&album_year=" + encodeURIComponent(year);
    var result = await getPage(url);
    var parsed = parseSearchRows(result.body, result.finalUrl, base);
    var list = parsed.rows;
    if (feed === "soundtracks") {
      list = list.filter(function (r) { return /soundtrack/i.test(r.type); });
    } else if (feed === "gamerips") {
      list = list.filter(function (r) { return /gamerip/i.test(r.type); });
    }
    var start = (page - 1) * limit;
    var fallback = list.slice(start, start + limit).map(function (row) {
      var fields = {};
      if (row.year) fields["caye.music:year"] = { kind: "number", number: row.year };
      var item = albumItem(row.slug, row.name, fields);
      var artwork = coverArtworkUrls(row.cover);
      if (artwork.length) item.artwork = artwork;
      return item;
    });
    var nextCur = start + fallback.length < list.length ? String(page + 1) : "";
    return { items: fallback, nextCursor: nextCur, state: "partial" };
  }
}

async function read(context, query) {
  var qNative = String((query && query.nativeId) || "").trim();
  var slug = albumSlug(qNative);
  if (!slug) {
    return {
      ref: { providerId: CATALOG_PROVIDER, type: (query && query.type) || "album", nativeId: qNative },
      kindId: (query && query.type) === "track" ? TRACK_KIND : ALBUM_KIND,
      name: "",
      fields: {},
      state: "missing"
    };
  }
  var album = await fetchAlbumMeta(context, slug);
  var artwork = coverArtworkUrls(album.cover);

  if (query.type === "track" || qNative.indexOf("/") !== -1) {
    var match = null;
    for (var i = 0; i < album.tracks.length; i++) {
      if (sameTrackId(album.tracks[i].nativeId, qNative)) {
        match = album.tracks[i];
        break;
      }
    }
    if (!match) {
      return {
        ref: { providerId: CATALOG_PROVIDER, type: "track", nativeId: qNative },
        kindId: TRACK_KIND,
        name: "",
        fields: {},
        state: "missing"
      };
    }
    var tItem = trackItem(match, album, artwork);
    tItem.ref.nativeId = qNative;
    tItem.summary = album.title;
    return tItem;
  }

  var item = albumItem(slug, album.title, albumFields(album), album.summary);
  item.ref.nativeId = qNative || slug;
  if (artwork.length) item.artwork = artwork;
  item.equivalents = [sourceRefFor("album", slug)];
  var details = (query && query.details) || [];
  if (details.indexOf("children") !== -1) {
    item.children = album.tracks.slice(0, 20000).map(function (t) {
      return trackItem(t, album, artwork);
    });
  } else {
    item.childCount = album.tracks.length;
  }
  return item;
}

function parseTrackPageStreams(html, base) {
  var raw = String(html || "");
  var out = { title: "", mp3: null, flac: null };
  var nameMatch = raw.match(/Song name:\s*<b>([\s\S]*?)<\/b>/i);
  if (nameMatch) out.title = cleanText(nameMatch[1]);

  function addFormat(url, blockHtml) {
    var clean = cleanHttpUrl(url);
    if (!clean || clean.indexOf("vgmtreasurechest.com/") === -1) return;
    var extMatch = clean.match(/\.(mp3|flac)(?:\?|$)/i);
    if (!extMatch) return;
    var fmt = extMatch[1].toLowerCase();
    if (out[fmt]) return;
    var size = parseSizeBytes(stripToLines(blockHtml));
    out[fmt] = { url: clean, size: size };
  }

  var pRe = /<p\b[^>]*class=["'][^"']*song-format[^"']*["'][^>]*>([\s\S]*?)<\/p>/gi;
  var pm;
  while ((pm = pRe.exec(raw)) !== null) {
    var aMatch = pm[1].match(/<a\b[^>]*href=["']([^"']+)["']/i);
    if (aMatch) addFormat(resolveUrl(decodeEntities(aMatch[1]), base), pm[1]);
  }
  if (!out.mp3) {
    var audio = raw.match(/<audio\b[^>]*src=["']([^"']+\.mp3[^"']*)["']/i);
    if (audio) addFormat(resolveUrl(decodeEntities(audio[1]), base), "");
  }
  return out;
}

async function resolveTrackStreams(context, nativeId) {
  var cleanId = trackNativeId(nativeId);
  var key = "streams:" + baseUrl(context) + ":" + cleanId;
  var cached = await cacheGetJson(key);
  if (cached && (cached.mp3 || cached.flac)) return cached;

  var base = baseUrl(context);
  var result = await getPage(trackPageUrl(base, cleanId));
  var streams = parseTrackPageStreams(result.body, base);
  if (!streams.mp3 && !streams.flac) {
    throw { code: "unavailable", message: "No audio download links found for this track on KHInsider." };
  }
  await cacheSetJson(key, streams, STREAM_TTL);
  return streams;
}

function orderedFormats(context) {
  var first = preferredFormat(context);
  var other = first === "mp3" ? "flac" : "mp3";
  return [
    { id: first, label: first === "mp3" ? "MP3" : "FLAC" },
    { id: other, label: other === "mp3" ? "MP3" : "FLAC" }
  ];
}

function futureIso(minutes) {
  return new Date(Date.now() + (minutes || 15) * 60 * 1000).toISOString();
}

function sourceSkeleton(format, expiresAt) {
  return {
    id: format,
    capabilities: ["audio"],
    origin: "http",
    expiresAt: expiresAt,
    tracks: [{ id: "audio", kind: "audio", language: "und", codec: format, label: format === "flac" ? "FLAC" : "MP3" }],
    ranges: [],
    container: format,
    choices: { quality: format }
  };
}

async function sourceSearch(context, query) {
  var q = query && query.q ? String(query.q).trim() : "";
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var limit = query && query.limit ? Math.min(Math.max(query.limit, 1), 200) : 20;
  var yearFilter = query && query.year ? String(query.year) : "";
  var filters = yearFilter ? { year: [yearFilter] } : {};
  try {
    var parsed = await searchAlbumRows(context, q, filters, "album");
    var rows = parsed.rows.slice(0, limit);
    return {
      items: rows.map(function (row) {
        var rec = { ref: sourceRefFor("album", row.slug), name: row.name };
        if (row.year > 0) rec.year = row.year;
        return rec;
      }),
      nextCursor: "",
      state: "complete"
    };
  } catch (e) {
    var data = await getJson(MIRROR_BASE + "/api/search?q=" + encodeURIComponent(q), 15000);
    var list = Array.isArray(data.items) ? data.items.slice(0, limit) : [];
    return {
      items: list.map(function (item) {
        var slug = squidSlug(item);
        if (!slug) return null;
        var rec = { ref: sourceRefFor("album", slug), name: item.title || slug };
        var y = parseInt(item.year, 10);
        if (y > 0) rec.year = y;
        return rec;
      }).filter(function (x) { return x !== null; }),
      nextCursor: "",
      state: "complete"
    };
  }
}

async function sourceRead(context, ref) {
  var rawId = String((ref && ref.nativeId) || "").trim();
  if (!rawId) {
    var emptyRef = sourceRefFor(ref && ref.type === "track" ? "track" : "album", "unknown");
    if (ref && ref.providerId) emptyRef.providerId = ref.providerId;
    return { ref: emptyRef, name: "Unknown" };
  }
  var isTrack = (ref && ref.type === "track") || rawId.indexOf("/") !== -1 || rawId.indexOf("/game-soundtracks/album/") !== -1;
  var base = baseUrl(context);
  if (isTrack && rawId.indexOf("/") !== -1) {
    var cleanId = trackNativeId(rawId);
    var result = await getPage(trackPageUrl(base, cleanId));
    var streams = parseTrackPageStreams(result.body, base);
    var name = streams.title || cleanText(safeDecode(cleanId.split("/").pop())).replace(/\.(mp3|flac)$/i, "");
    if (!name) throw { code: "not-found", message: "Track not found on KHInsider." };
    var tRef = sourceRefFor("track", cleanId);
    if (ref && ref.providerId) tRef.providerId = ref.providerId;
    return { ref: tRef, name: name };
  }
  var slug = albumSlug(rawId);
  if (!slug) throw { code: "not-found", message: "Album not found on KHInsider." };
  var meta = await fetchAlbumMeta(context, slug);
  var aRef = sourceRefFor("album", slug);
  if (ref && ref.providerId) aRef.providerId = ref.providerId;
  var rec = { ref: aRef, name: meta.title || slug };
  if (meta.year > 0) rec.year = meta.year;
  return rec;
}

async function sourceList(context, ref) {
  var rawId = String((ref && ref.nativeId) || "").trim();
  var choices = { quality: orderedFormats(context) };
  if (!rawId) return { installments: [], choices };
  if (rawId.indexOf("/") !== -1) {
    var cleanId = trackNativeId(rawId);
    var rec = await sourceRead(context, { type: "track", nativeId: cleanId });
    return {
      installments: [{ number: 1, name: rec.name, ref: sourceRefFor("track", cleanId) }],
      choices: choices
    };
  }
  var slug = albumSlug(rawId);
  var meta = await fetchAlbumMeta(context, slug);
  return {
    installments: meta.tracks.slice(0, 20000).map(function (t, idx) {
      return {
        number: idx + 1,
        name: t.name,
        ref: sourceRefFor("track", t.nativeId)
      };
    }),
    choices: choices
  };
}

async function sourceFind(context, ref) {
  var rawId = String((ref && ref.nativeId) || "");
  if (!ref || (!rawId.match(/\//) && ref.type !== "track")) {
    return { items: [], state: "missing" };
  }
  var cleanId = trackNativeId(rawId);
  if (cleanId.indexOf("/") === -1) return { items: [], state: "missing" };
  var streams = await resolveTrackStreams(context, cleanId);
  var formats = orderedFormats(context).map(function (f) { return f.id; });
  var expiresAt = futureIso(15);
  var items = formats.filter(function (fmt) { return Boolean(streams[fmt]); }).map(function (fmt) {
    return sourceSkeleton(fmt, expiresAt);
  });
  return { items: items, state: items.length ? "complete" : "missing" };
}

async function sourceResolve(context, input) {
  var ref = (input && input.ref) || {};
  var rawId = String(ref.nativeId || "");
  if (!rawId) {
    var probeFormat = preferredFormat(context);
    var probeHandleRes = await caye.http({ url: baseUrl(context) + "/", mode: "handle", timeoutMs: 15000 });
    if (!probeHandleRes || !probeHandleRes.handle) {
      throw { code: "unavailable", message: "Could not open audio stream handle." };
    }
    var ph = probeHandleRes.handle;
    var phExp = ph.expiresAt;
    var phExpTime = phExp ? Date.parse(phExp) : NaN;
    if (!isFinite(phExpTime) || phExpTime <= Date.now() + 1000) phExp = futureIso(30);
    else if (phExpTime > Date.now() + 23 * 3600 * 1000) phExp = new Date(Date.now() + 23 * 3600 * 1000).toISOString();
    var probeOut = {
      id: String((input && input.sourceId) || probeFormat),
      capabilities: ["audio"],
      origin: "http",
      expiresAt: phExp,
      handle: ph,
      tracks: [{ id: "audio", kind: "audio", language: "und", codec: probeFormat, label: probeFormat === "flac" ? "FLAC" : "MP3" }],
      ranges: [],
      container: probeFormat,
      choices: { quality: probeFormat }
    };
    if (ph.size > 0 && isFinite(ph.size)) probeOut.size = Math.round(ph.size);
    return probeOut;
  }
  var cleanId = trackNativeId(rawId);
  if (cleanId.indexOf("/") === -1) {
    throw { code: "not-found", message: "Invalid KHInsider track reference." };
  }
  var reqId = String((input && input.sourceId) || "");
  var wantFormat = reqId === "flac" || reqId.indexOf("flac") !== -1 ? "flac" : (reqId === "mp3" ? "mp3" : preferredFormat(context));
  var streams = await resolveTrackStreams(context, cleanId);
  var chosen = streams[wantFormat] || streams.mp3 || streams.flac;
  if (!chosen || !chosen.url) {
    throw { code: "unavailable", message: "No playable stream available for this track." };
  }
  var res = await caye.http({ url: chosen.url, mode: "handle", timeoutMs: 30000 });
  if (!res || !res.handle) {
    throw { code: "unavailable", message: "Could not open audio stream handle." };
  }
  var actualFormat = /\.flac(?:\?|$)/i.test(chosen.url) ? "flac" : "mp3";
  var exp = res.handle.expiresAt;
  var expTime = exp ? Date.parse(exp) : NaN;
  if (!isFinite(expTime) || expTime <= Date.now() + 1000) exp = futureIso(30);
  else if (expTime > Date.now() + 23 * 3600 * 1000) exp = new Date(Date.now() + 23 * 3600 * 1000).toISOString();
  var out = {
    id: String((input && input.sourceId) || wantFormat),
    capabilities: ["audio"],
    origin: "http",
    expiresAt: exp,
    handle: res.handle,
    tracks: [{ id: "audio", kind: "audio", language: "und", codec: actualFormat, label: actualFormat === "flac" ? "FLAC" : "MP3" }],
    ranges: [],
    container: actualFormat,
    choices: { quality: actualFormat }
  };
  var size = res.handle.size > 0 ? res.handle.size : (chosen.size || 0);
  if (size > 0 && isFinite(size)) out.size = Math.round(size);
  return out;
}

function cleanMusicTitle(raw) {
  return String(raw || "")
    .replace(/\s*[([](?:[^)\]]*\b(?:deluxe|edition|remaster(?:ed)?|expanded|bonus)\b[^)\]]*)[)\]]/gi, "")
    .replace(/[()[\]{}|"~?\\^!]/g, " ")
    .replace(/\s+-\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normMatch(raw) {
  return cleanMusicTitle(raw).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function matchScore(candidateNorm, queryRaw) {
  var qn = normMatch(queryRaw);
  if (!qn || !candidateNorm) return 0;
  if (candidateNorm === qn) return 1;
  var qTokens = qn.split(" ").filter(function (t) { return t.length > 0; });
  if (!qTokens.length) return 0;
  var cTokens = candidateNorm.split(" ");
  var hit = 0;
  for (var i = 0; i < qTokens.length; i++) {
    var qt = qTokens[i];
    for (var j = 0; j < cTokens.length; j++) {
      if (cTokens[j] === qt || (qt.length >= 4 && cTokens[j].indexOf(qt) !== -1)) { hit++; break; }
    }
  }
  var score = hit / qTokens.length;
  if (candidateNorm.indexOf(qn) !== -1) score = Math.min(1, score + 0.2);
  if (candidateNorm === qn || candidateNorm.replace(/\b(the|of|a|in)\b/g, "").replace(/\s+/g, " ").trim() === qn.replace(/\b(the|of|a|in)\b/g, "").replace(/\s+/g, " ").trim()) {
    score = Math.max(score, 0.95);
  }
  return score;
}

function rankAlbumRows(albums, queryText) {
  var scored = albums.map(function (a, idx) {
    return { row: a, score: matchScore(normMatch(a.name), queryText), idx: idx };
  });
  scored.sort(function (a, b) {
    if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
    return a.idx - b.idx;
  });
  var hasGood = scored.some(function (x) { return x.score >= 0.5; });
  var filtered = hasGood ? scored.filter(function (x) { return x.score >= 0.3; }) : scored;
  return filtered.map(function (x) { return x.row; });
}

function trackMatchScore(trackNorm, queryRaw) {
  if (!trackNorm) return 0;
  var base = matchScore(trackNorm, queryRaw);
  var qn = normMatch(queryRaw);
  if (!qn) return base;
  if (qn.indexOf(trackNorm) !== -1 && trackNorm.length >= 3) {
    base = Math.max(base, trackNorm === qn ? 1 : 0.88);
  }
  var cTokens = trackNorm.split(" ");
  var qTokens = qn.split(" ");
  var hit = 0;
  for (var i = 0; i < cTokens.length; i++) {
    var ct = cTokens[i];
    for (var j = 0; j < qTokens.length; j++) {
      if (qTokens[j] === ct || (ct.length >= 4 && qTokens[j].indexOf(ct) !== -1)) { hit++; break; }
    }
  }
  if (hit > 0) {
    var recall = hit / cTokens.length;
    var prec = hit / qTokens.length;
    base = Math.max(base, 0.65 * recall + 0.35 * prec);
  }
  return base;
}

var STOP_TOKENS = { "of": 1, "the": 1, "a": 1, "an": 1, "in": 1, "on": 1, "to": 1, "for": 1, "and": 1 };

function phraseTrackScore(trackNorm, phraseRaw) {
  var qn = normMatch(phraseRaw);
  if (!trackNorm || !qn) return 0;
  if (trackNorm === qn) return 1;
  if (qn.length >= 3 && trackNorm.indexOf(qn) !== -1) return 0.95;
  if (trackNorm.length >= 3 && qn.indexOf(trackNorm) !== -1) return 0.85;
  var qAll = qn.split(" ");
  var cAll = trackNorm.split(" ");
  var qCont = [];
  var cCont = [];
  var i, j;
  for (i = 0; i < qAll.length; i++) {
    if (!STOP_TOKENS[qAll[i]]) qCont.push(qAll[i]);
  }
  for (i = 0; i < cAll.length; i++) {
    if (!STOP_TOKENS[cAll[i]]) cCont.push(cAll[i]);
  }
  if (!qCont.length) qCont = qAll;
  if (!cCont.length) cCont = cAll;
  var cMap = {};
  for (i = 0; i < cCont.length; i++) cMap[cCont[i]] = (cMap[cCont[i]] || 0) + 1;
  var shared = 0;
  var seenQ = {};
  for (i = 0; i < qCont.length; i++) {
    var k = qCont[i];
    if (seenQ[k]) continue;
    seenQ[k] = true;
    var cnt = cMap[k] || 0;
    if (!cnt && k.length >= 4) {
      for (j = 0; j < cCont.length; j++) {
        if (cCont[j].indexOf(k) !== -1) { cnt = 1; break; }
      }
    }
    if (cnt > 0) shared++;
  }
  var uq = Object.keys(seenQ).length || 1;
  var ucMap = {};
  for (i = 0; i < cCont.length; i++) ucMap[cCont[i]] = true;
  var uc = Object.keys(ucMap).length || 1;
  return (2 * shared) / (uq + uc);
}

function scoreTracksByPhrase(meta, phraseRaw) {
  var out = [];
  var tracks = meta.tracks || [];
  for (var i = 0; i < tracks.length; i++) {
    if (tracks[i].mp3Size && tracks[i].mp3Size < 120000) continue;
    var s = phraseTrackScore(normMatch(tracks[i].name), phraseRaw);
    if (s >= 0.6) out.push({ track: tracks[i], score: s });
  }
  out.sort(function (a, b) { return b.score - a.score || (a.track.number || 0) - (b.track.number || 0); });
  return out.slice(0, 4);
}

function scoreTracksInAlbum(meta, queryTitle) {
  var out = [];
  var tracks = meta.tracks || [];
  for (var i = 0; i < tracks.length; i++) {
    var s = trackMatchScore(normMatch(tracks[i].name), queryTitle);
    if (s >= 0.6) out.push({ track: tracks[i], score: s });
  }
  out.sort(function (a, b) { return b.score - a.score || (a.track.number || 0) - (b.track.number || 0); });
  return out.slice(0, 4);
}

function cleanFormatWords(text) {
  return String(text || "").replace(/\b(mp3|flac)\b/gi, " ").replace(/\s+/g, " ").trim();
}

function songPhraseCandidates(text) {
  var cleaned = cleanMusicTitle(cleanFormatWords(text))
    .replace(/\s*[([](?:album version|original mix|radio edit|single mix)[)\]]/gi, " ")
    .replace(/^["']+|["']+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  var out = [];
  function push(s) {
    s = String(s || "").replace(/^["']+|["']+$/g, "").replace(/\s+/g, " ").trim();
    if (s.length < 2 || s.length > 150) return;
    for (var i = 0; i < out.length; i++) {
      if (normMatch(out[i]) === normMatch(s)) return;
    }
    out.push(s);
  }
  push(cleaned);
  var dashParts = cleaned.split(/\s+[-–—]\s+/);
  if (dashParts.length > 1 && dashParts[dashParts.length - 1].trim().length >= 2) {
    push(dashParts[dashParts.length - 1]);
  } else {
    var words = cleaned.split(" ");
    if (words.length >= 4) {
      push(words.slice(0, 3).join(" "));
      push(words.slice(0, 2).join(" "));
    } else if (words.length === 3) {
      if (!STOP_TOKENS[words[0].toLowerCase()]) push(words.slice(-2).join(" "));
      push(words.slice(0, 2).join(" "));
    }
  }
  return out.slice(0, 3);
}

function albCtxScore(an, ctxText) {
  return 0.5 * matchScore(an, ctxText) + 0.5 * phraseTrackScore(an, ctxText);
}

function fetchAlbumMetaTimed(context, slug, timeoutMs) {
  var base = baseUrl(context);
  return getPage(base + "/game-soundtracks/album/" + slug, { timeoutMs: timeoutMs || 9000, retries: 0 }).then(function (r) {
    return parseAlbumMeta(r.body, slug, base);
  });
}

async function findTextTrackHits(context, textNeedle, albumHint, fmtWant, query, capT) {
  var phrases = songPhraseCandidates(textNeedle);
  if (!phrases.length) return [];
  var searches = phrases.map(function (p) {
    return searchAlbumRows(context, '"' + p + '"', {}, "song").then(function (r) { return r.rows || []; }).catch(function () { return []; });
  });
  var results = await Promise.all(searches);
  var fullNorm = normMatch(textNeedle);
  var map = {};
  for (var pi = 0; pi < results.length; pi++) {
    var rows = results[pi];
    var phrase = phrases[pi];
    var leftover = fullNorm.replace(normMatch(phrase), " ").replace(/\s+/g, " ").trim();
    var pBonus = pi === 0 ? 0.6 : pi === 1 ? 0.25 : 0.15;
    for (var ri = 0; ri < rows.length; ri++) {
      var row = rows[ri];
      if (!row || !row.slug || !row.name) continue;
      var an = normMatch(row.name);
      var sBase = leftover ? (0.8 * albCtxScore(an, leftover) + 0.2 * matchScore(an, textNeedle)) : matchScore(an, textNeedle);
      if (albumHint) sBase = Math.max(sBase, albCtxScore(an, albumHint));
      var score = sBase + pBonus;
      if (!map[row.slug] || score > map[row.slug].score || (Math.abs(score - map[row.slug].score) < 0.001 && pi < map[row.slug].pIdx)) {
        map[row.slug] = { row: row, phrase: phrase, score: score, pIdx: pi, rIdx: ri };
      }
    }
  }
  var pool = Object.keys(map).map(function (k) { return map[k]; });
  pool.sort(function (a, b) {
    if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
    if (a.pIdx !== b.pIdx) return a.pIdx - b.pIdx;
    return a.rIdx - b.rIdx;
  });

  var minScore = pool.length && pool[0].pIdx === 0 && pool[0].score >= 0.55 ? 0.5 : 0.25;
  var cands = pool.filter(function (c) { return c.score >= minScore; }).slice(0, 6);
  if (!cands.length) cands = pool.slice(0, 4);
  if (!cands.length) return [];

  var metas = new Array(cands.length);
  var failedIdx = [];
  for (var w = 0; w < cands.length; w += 3) {
    if (w > 0) await pauseMs(200);
    var slice = cands.slice(w, w + 3);
    var part = await Promise.all(slice.map(function (c, off) {
      return fetchAlbumMetaTimed(context, c.row.slug, 9000).then(function (m) { return { idx: w + off, meta: m, cand: c }; }).catch(function () { return { idx: w + off, meta: null, cand: c }; });
    }));
    for (var k = 0; k < part.length; k++) {
      metas[part[k].idx] = part[k].meta ? { meta: part[k].meta, cand: part[k].cand } : null;
      if (!part[k].meta) failedIdx.push(part[k].idx);
    }
  }
  for (var fi2 = 0; fi2 < failedIdx.length && fi2 < 2; fi2++) {
    var ridx = failedIdx[fi2];
    await pauseMs(700);
    try {
      var rm = await fetchAlbumMetaTimed(context, cands[ridx].row.slug, 6000);
      if (rm) metas[ridx] = { meta: rm, cand: cands[ridx] };
    } catch (e) {}
  }

  var allHits = [];
  for (var mi = 0; mi < metas.length; mi++) {
    var entry = metas[mi];
    if (!entry || !entry.meta || !entry.meta.tracks || !entry.meta.tracks.length) continue;
    var arr = scoreTracksByPhrase(entry.meta, entry.cand.phrase).map(function (h) {
      var tFull = trackMatchScore(normMatch(h.track.name), textNeedle);
      return { track: h.track, score: 0.75 * h.score + 0.25 * tFull, meta: entry.meta, aScore: entry.cand.score };
    });
    arr.sort(function (a, b) { return b.score - a.score || (a.track.number || 0) - (b.track.number || 0); });
    allHits = allHits.concat(arr);
  }

  allHits.sort(function (a, b) {
    if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
    if (Math.abs(b.aScore - a.aScore) > 0.001) return b.aScore - a.aScore;
    return (a.track.number || 0) - (b.track.number || 0);
  });

  var filtered = [];
  var seenId = {};
  var titleCounts = {};
  var topScore = allHits.length ? allHits[0].score : 0;
  var titleCap = Math.max(1, Math.min(capT, 4));
  for (var fi = 0; fi < allHits.length; fi++) {
    var hit = allHits[fi];
    if (hit.score < Math.max(0.72, topScore - 0.15)) continue;
    if (seenId[hit.track.nativeId]) continue;
    if (!hit.track.mp3Url) continue;
    var keyTitle = normMatch(hit.track.name);
    if ((titleCounts[keyTitle] || 0) >= titleCap) continue;
    seenId[hit.track.nativeId] = true;
    titleCounts[keyTitle] = (titleCounts[keyTitle] || 0) + 1;
    filtered.push(hit);
    if (filtered.length >= capT) break;
  }

  var byAlbum = {};
  var albumOrder = [];
  for (var gi = 0; gi < filtered.length; gi++) {
    var slug = filtered[gi].meta.slug || albumSlug(filtered[gi].track.nativeId);
    if (!byAlbum[slug]) {
      byAlbum[slug] = { meta: filtered[gi].meta, tracks: [] };
      albumOrder.push(slug);
    }
    byAlbum[slug].tracks.push(filtered[gi].track);
  }

  var queues = {};
  for (var ai = 0; ai < albumOrder.length; ai++) {
    var grp = byAlbum[albumOrder[ai]];
    var opts = await tracksToDirectOptions(context, grp.tracks, grp.meta, fmtWant, grp.tracks.length, query, false, false);
    var q = [];
    for (var oi = 0; oi < opts.length; oi++) q.push(opts[oi]);
    queues[albumOrder[ai]] = { opts: q, idx: 0 };
  }

  var finalOut = [];
  for (var ri2 = 0; ri2 < filtered.length && finalOut.length < capT; ri2++) {
    var fslug = filtered[ri2].meta.slug || albumSlug(filtered[ri2].track.nativeId);
    var qobj = queues[fslug];
    if (qobj && qobj.idx < qobj.opts.length) finalOut.push(qobj.opts[qobj.idx++]);
  }
  return finalOut.slice(0, Math.min(capT, 200));
}

function fieldEntries(fields) {
  if (!fields || typeof fields !== "object") return [];
  if (Array.isArray(fields)) {
    return fields.map(function (entry) {
      return entry && typeof entry === "object" ? { key: String(entry.field || ""), val: entry.value } : null;
    }).filter(function (x) { return x !== null; });
  }
  return Object.keys(fields).map(function (k) { return { key: k, val: fields[k] }; });
}

function valueText(val) {
  if (typeof val === "string") return val.trim();
  if (!val || typeof val !== "object") return "";
  if (val.kind === "text" && typeof val.text === "string") return val.text.trim();
  return "";
}

function valueNumber(val) {
  if (!val || typeof val !== "object") return 0;
  if (val.kind === "number" && typeof val.number === "number") return val.number;
  return 0;
}

function khiNativeFromItem(item) {
  if (!item || typeof item !== "object") return { nativeId: "", type: "" };
  var refs = [];
  if (Array.isArray(item.links)) {
    for (var l = 0; l < item.links.length; l++) {
      if (item.links[l] && item.links[l].ref) refs.push(item.links[l].ref);
    }
  }
  if (Array.isArray(item.refs)) refs = refs.concat(item.refs);
  if (Array.isArray(item.providerRefs)) refs = refs.concat(item.providerRefs);
  if (item.ref && typeof item.ref === "object") refs.push(item.ref);
  for (var r = 0; r < refs.length; r++) {
    var pr = refs[r];
    if (!pr) continue;
    var pid = String(pr.providerId || "");
    if (pid.indexOf("v.khinsiderplugin") === 0) {
      var nid = String(pr.nativeId || "");
      return { nativeId: nid, type: String(pr.type || (nid.indexOf("/") !== -1 ? "track" : "album")) };
    }
  }
  return { nativeId: "", type: "" };
}

async function getLibraryItem(itemId) {
  try {
    var raw = await caye.request("getItem", { path: { itemId: itemId } });
    return raw && raw.item && typeof raw.item === "object" ? raw.item : raw;
  } catch (e) {
    try {
      var raw2 = await caye.request("getItem", { itemId: itemId });
      return raw2 && raw2.item && typeof raw2.item === "object" ? raw2.item : raw2;
    } catch (e2) {}
  }
  return null;
}

async function resolveTargetInfo(context, itemId) {
  var out = { title: "", artist: "", year: 0, kindId: "", nativeId: "", type: "", albumTitle: "", albumNativeId: "" };
  if (!itemId || !caye || typeof caye.request !== "function") return out;
  var item = await getLibraryItem(itemId);
  if (!item || typeof item !== "object") return out;

  var title = typeof item.name === "string" ? item.name : (typeof item.title === "string" ? item.title : "");
  if (title) out.title = title.trim();
  out.kindId = String(item.kindId || item.kind || "");

  var ownRef = khiNativeFromItem(item);
  out.nativeId = ownRef.nativeId;
  out.type = ownRef.type;

  var entries = fieldEntries(item.fields);
  for (var i = 0; i < entries.length; i++) {
    var k = entries[i].key;
    var v = entries[i].val;
    if (!out.title && (k.endsWith(":title") || k === "title")) out.title = valueText(v);
    if (!out.artist && (k.endsWith(":albumArtist") || k.endsWith(":artist"))) {
      var art = valueText(v);
      if (art) out.artist = art;
    }
    if (!out.year && k.endsWith(":year")) out.year = valueNumber(v);
  }

  if (item.parentId) {
    var parent = await getLibraryItem(String(item.parentId));
    if (parent && typeof parent === "object") {
      out.albumTitle = typeof parent.name === "string" ? parent.name.trim() : "";
      var pRef = khiNativeFromItem(parent);
      if (pRef.nativeId && pRef.nativeId.indexOf("/") === -1) out.albumNativeId = pRef.nativeId;
    }
  }
  if (!out.albumTitle && (out.kindId === ALBUM_KIND || out.type === "album")) out.albumTitle = out.title;
  return out;
}

function sanitizeFileName(name) {
  return String(name || "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 180);
}

function safePathPart(name) {
  return sanitizeFileName(name).replace(/\.+$/g, "").slice(0, 100);
}

function fileNameFromUrl(url, fallbackTitle, fmt) {
  var last = String(url || "").split("/").pop().split("?")[0];
  var decoded = safeDecode(safeDecode(last));
  if (decoded && /\.(mp3|flac)$/i.test(decoded)) return sanitizeFileName(decoded);
  return sanitizeFileName((fallbackTitle || "track") + "." + fmt);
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

async function optionIdFor(fmt, trackId) {
  var plain = fmt + ":" + trackId;
  if (plain.length <= 200) return plain;
  var id = "kh" + shortHash(plain) + shortHash(plain.slice(7));
  await cacheSetJson("optid:" + id, { fmt: fmt, nativeId: trackId }, 604800);
  return id;
}

async function parseOptionId(optionId) {
  var s = String(optionId || "");
  if (s.indexOf("mp3:") === 0 || s.indexOf("flac:") === 0) {
    var idx = s.indexOf(":");
    return { fmt: s.slice(0, idx), nativeId: s.slice(idx + 1) };
  }
  if (s.indexOf("kh") === 0) {
    var hit = await cacheGetJson("optid:" + s);
    if (hit && hit.nativeId) return hit;
  }
  var m = s.match(/\/game-soundtracks\/album\/([^\s?#]+\/[^\s?#]+)/i);
  if (m) return { fmt: /\.flac(?:\?|$)/i.test(s) ? "flac" : "", nativeId: m[1] };
  return null;
}

function buildDirectOption(params) {
  var fmt = params.fmt;
  var url = params.url;
  var trackId = params.trackId;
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
    facts: [],
    availability: "available",
    eligible: true,
    reasons: [],
    confirmed: Boolean(params.confirmed),
    best: Boolean(params.best),
    group: params.group || albumSlug(trackId),
    pageUrl: params.pageUrl
  };
  if (params.size > 0 && isFinite(params.size)) {
    opt.size = Math.round(params.size);
    opt.files[0].size = opt.size;
  }
  return opt;
}

async function headContentLength(url) {
  try {
    var res = await caye.http({ url: url, method: "HEAD", headers: CDN_HEADERS, timeoutMs: 6000 });
    if (res && res.status >= 200 && res.status < 300) {
      var hdrs = res.headers || {};
      var cl = hdrs["content-length"] || hdrs["Content-Length"] || hdrs["CONTENT-LENGTH"] || "0";
      var len = parseInt(cl, 10);
      return { ok: true, size: len > 0 ? len : 0 };
    }
  } catch (e) {}
  return { ok: false, size: 0 };
}

async function batchCheckFlac(urls) {
  var result = {};
  var capped = urls.slice(0, 80);
  for (var i = 0; i < capped.length; i += 5) {
    var slice = capped.slice(i, i + 5);
    var checks = slice.map(function (u) {
      var key = "flacok:" + u;
      return cacheGetJson(key).then(function (cached) {
        if (cached && typeof cached.ok === "boolean") return cached;
        return headContentLength(u).then(function (fresh) {
          return cacheSetJson(key, fresh, 86400).then(function () { return fresh; });
        });
      }).then(function (res) {
        return { url: u, ok: res.ok, size: res.size || 0 };
      });
    });
    var done = await Promise.all(checks);
    for (var d = 0; d < done.length; d++) result[done[d].url] = done[d];
  }
  return result;
}

async function tracksToDirectOptions(context, tracks, meta, fmtWant, cap, query, isBatch, confirmed) {
  var base = baseUrl(context);
  var candidates = tracks.slice(0, cap);
  var wantFlac = fmtWant === "flac";
  var flacMap = {};
  if (wantFlac) {
    var flacUrls = [];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].mp3Url) {
        var fUrl = candidates[i].mp3Url.replace(/\.mp3(?:\?.*)?$/i, ".flac");
        candidates[i]._flacCandidate = fUrl;
        flacUrls.push(fUrl);
      }
    }
    if (flacUrls.length) flacMap = await batchCheckFlac(flacUrls);
  }

  var albumFolder = safePathPart(meta ? meta.title : albumSlug(candidates[0] ? candidates[0].nativeId : ""));
  var out = [];
  for (var j = 0; j < candidates.length; j++) {
    var t = candidates[j];
    var chosenFmt = wantFlac ? "flac" : "mp3";
    var chosenUrl = "";
    var chosenSize = 0;
    if (wantFlac && t._flacCandidate && flacMap[t._flacCandidate] && flacMap[t._flacCandidate].ok) {
      chosenFmt = "flac";
      chosenUrl = t._flacCandidate;
      chosenSize = flacMap[t._flacCandidate].size || 0;
    } else if (t.mp3Url) {
      chosenFmt = "mp3";
      chosenUrl = t.mp3Url;
      chosenSize = t.mp3Size || 0;
    } else {
      continue;
    }
    chosenUrl = cleanHttpUrl(chosenUrl);
    if (!chosenUrl) continue;
    var id = await optionIdFor(chosenFmt, t.nativeId);
    var labelTitle = meta && meta.title ? meta.title + " - " : "";
    var fileName = fileNameFromUrl(chosenUrl, t.name, chosenFmt);
    out.push(buildDirectOption({
      id: id,
      name: sanitizeFileName(labelTitle + t.name + " [" + chosenFmt.toUpperCase() + "]"),
      fmt: chosenFmt,
      url: chosenUrl,
      trackId: t.nativeId,
      fileName: fileName,
      folder: albumFolder,
      size: chosenSize,
      group: meta ? meta.slug : albumSlug(t.nativeId),
      pageUrl: trackPageUrl(base, t.nativeId),
      itemIds: !isBatch && query && query.itemId ? [query.itemId] : [],
      best: false,
      confirmed: false
    }));
  }
  return out;
}

async function singleTrackOptions(context, trackId, query, fmtWant, limit) {
  var cleanId = trackNativeId(trackId);
  var streams = await resolveTrackStreams(context, cleanId);
  var base = baseUrl(context);
  var pageUrl = trackPageUrl(base, cleanId);
  var formats = fmtWant === "flac" ? ["flac", "mp3"] : ["mp3", "flac"];
  var chosenOrder = formats.filter(function (f) { return Boolean(streams[f]); });
  var maxOut = limit && limit > 0 ? Math.min(limit, 2) : 2;
  var out = [];
  for (var i = 0; i < chosenOrder.length && out.length < maxOut; i++) {
    var fmt = chosenOrder[i];
    var info = streams[fmt];
    var title = streams.title || fileNameFromUrl(info.url, "", fmt).replace(/\.(mp3|flac)$/i, "");
    var fileName = fileNameFromUrl(info.url, title, fmt);
    var id = await optionIdFor(fmt, cleanId);
    out.push(buildDirectOption({
      id: id,
      name: sanitizeFileName(title + " [" + fmt.toUpperCase() + "]"),
      fmt: fmt,
      url: info.url,
      trackId: cleanId,
      fileName: fileName,
      folder: "",
      size: info.size || 0,
      group: albumSlug(cleanId),
      pageUrl: pageUrl,
      itemIds: query && query.itemId ? [query.itemId] : [],
      best: false,
      confirmed: false
    }));
  }
  return out;
}

async function acquisitionFind(context, query) {
  query = query || {};
  var text = query.text ? String(query.text).trim() : "";
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 0;
  var wantFlac = preferredFormat(context) === "flac" || /\bflac\b/i.test(text);
  var fmtWant = wantFlac ? "flac" : "mp3";

  var info = await resolveTargetInfo(context, query.itemId);
  var nativeTarget = info.nativeId;
  var isTrackTarget = info.type === "track" || info.kindId === TRACK_KIND || (nativeTarget && nativeTarget.indexOf("/") !== -1);

  if (nativeTarget && (isTrackTarget || nativeTarget.indexOf("/") !== -1)) {
    var tid = nativeTarget.indexOf("/") !== -1 ? trackNativeId(nativeTarget) : "";
    if (tid) {
      var tOpts = await singleTrackOptions(context, tid, query, fmtWant, limit);
      if (tOpts.length) {
        var _seenT = {};
        var _dedupedT = [];
        for (var _iT = 0; _iT < tOpts.length; _iT++) {
          var _idT = tOpts[_iT].id;
          if (!_seenT[_idT]) { _seenT[_idT] = true; _dedupedT.push(tOpts[_iT]); }
        }
        return { items: _dedupedT, state: "complete" };
      }
    }
  }

  if (isTrackTarget && !nativeTarget && info.albumNativeId) {
    var pMeta = await fetchAlbumMeta(context, info.albumNativeId).catch(function () { return null; });
    if (pMeta && pMeta.tracks.length) {
      var tQuery0 = info.title || text;
      var scoredP = scoreTracksInAlbum(pMeta, tQuery0);
      if (scoredP.length) {
        var optsP = await tracksToDirectOptions(context, scoredP.map(function (x) { return x.track; }), pMeta, fmtWant, scoredP.length, query, false, scoredP[0].score >= 0.85);
        var _seenP = {};
        var _dedupedP = [];
        for (var _iP = 0; _iP < optsP.length; _iP++) {
          var _idP = optsP[_iP].id;
          if (!_seenP[_idP]) { _seenP[_idP] = true; _dedupedP.push(optsP[_iP]); }
        }
        return { items: _dedupedP.slice(0, limit || 10), state: _dedupedP.length ? "complete" : "partial" };
      }
    }
  }

  if (nativeTarget && !isTrackTarget && nativeTarget.indexOf("/") === -1) {
    var meta = await fetchAlbumMeta(context, albumSlug(nativeTarget));
    var cap = limit || Math.min(meta.tracks.length || 1, 200);
    var opts = await tracksToDirectOptions(context, meta.tracks, meta, fmtWant, cap, query, true, true);
    var _seenO = {};
    var _dedupedO = [];
    for (var _iO = 0; _iO < opts.length; _iO++) {
      var _idO = opts[_iO].id;
      if (!_seenO[_idO]) { _seenO[_idO] = true; _dedupedO.push(opts[_iO]); }
    }
    return { items: _dedupedO.slice(0, 200), state: _dedupedO.length ? "complete" : "partial" };
  }

  if (isTrackTarget) {
    var trackNeedle = cleanFormatWords(info.title || text || "");
    var capT = limit || 20;
    var results = [];
    var bestTrackHits = [];

    if (info.albumTitle) {
      var ap = await searchAlbumRows(context, cleanMusicTitle(info.albumTitle), {}, "album").catch(function () { return { rows: [] }; });
      var candAlbums = rankAlbumRows(ap.rows || [], info.albumTitle).slice(0, 3);
      var pMetas = await Promise.all(candAlbums.map(function (a) {
        return fetchAlbumMeta(context, a.slug).catch(function () { return null; });
      }));
      for (var pi = 0; pi < pMetas.length; pi++) {
        var pm = pMetas[pi];
        if (!pm || !pm.tracks.length) continue;
        var psc = scoreTracksByPhrase(pm, trackNeedle);
        if (psc.length) bestTrackHits.push({ meta: pm, scored: psc, confirmed: psc[0].score >= 0.85 && matchScore(normMatch(pm.title), info.albumTitle) >= 0.6 });
      }
    }

    for (var bi = 0; bi < bestTrackHits.length && results.length < capT; bi++) {
      var hit = bestTrackHits[bi];
      var rem = capT - results.length;
      var hitTracks = hit.scored.map(function (x) { return x.track; });
      var optsB = await tracksToDirectOptions(context, hitTracks, hit.meta, fmtWant, Math.min(hitTracks.length, rem), query, false, hit.confirmed);
      results = results.concat(optsB);
    }

    // Dedup items by id
    var seen = {};
    var deduped = [];
    for (var i = 0; i < results.length; i++) {
      var itemId = results[i].id;
      if (!seen[itemId]) {
        seen[itemId] = true;
        deduped.push(results[i]);
      }
    }
    results = deduped;
    if (results.length) return { items: results.slice(0, capT), state: "complete" };

    var fbHits = await findTextTrackHits(context, trackNeedle, info.albumTitle || "", fmtWant, query, capT);
    var _seenF = {};
    var _dedupedF = [];
    for (var _iF = 0; _iF < fbHits.length; _iF++) {
      var _idF = fbHits[_iF].id;
      if (!_seenF[_idF]) { _seenF[_idF] = true; _dedupedF.push(fbHits[_iF]); }
    }
    return { items: _dedupedF.slice(0, capT), state: "complete" };
  }

  var cleanText = cleanFormatWords(text || info.title || "");
  var searchText = cleanMusicTitle(cleanText);
  if (!searchText) return { items: [], state: "complete" };
  var parsed = await searchAlbumRows(context, searchText, {}, "album").catch(function () { return { rows: [] }; });
  var albums = rankAlbumRows(parsed.rows || [], searchText);
  var topAlbumScore = albums.length ? albCtxScore(normMatch(albums[0].name), searchText) : 0;

  if (albums.length && topAlbumScore >= 0.75) {
    for (var ai = 0; ai < Math.min(albums.length, 5); ai++) {
      var am = await fetchAlbumMeta(context, albums[ai].slug).catch(function () { return null; });
      if (!am || !am.tracks.length) continue;
      var capA = limit || Math.min(am.tracks.length, 200);
      var resultsA = await tracksToDirectOptions(context, am.tracks, am, fmtWant, capA, query, true, false);
      var _seenR = {};
      var _dedupedR = [];
      for (var _iR = 0; _iR < resultsA.length; _iR++) {
        var _idR = resultsA[_iR].id;
        if (!_seenR[_idR]) { _seenR[_idR] = true; _dedupedR.push(resultsA[_iR]); }
      }
      if (_dedupedR.length) return { items: _dedupedR.slice(0, 200), state: "complete" };
    }
  }

  var songOpts = await findTextTrackHits(context, cleanText, "", fmtWant, query, limit || 20);
  var _seenS = {};
  var _dedupedS = [];
  for (var _iS = 0; _iS < songOpts.length; _iS++) {
    var _idS = songOpts[_iS].id;
    if (!_seenS[_idS]) { _seenS[_idS] = true; _dedupedS.push(songOpts[_iS]); }
  }
  return { items: _dedupedS.slice(0, limit || 20), state: "complete" };
}

async function acquisitionResolve(context, input) {
  input = input || {};
  if (!input.optionId) {
    var phFmt = preferredFormat(context);
    var phExt = phFmt === "flac" ? "flac" : "mp3";
    return buildDirectOption({
      id: "mp3:unknown",
      name: "KHInsider audio (" + phFmt.toUpperCase() + ")",
      fmt: phFmt,
      url: baseUrl(context) + "/",
      trackId: "unknown/track.mp3",
      fileName: "track." + phExt,
      folder: "khinsider",
      size: 0,
      group: "khinsider",
      pageUrl: baseUrl(context) + "/",
      itemIds: [],
      best: false,
      confirmed: false
    });
  }
  var parsed = await parseOptionId(input.optionId || "");
  if (!parsed || !parsed.nativeId) {
    throw { code: "not-found", message: "Unknown KHInsider download option." };
  }
  var cleanId = trackNativeId(parsed.nativeId);
  var fmtWant = parsed.fmt === "flac" || parsed.fmt === "mp3" ? parsed.fmt : preferredFormat(context);
  var streams = await resolveTrackStreams(context, cleanId);
  var chosen = streams[fmtWant] || streams.mp3 || streams.flac;
  if (!chosen) throw { code: "not-found", message: "Track has no downloadable audio." };
  var actualFmt = /\.flac(?:\?|$)/i.test(chosen.url) ? "flac" : "mp3";
  var size = chosen.size || 0;
  if (!size) {
    var head = await headContentLength(chosen.url);
    if (head.ok) size = head.size;
  }
  var base = baseUrl(context);
  var fileName = fileNameFromUrl(chosen.url, cleanId.split("/").pop(), actualFmt);
  var isKhinsiderId = /^(mp3|flac):/.test(input.optionId) || /^kh/.test(input.optionId);
  var outId = input.optionId && input.optionId.length <= 200 ? String(input.optionId) : (await optionIdFor(actualFmt, cleanId));
  return buildDirectOption({
    id: outId,
    name: sanitizeFileName(fileName.replace(/\.(mp3|flac)$/i, "") + " [" + actualFmt.toUpperCase() + "]"),
    fmt: actualFmt,
    url: chosen.url,
    trackId: cleanId,
    fileName: fileName,
    folder: safePathPart(albumSlug(cleanId)),
    size: size,
    group: albumSlug(cleanId),
    pageUrl: trackPageUrl(base, cleanId),
    itemIds: [],
    best: isKhinsiderId,
    confirmed: isKhinsiderId
  });
}

caye.register(CATALOG_PROVIDER, {
  catalog: {
    spec: function () {
      return {
        methods: CATALOG_METHODS,
        kinds: [ALBUM_KIND, TRACK_KIND],
        feeds: FEEDS,
        filters: FILTERS,
        connectionScopes: ["server"]
      };
    },
    find: find,
    browse: browse,
    read: read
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

caye.register(ACQUISITION_PROVIDER, {
  acquisition: {
    find: acquisitionFind,
    resolve: acquisitionResolve
  }
});

caye.register(TOOLS_PROVIDER, {
  action: {
    async run(context, input) {
      if (!input || input.actionId !== CHECK_ACTION) {
        return { kind: "text", text: "Unknown action." };
      }
      var found = await find(context, { q: "zelda", limit: 5 });
      var count = found.items ? found.items.length : 0;
      if (!count) throw { code: "unavailable", message: "Search returned no albums." };
      return { kind: "text", text: "KHInsider reachable (" + count + " albums found)." };
    }
  }
});
