const CATALOG_PROVIDER = "v.vgmdbplugin:catalog";
const TOOLS_PROVIDER = "v.vgmdbplugin:tools";
const DEFAULT_BASE_URL = "https://vgmdb.net";
const CACHE_TTL = 21600;
const SEARCH_CACHE_TTL = 1800;
const PAGE_SIZE = 100;
const MAX_LIMIT = 200;
const MIN_FETCH_GAP_MS = 3000;
const FETCH_TIMEOUT_MS = 15000;
const COVER_ENRICH_BUDGET_MS = 15000;
const COVER_WAVE_SIZE = 4;
const COVER_GAP_MS = 1000;
const COVER_TIMEOUT_MS = 8000;
const ARTIST_IMAGE_MAX = 16;
const ARTIST_IMAGE_WAVE = 4;

const ALBUM_KIND = "caye.music:album";
const TRACK_KIND = "caye.music:track";
const ARTIST_KIND = "caye.music:artist";

const HEADERS = {
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9"
};

var lastFetchAt = 0;

function sleep(ms) {
  if (caye.sleep) return caye.sleep(ms);
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function politeWait(gapMs) {
  var now = Date.now();
  var gap = gapMs || MIN_FETCH_GAP_MS;
  var wait = lastFetchAt + gap - now;
  if (wait > 0) await sleep(wait);
  lastFetchAt = Date.now();
}

function nowIso() {
  return new Date().toISOString();
}

function clampInt(n, min, max, dflt) {
  n = parseInt(n, 10);
  if (!isFinite(n) || n <= 0) n = dflt;
  if (n < min) n = min;
  if (n > max) n = max;
  return n;
}

function cleanText(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function decodeEntities(value) {
  return String(value == null ? "" : value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&ndash;/gi, "-")
    .replace(/&mdash;/gi, "-")
    .replace(/&hellip;/gi, "...")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&lsquo;|&rsquo;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, function (_, n) {
      var code = parseInt(n, 10);
      return code > 0 ? String.fromCharCode(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) {
      var code = parseInt(n, 16);
      return code > 0 ? String.fromCharCode(code) : _;
    });
}

function stripHiddenMarkup(value) {
  var s = String(value == null ? "" : value);
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ");
  for (var pass = 0; pass < 3; pass++) {
    var next = s.replace(/<(span|div|p|td|th)\b[^>]*style\s*=\s*["'][^"']*display\s*:\s*none[^"']*["'][^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
    if (next === s) break;
    s = next;
  }
  return s;
}

function stripTags(value) {
  var cleaned = stripHiddenMarkup(value);
  return cleanText(decodeEntities(cleaned.replace(/<[^>]+>/g, " ")));
}

function cleanLines(value) {
  var cleaned = stripHiddenMarkup(value);
  var parts = cleaned.split(/<br\s*\/?>|<\/tr\s*>|<\/p\s*>/i);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var line = stripTags(parts[i]);
    if (line) out.push(line);
  }
  return out;
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function baseUrl(context) {
  var cfg = context && context.config;
  var raw = cleanText((cfg && cfg.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(raw)) raw = DEFAULT_BASE_URL;
  return raw;
}

function isVgmdbUrl(url) {
  return /^https?:\/\/(?:[^/]+\.)?vgmdb\.net(?:\/|$)/i.test(String(url || ""));
}

function toAbsoluteUrl(url, base) {
  var raw = String(url || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.indexOf("//") === 0) return "https:" + raw;
  if (raw.charAt(0) === "/") return base.replace(/\/+$/, "") + raw;
  return base.replace(/\/+$/, "") + "/" + raw.replace(/^\/+/, "");
}

function textValue(text) {
  text = cleanText(text);
  if (!text) return undefined;
  return { kind: "text", text: text };
}

function numberValue(n) {
  if (n == null || !isFinite(Number(n))) return undefined;
  return { kind: "number", number: Number(n) };
}

function listValue(items) {
  var list = (items || []).map(function (item) { return cleanText(item); }).filter(Boolean).map(function (item) {
    return { kind: "text", text: item };
  });
  return list.length ? { kind: "list", list: list } : undefined;
}

function firstFilter(query, key) {
  var filters = (query && query.filters) || {};
  var values = filters[key] != null ? filters[key] : (query ? query[key] : null);
  if (Array.isArray(values)) return values.length ? cleanText(values[0]) : "";
  return values != null ? cleanText(values) : "";
}

function kindFromType(type) {
  if (type === "artist") return ARTIST_KIND;
  if (type === "track") return TRACK_KIND;
  return ALBUM_KIND;
}

function typeFromNativeId(nativeId) {
  var id = cleanText(nativeId);
  if (/^\d+:\d+:\d+$/.test(id)) return "track";
  if (/^\d+$/.test(id)) return "album";
  return "album";
}

function albumRef(id) {
  return { providerId: CATALOG_PROVIDER, type: "album", nativeId: String(id) };
}

function artistRef(id) {
  return { providerId: CATALOG_PROVIDER, type: "artist", nativeId: String(id) };
}

function trackRef(albumId, disc, track) {
  return { providerId: CATALOG_PROVIDER, type: "track", nativeId: String(albumId) + ":" + String(disc) + ":" + String(track) };
}

function parseIntLoose(value) {
  var m = String(value == null ? "" : value).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function parseDurationSeconds(value) {
  var s = cleanText(value);
  if (!s) return null;
  if (/^unknown$/i.test(s)) return null;
  var parts = s.split(":").map(function (p) { return p.trim(); });
  if (parts.length < 2 || parts.length > 3) return null;
  var nums = [];
  for (var i = 0; i < parts.length; i++) {
    if (!/^\d+$/.test(parts[i])) return null;
    nums.push(parseInt(parts[i], 10));
  }
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

function formatDuration(totalSeconds) {
  var sec = Math.max(0, parseInt(totalSeconds, 10) || 0);
  var h = Math.floor(sec / 3600);
  var m = Math.floor((sec % 3600) / 60);
  var s = sec % 60;
  if (h > 0) return String(h) + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  return String(m) + ":" + String(s).padStart(2, "0");
}

var MONTHS = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
};

function parseDateParts(value) {
  var s = cleanText(value).replace(/\s+/g, " ");
  if (!s) return null;
  var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return { year: parseInt(iso[1], 10), month: iso[2], day: iso[3], precision: "day" };
  var m = s.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4})$/);
  if (m) {
    var month = MONTHS[m[1].toLowerCase()];
    if (month) return { year: parseInt(m[3], 10), month: month, day: String(parseInt(m[2], 10)).padStart(2, "0"), precision: "day" };
  }
  var my = s.match(/^([A-Za-z]{3})\s+(\d{4})$/);
  if (my && MONTHS[my[1].toLowerCase()]) return { year: parseInt(my[2], 10), month: MONTHS[my[1].toLowerCase()], precision: "month" };
  var y = s.match(/^(\d{4})$/);
  if (y) return { year: parseInt(y[1], 10), precision: "year" };
  return null;
}

function releaseValue(value) {
  var parts = parseDateParts(value);
  if (!parts || !parts.year) return undefined;
  var out = {};
  if (parts.precision === "day") {
    out.released = { at: String(parts.year) + "-" + parts.month + "-" + parts.day + "T00:00:00Z", precision: "day", allDay: true };
    out.year = parts.year;
    out.releasedText = String(parts.year) + "-" + parts.month + "-" + parts.day;
  } else if (parts.precision === "month") {
    out.year = parts.year;
    out.releasedText = String(parts.year) + "-" + parts.month;
  } else {
    out.year = parts.year;
    out.releasedText = String(parts.year);
  }
  return out;
}

async function cacheGetJson(key) {
  try {
    var res = await caye.cache.get({ key: key });
    var text = res && (res.text || (res.value && res.value.text) || (res.value && res.value.kind === "text" && res.value.text));
    if (typeof text !== "string") {
      if (res && typeof res === "object" && typeof res.kind === "string") return null;
      if (typeof res === "string") text = res;
      else return null;
    }
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function cacheSetJson(key, value, ttlSeconds) {
  try {
    var text = JSON.stringify(value);
    if (text.length > 600000) return;
    await caye.cache.set({ key: key, value: { kind: "text", text: text }, ttlSeconds: ttlSeconds || CACHE_TTL });
  } catch (_) {}
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  var want = String(name).toLowerCase();
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === want) return String(headers[keys[i]] || "");
  }
  return "";
}

function isChallenge(res, body) {
  var status = (res && res.status) || 0;
  var hay = String(body || "");
  var lower = hay.toLowerCase();
  var mitigated = cleanText(headerValue(res && res.headers, "cf-mitigated")).toLowerCase();
  if (mitigated && mitigated !== "none") return true;
  if (lower.indexOf("<title>just a moment...</title>") !== -1) return true;
  if (lower.indexOf("challenges.cloudflare.com") !== -1) return true;
  if (lower.indexOf("cf-browser-verification") !== -1) return true;
  if (lower.indexOf("attention required! | cloudflare") !== -1) return true;
  if (lower.indexOf("ddos-guard") !== -1 && (status === 403 || status === 503 || status === 200)) return true;
  if ((status === 403 || status === 503) && (lower.indexOf("just a moment") !== -1 || lower.indexOf("enable javascript and cookies to continue") !== -1)) return true;
  return false;
}

function makeChallengeError(url) {
  return {
    code: "challenge",
    url: url,
    message: "VGMdb asks you to confirm you are a person. Log in to VGMdb in the opened window, then close it to save your session."
  };
}

function parseRetryAfterSeconds(value) {
  var n = parseInt(String(value || "").trim(), 10);
  if (isFinite(n) && n > 0) return Math.floor(n);
  return 30;
}

function pageCacheKey(url) {
  return "page:" + url;
}

function pageHasNsfwPlaceholders(body) {
  return /album-nsfw/i.test(String(body || ""));
}

async function fetchPage(context, url, opts) {
  opts = opts || {};
  var allowCache = opts.cache !== false;
  var ttl = opts.ttlSeconds || CACHE_TTL;
  var cacheKey = pageCacheKey(url);
  if (allowCache) {
    var cached = await cacheGetJson(cacheKey);
    if (cached && typeof cached.body === "string") return cached;
  }
  await politeWait(opts.gapMs);
  var res;
  try {
    res = await caye.http({ url: url, headers: HEADERS, timeoutMs: opts.timeoutMs || FETCH_TIMEOUT_MS });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Could not reach VGMdb: " + cleanText(err.message || e) };
  }
  var status = (res && res.status) || 0;
  var body = String((res && res.body) || "");
  var finalUrl = cleanText((res && res.url) || url);
  if (isChallenge(res, body)) throw makeChallengeError(finalUrl || url);
  if (status === 429) {
    throw {
      code: "rate-limited",
      message: "VGMdb rate limit reached. Try again later.",
      retry_after: parseRetryAfterSeconds(headerValue(res && res.headers, "retry-after"))
    };
  }
  if (status === 404) {
    return { status: 404, body: body, finalUrl: finalUrl, url: url, notFound: true };
  }
  if (status >= 500 || status === 403 || status === 503 || status === 0) {
    throw { code: "unavailable", message: "VGMdb returned HTTP " + String(status || "error") + "." };
  }
  var page = { status: status, body: body, finalUrl: finalUrl, url: url };
  if (allowCache && status >= 200 && status < 300 && !pageHasNsfwPlaceholders(body)) {
    await cacheSetJson(cacheKey, page, ttl);
  }
  return page;
}

function looksLikeAlbumPage(body, finalUrl) {
  if (/\/album\//i.test(String(finalUrl || ""))) return true;
  var html = String(body || "");
  return html.indexOf('id="album_infobit_large"') !== -1 || html.indexOf("class=\"albumtitle\"") !== -1 && html.indexOf("id=\"tracklist\"") !== -1;
}

function looksLikeArtistPage(body, finalUrl) {
  if (/\/artist\//i.test(String(finalUrl || ""))) return true;
  var html = String(body || "");
  return html.indexOf("Artist Information") !== -1 && html.indexOf("span class=\"artistname\"") !== -1;
}

function findDivById(html, id) {
  var raw = String(html || "");
  var openRe = /<div\b[^>]*>/gi;
  var m;
  while ((m = openRe.exec(raw)) !== null) {
    var openId = firstMatch(m[0], /\bid\s*=\s*["']([^"']+)["']/i);
    if (openId !== String(id)) continue;
    if (m[0].slice(-2) === "/>") return m[0];
    var tagStart = m.index;
    var depth = 1;
    var scanRe = /<div\b[^>]*>|<\/div\s*>/gi;
    scanRe.lastIndex = openRe.lastIndex;
    var sm;
    while ((sm = scanRe.exec(raw)) !== null) {
      if (sm[0].charAt(1) === "/") {
        depth--;
        if (depth <= 0) return raw.slice(tagStart, scanRe.lastIndex);
      } else if (sm[0].slice(-2) !== "/>") {
        depth++;
      }
    }
    return "";
  }
  return "";
}

function findSpanByIdClass(html, id, cls) {
  var raw = String(html || "");
  var openRe = /<span\b[^>]*>/gi;
  var m;
  while ((m = openRe.exec(raw)) !== null) {
    var openTag = m[0];
    var openId = firstMatch(openTag, /\bid\s*=\s*["']([^"']+)["']/i);
    if (openId !== String(id)) continue;
    if (cls) {
      var classVal = firstMatch(openTag, /\bclass\s*=\s*["']([^"']+)["']/i);
      if (classVal.split(/\s+/).indexOf(String(cls)) === -1) continue;
    }
    var tagStart = m.index;
    var depth = 1;
    var scanRe = /<span\b[^>]*>|<\/span\s*>/gi;
    scanRe.lastIndex = openRe.lastIndex;
    var sm;
    while ((sm = scanRe.exec(raw)) !== null) {
      if (sm[0].charAt(1) === "/") {
        depth--;
        if (depth <= 0) return raw.slice(tagStart, scanRe.lastIndex);
      } else if (sm[0].slice(-2) !== "/>") {
        depth++;
      }
    }
    return "";
  }
  return "";
}

function firstMatch(html, re) {
  var m = String(html || "").match(re);
  return m ? m[1] : "";
}

function pickLangText(html, className) {
  var re = new RegExp("<span\\b([^>]*)>([\\s\\S]*?)<\\/span>", "gi");
  var m;
  var first = "";
  while ((m = re.exec(String(html || ""))) !== null) {
    var attrs = String(m[1] || "");
    if (attrs.indexOf(className) === -1) continue;
    var value = cleanText(stripTags(m[2] || ""));
    if (!value) continue;
    if (!first) first = value.replace(/^\s*[\/\-]\s*/, "");
    if (/\blang\s*=\s*["']en["']/i.test(attrs)) return value;
  }
  if (first) return first;
  return stripTags(html);
}
function extractH1(html) {
  var m = String(html || "").match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return m ? m[1] : "";
}

function extractAlbumTitle(html) {
  var h1 = extractH1(html);
  var title = pickLangText(h1, "albumtitle");
  if (title) return cleanText(title.replace(/^\s*[\/\-]\s*/, ""));
  var meta = firstMatch(html, /<meta\s+property="og:title"\s+content="([^"]+)"/i);
  if (meta) return cleanText(decodeEntities(meta).replace(/\s*-\s*VGMdb\s*$/i, ""));
  return "";
}

function extractArtistTitle(html) {
  var h1 = extractH1(html);
  var title = pickLangText(h1, "artistname");
  if (title) return cleanText(title.replace(/^\s*[\/\-]\s*/, ""));
  var meta = firstMatch(html, /<meta\s+property="og:title"\s+content="([^"]+)"/i);
  if (meta) return cleanText(decodeEntities(meta).replace(/\s*-\s*VGMdb\s*$/i, ""));
  return "";
}

function rewriteVgmdbImageUrl(url) {
  var raw = String(url || "").trim();
  if (!raw) return "";
  var abs = toAbsoluteUrl(raw, DEFAULT_BASE_URL);
  abs = abs.replace(/^(https?:)?\/\/(?:medium-|thumb-)?media\.vgm\.io\//i, "https://media.vgm.io/");
  abs = abs.replace(/^http:\/\//i, "https://");
  return abs;
}

function mediaTypeForUrl(url) {
  var lower = String(url || "").toLowerCase();
  if (/\.png(?:[?#].*)?$/.test(lower)) return "image/png";
  if (/\.webp(?:[?#].*)?$/.test(lower)) return "image/webp";
  if (/\.gif(?:[?#].*)?$/.test(lower)) return "image/gif";
  return "image/jpeg";
}

function coverFromPage(html) {
  var block = String(html || "");
  var cover = firstMatch(block, /id="coverart"[\s\S]*?background-image:\s*url\('([^']+)'\)/i);
  if (!cover) cover = firstMatch(block, /id="coverart"[\s\S]*?background-image:\s*url\("([^"]+)"\)/i);
  if (!cover) cover = firstMatch(block, /id="coverart"[\s\S]*?background-image:\s*url\(([^)'"]+)\)/i);
  cover = cleanText(cover).replace(/^['"]|['"]$/g, "");
  if (!cover) cover = firstMatch(block, /property="og:image"\s+content="([^"]+)"/i);
  cover = rewriteVgmdbImageUrl(cover);
  if (!/^https:\/\/media\.vgm\.io\//i.test(cover)) return "";
  if (/\/album-nsfw\./i.test(cover) || /\/album-nocover\./i.test(cover)) return "";
  return cover;
}

function artistImageFromPage(html) {
  var s = String(html || "");
  var url = "";
  var aRe = /<a\b[^>]*>/gi;
  var am;
  while ((am = aRe.exec(s)) !== null) {
    var href = decodeEntities(firstMatch(am[0], /\bhref\s*=\s*["']([^"']+)["']/i));
    if (href && /(?:media\.vgm\.io\/artists\/)/i.test(href) && /\bclass\s*=\s*["'][^"']*highslide[^"']*["']/i.test(am[0])) {
      url = href;
      break;
    }
    if (href && /(?:media\.vgm\.io\/artists\/)/i.test(href) && /\bid\s*=\s*["']thumb_\d+["']/i.test(am[0]) && !url) {
      url = href;
    }
  }
  if (!url) {
    var imgRe = /<img\b[^>]*>/gi;
    var im;
    while ((im = imgRe.exec(s)) !== null) {
      var src = decodeEntities(firstMatch(im[0], /\bsrc\s*=\s*["']([^"']+)["']/i));
      if (src && /(?:media\.vgm\.io\/artists\/)/i.test(src)) { url = src; break; }
    }
  }
  if (!url) {
    var og = firstMatch(s, /property=["']og:image["']\s+content=["']([^"']+)["']/i) || firstMatch(s, /content=["']([^"']+)["']\s+property=["']og:image["']/i);
    if (og && /media\.vgm\.io\/artists\//i.test(og)) url = decodeEntities(og);
  }
  var abs = rewriteVgmdbImageUrl(url || "");
  if (!/^https:\/\/media\.vgm\.io\/artists\//i.test(abs)) return "";
  return abs;
}

function artistIdForCredit(credit) {
  var m = String(credit && credit.id || "").match(/^a(\d+)-\d+$/);
  return m ? m[1] : "";
}

async function fetchArtistImageUrl(context, id) {
  var url = baseUrl(context) + "/artist/" + encodeURIComponent(String(id));
  try {
    var page = await fetchPage(context, url, {
      cache: true,
      ttlSeconds: CACHE_TTL,
      gapMs: COVER_GAP_MS,
      timeoutMs: COVER_TIMEOUT_MS
    });
    if (!page || page.notFound || !page.body) return "";
    return artistImageFromPage(page.body);
  } catch (_) {
    return "";
  }
}

async function enrichAlbumArtistImages(context, item) {
  if (!item) return item;
  var ids = [];
  var seen = {};
  function addId(raw) {
    var id = String(raw || "");
    if (!/^\d+$/.test(id) || seen[id] || ids.length >= ARTIST_IMAGE_MAX) return;
    seen[id] = true;
    ids.push(id);
  }
  var rels = Array.isArray(item.relations) ? item.relations : [];
  for (var r = 0; r < rels.length; r++) {
    var rel = rels[r];
    if (rel && rel.kind === "album_artist" && rel.target && rel.target.ref) {
      addId(rel.target.ref.nativeId);
    }
  }
  var staff = Array.isArray(item.staff) ? item.staff : [];
  for (var s = 0; s < staff.length; s++) addId(artistIdForCredit(staff[s]));
  if (!ids.length) return item;

  var map = {};
  for (var start = 0; start < ids.length; start += ARTIST_IMAGE_WAVE) {
    var batch = ids.slice(start, start + ARTIST_IMAGE_WAVE);
    var jobs = batch.map(function (id) { return fetchArtistImageUrl(context, id); });
    var urls = await Promise.all(jobs);
    for (var u = 0; u < batch.length; u++) {
      if (urls[u]) map[batch[u]] = urls[u];
    }
  }
  for (var i = 0; i < staff.length; i++) {
    var aid = artistIdForCredit(staff[i]);
    if (aid && map[aid]) staff[i].imageUrl = map[aid];
  }
  for (var j = 0; j < rels.length; j++) {
    var rr = rels[j];
    if (rr && rr.target && rr.target.ref) {
      var rid = String(rr.target.ref.nativeId || "");
      if (map[rid]) rr.target.artworkUrl = map[rid];
    }
  }
  return item;
}

async function fetchCoverForItem(context, item) {
  if (!item || !item.ref) return;
  var id = cleanText(item.ref.nativeId);
  if (!/^\d+$/.test(id)) return;
  var url = baseUrl(context) + "/album/" + encodeURIComponent(id);
  try {
    var page = await fetchPage(context, url, {
      cache: true,
      ttlSeconds: CACHE_TTL,
      gapMs: COVER_GAP_MS,
      timeoutMs: COVER_TIMEOUT_MS
    });
    if (!page || page.notFound || !page.body) return;
    var cover = coverFromPage(page.body);
    if (cover) item.artwork = [{ role: "cover", mediaType: mediaTypeForUrl(cover), url: cover }];
  } catch (_) {}
}

async function enrichCovers(context, items) {
  var list = Array.isArray(items) ? items : [];
  var targets = [];
  for (var i = 0; i < list.length; i++) {
    var it = list[i];
    if (it && it.ref && (!it.artwork || !it.artwork.length)) {
      if (it.ref.type === "album" || /^\d+$/.test(String(it.ref.nativeId || ""))) targets.push(it);
    }
  }
  var startedAt = Date.now();
  for (var start = 0; start < targets.length; start += COVER_WAVE_SIZE) {
    if (start > 0 && Date.now() - startedAt >= COVER_ENRICH_BUDGET_MS) break;
    var batch = targets.slice(start, start + COVER_WAVE_SIZE);
    var jobs = batch.map(function (item) { return fetchCoverForItem(context, item); });
    await Promise.all(jobs);
  }
  return list;
}

function parseAlbumIdFromUrl(url) {
  var m = String(url || "").match(/\/album\/(\d+)/i);
  return m ? m[1] : "";
}

function parseArtistIdFromUrl(url) {
  var m = String(url || "").match(/\/artist\/(\d+)/i);
  return m ? m[1] : "";
}

function stripMenuPopups(html) {
  return String(html || "")
    .replace(/<!--\s*child menu\s*-->[\s\S]*?<!--\s*\/\s*child menu\s*-->/gi, " ")
    .replace(/<!--\s*tracklist tools menu\s*-->[\s\S]*?<!--\s*\/\s*tracklist tools menu\s*-->/gi, " ")
    .replace(/<div\b[^>]*class\s*=\s*["'][^"']*vbmenu_popup[^"']*["'][^>]*>[\s\S]*?<\/table\s*>\s*<\/div\s*>/gi, " ")
    .replace(/<div\b[^>]*class\s*=\s*["'][^"']*child-menu[^"']*["'][^>]*>[\s\S]*?<\/div\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

function extractRows(tableHtml) {
  var rows = [];
  var re = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  var m;
  while ((m = re.exec(String(tableHtml || ""))) !== null) rows.push(m[1]);
  return rows;
}

function extractCells(rowHtml) {
  var cells = [];
  var re = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
  var m;
  while ((m = re.exec(String(rowHtml || ""))) !== null) cells.push(m[1]);
  return cells;
}

function parseInfoRows(html) {
  var clean = stripMenuPopups(html);
  var source = stripMenuPopups(findDivById(clean, "rightfloat") || clean);
  var rows = extractRows(source);
  var info = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var cells = extractCells(row);
    if (cells.length < 2) continue;
    var label = stripTags(cells[0]).replace(/:$/, "");
    var valueHtml = cells[1];
    var valueText = stripTags(valueHtml);
    if (!label || !valueText || /^Other Printings$/i.test(label)) continue;
    var links = [];
    var linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    var lm;
    while ((lm = linkRe.exec(valueHtml)) !== null) {
      var attrs = lm[1] || "";
      var href = decodeEntities(firstMatch(attrs, /\bhref\s*=\s*["']([^"']+)["']/i));
      var name = stripTags(lm[2] || "");
      if (!href || !name || href === "#") continue;
      links.push({ href: toAbsoluteUrl(href, DEFAULT_BASE_URL), name: name, attrs: attrs, id: parseArtistIdFromUrl(href) });
    }
    info.push({ label: label, valueText: valueText, valueHtml: valueHtml, links: links });
  }
  return info;
}

function infoValues(info, label) {
  var want = cleanText(label).toLowerCase();
  var out = [];
  for (var i = 0; i < info.length; i++) {
    if (cleanText(info[i].label).toLowerCase() === want) out.push(info[i]);
  }
  return out;
}

function firstInfoText(info, labels) {
  for (var i = 0; i < labels.length; i++) {
    var rows = infoValues(info, labels[i]);
    if (rows.length) return cleanText(rows[0].valueText);
  }
  return "";
}

function splitTagValues(value) {
  return cleanText(value).split(/\s*,\s*/).map(cleanText).filter(Boolean);
}

function dedupeStrings(values) {
  var out = [];
  var seen = {};
  for (var i = 0; i < (values || []).length; i++) {
    var v = cleanText(values[i]);
    var k = v.toLowerCase();
    if (!v || seen[k]) continue;
    seen[k] = true;
    out.push(v);
  }
  return out;
}

function parseCredits(html) {
  var clean = stripMenuPopups(html);
  var rows = [];
  var block = findDivById(clean, "collapse_credits");
  if (block) rows = rows.concat(extractRows(block));
  var mainRe = /<tr\b[^>]*class\s*=\s*["'][^"']*maincred[^"']*["'][^>]*>[\s\S]*?<\/tr>/gi;
  var mm;
  while ((mm = mainRe.exec(clean)) !== null) {
    rows.push(mm[0]);
  }
  if (!rows.length) return { staff: [], artistLinks: [], composerNames: [], performerNames: [] };
  var staff = [];
  var artistLinks = [];
  var composerNames = [];
  var performerNames = [];
  var seenStaff = {};
  var seenArtist = {};
  for (var i = 0; i < rows.length; i++) {
    var cells = extractCells(rows[i]);
    if (cells.length < 2) continue;
    var left = cells[0];
    var right = cells[1];
    var role = "";
    var titleMatch = firstMatch(left, /<span\b[^>]*\btitle\s*=\s*["']([^"']+)["'][^>]*>/i);
    var artistTitleMatch = firstMatch(left, /<span[^>]*class="[^"]*artistname[^"]*"[^>]*>/i);
    if (artistTitleMatch) {
      titleMatch = firstMatch(artistTitleMatch, /\btitle\s*=\s*["']([^"']+)["']/i) || titleMatch;
    }
    if (titleMatch) role = cleanText(decodeEntities(titleMatch));
    if (!role) role = pickLangText(left, "artistname") || stripTags(left);
    role = role.replace(/:$/, "");
    if (!role) continue;
    var linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    var m;
    while ((m = linkRe.exec(right)) !== null) {
      var attrs = m[1] || "";
      var href = decodeEntities(firstMatch(attrs, /\bhref\s*=\s*["']([^"']+)["']/i));
      var id = parseArtistIdFromUrl(href);
      if (!id) continue;
      var name = pickLangText(m[2] || "", "artistname") || stripTags(m[2] || "");
      name = cleanText(name.replace(/^\s*[\/\-]\s*/, ""));
      if (!name) continue;
      var staffKey = id + "|" + role.toLowerCase();
      if (!seenStaff[staffKey]) {
        seenStaff[staffKey] = true;
        staff.push({ id: "a" + id + "-" + String(staff.length + 1), name: name, role: role });
      }
      var isComposer = /composer|compos|arrang|lyric|music|written|songwriter/i.test(role);
      var isPerformer = /perform|vocal|artist|singer|by\b/i.test(role);
      if (!seenArtist[id]) {
        seenArtist[id] = true;
        artistLinks.push({ id: id, name: name, role: role, isComposer: isComposer, isPerformer: isPerformer });
      } else {
        for (var j = 0; j < artistLinks.length; j++) {
          if (artistLinks[j].id === id) {
            artistLinks[j].isComposer = artistLinks[j].isComposer || isComposer;
            artistLinks[j].isPerformer = artistLinks[j].isPerformer || isPerformer;
            if (!artistLinks[j].role && role) artistLinks[j].role = role;
          }
        }
      }
      if (isComposer) composerNames.push(name);
      if (isPerformer) performerNames.push(name);
    }
  }
  return {
    staff: staff.slice(0, 500),
    artistLinks: artistLinks,
    composerNames: dedupeStrings(composerNames),
    performerNames: dedupeStrings(performerNames)
  };
}

function findFirstTracklistBlock(html) {
  var clean = stripMenuPopups(html);
  var re = /<span\b[^>]*>/gi;
  var m;
  var firstAnyId = "";
  while ((m = re.exec(clean)) !== null) {
    var openTag = m[0];
    if (!/\bclass\s*=\s*["'][^"']*\btl\b[^"']*["']/i.test(openTag)) continue;
    var id = firstMatch(openTag, /\bid\s*=\s*["']([^"']+)["']/i);
    if (!id || !/^tl/i.test(id)) continue;
    if (!firstAnyId) firstAnyId = id;
    var style = firstMatch(openTag, /\bstyle\s*=\s*["']([^"']*)["']/i);
    if (/display\s*:\s*none/i.test(style)) continue;
    var block = findSpanByIdClass(clean, id, "tl");
    if (block) return block;
  }
  if (firstAnyId) return findSpanByIdClass(clean, firstAnyId, "tl");
  return "";
}

function parseTracklist(html, albumId) {
  var block = findFirstTracklistBlock(html);
  if (!block) return { tracks: [], totalSeconds: 0, discCount: 0 };
  var cleanBlock = stripMenuPopups(block);
  var tracks = [];
  var totalSeconds = 0;
  var discCount = 0;
  var currentDisc = 1;
  var sawDisc = false;
  var currentDiscTitle = "";
  var discPos = {};
  var re = /<b[^>]*>\s*Disc(?:\s+([0-9]+))?[^<]*<\/b>|<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  var match;
  while ((match = re.exec(cleanBlock)) !== null) {
    if (match[1] || /<b[^>]*>\s*Disc\s*<\/b>/i.test(match[0])) {
      var discNum = match[1] ? parseInt(match[1], 10) : (discCount + 1);
      if (!discNum || discNum < 1) discNum = discCount + 1;
      if (sawDisc && discNum <= discCount && discNum === currentDisc) {
        discNum = discCount + 1;
      }
      currentDisc = discNum;
      sawDisc = true;
      if (currentDisc > discCount) discCount = currentDisc;
      var headerText = stripTags(match[0]);
      var suffix = headerText.replace(/^Disc\s*[0-9]+/i, "").replace(/^\s*[:\-]\s*/, "").trim();
      if (/^Disc$/i.test(suffix)) suffix = "";
      suffix = suffix.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/\b(CD|Disc|Album)\b/gi, " ").replace(/\s+/g, " ").trim();
      currentDiscTitle = suffix;
      continue;
    }
    var row = match[2] || "";
    var cells = extractCells(row);
    if (cells.length < 3) continue;
    var numText = stripTags(cells[0]);
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(numText)) continue;
    var title = stripTags(cells[1]);
    var timeCell = cells[cells.length - 1];
    var durationText = stripTags(firstMatch(timeCell, /<span[^>]*class="[^"]*time[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || timeCell);
    var seconds = parseDurationSeconds(durationText);
    if (!title) continue;
    var disc = currentDisc;
    var trackNum = parseIntLoose(numText) || 1;
    var dot = numText.match(/^([0-9]+)\.([0-9]+)$/);
    if (dot) {
      if (!sawDisc) {
        disc = parseInt(dot[1], 10) || 1;
      }
      trackNum = parseInt(dot[2], 10) || 1;
    }
    if (disc < 1) disc = 1;
    discPos[disc] = (discPos[disc] || 0) + 1;
    var position = discPos[disc];
    if (disc > discCount) discCount = disc;
    if (seconds != null && seconds > 0) totalSeconds += seconds;
    var fields = {};
    var numVal = numberValue(trackNum);
    var discVal = numberValue(disc);
    if (numVal) fields["caye:number"] = numVal;
    if (discVal) fields["caye.music:disc"] = discVal;
    if (seconds != null && seconds > 0) {
      var runtimeVal = numberValue(seconds);
      if (runtimeVal) fields["caye.music:runtime"] = runtimeVal;
    }
    if (currentDiscTitle) {
      var dt = textValue(currentDiscTitle);
      if (dt) fields["caye.music:discTitle"] = dt;
    }
    tracks.push({
      ref: trackRef(albumId, disc, position),
      kindId: TRACK_KIND,
      name: title || ("Track " + String(trackNum)),
      fields: fields,
      state: "complete"
    });
  }
  if (discCount <= 0 && tracks.length) discCount = 1;
  return { tracks: tracks.slice(0, 20000), totalSeconds: totalSeconds, discCount: discCount };
}
function buildAlbumSummary(info, albumId, base) {
  var parts = [];
  var catalog = firstInfoText(info, ["Catalog Number"]);
  var barcode = firstInfoText(info, ["Barcode"]);
  var releaseDate = firstInfoText(info, ["Release Date"]);
  var publishFormat = firstInfoText(info, ["Publish Format"]);
  var mediaFormat = firstInfoText(info, ["Media Format"]);
  var classification = firstInfoText(info, ["Classification"]);
  var organizations = [];
  var orgRows = infoValues(info, "Organizations").concat(infoValues(info, "Publisher")).concat(infoValues(info, "Publishers")).concat(infoValues(info, "Published by"));
  for (var i = 0; i < orgRows.length; i++) {
    for (var j = 0; j < (orgRows[i].links || []).length; j++) {
      var name = cleanText(orgRows[i].links[j].name);
      if (name) organizations.push(name);
    }
    if (!orgRows[i].links || !orgRows[i].links.length) {
      var raw = cleanText(orgRows[i].valueText);
      if (raw) organizations.push(raw);
    }
  }
  organizations = dedupeStrings(organizations);
  if (catalog) parts.push("Catalog: " + catalog);
  if (releaseDate) parts.push("Released: " + releaseDate);
  if (publishFormat) parts.push("Format: " + publishFormat);
  if (classification) parts.push("Classification: " + classification);
  if (organizations.length) parts.push("Publisher: " + organizations.join(", "));
  if (mediaFormat) parts.push("Media: " + mediaFormat);
  if (barcode) parts.push("Barcode: " + barcode);
  parts.push("VGMdb: " + base.replace(/\/+$/, "") + "/album/" + String(albumId));
  return parts.join("\n");
}

function buildAlbumItemFromPage(html, albumId, finalUrl, context) {
  var base = baseUrl(context);
  var title = extractAlbumTitle(html) || ("Album " + String(albumId));
  var info = parseInfoRows(html);
  var cover = coverFromPage(html);
  var credits = parseCredits(html);
  var trackInfo = parseTracklist(html, albumId);
  var catalog = firstInfoText(info, ["Catalog Number"]);
  var publishFormat = firstInfoText(info, ["Publish Format"]);
  var releaseDate = firstInfoText(info, ["Release Date"]);
  var release = releaseValue(releaseDate);
  var classification = firstInfoText(info, ["Classification"]);
  var organizations = [];
  var orgRows = infoValues(info, "Publisher").concat(infoValues(info, "Publishers")).concat(infoValues(info, "Organizations")).concat(infoValues(info, "Published by"));
  for (var i = 0; i < orgRows.length; i++) {
    for (var j = 0; j < (orgRows[i].links || []).length; j++) organizations.push(orgRows[i].links[j].name);
    if (!orgRows[i].links || !orgRows[i].links.length) organizations.push(orgRows[i].valueText);
  }
  organizations = dedupeStrings(organizations);
  var platforms = [];
  var platformRows = infoValues(info, "Platforms represented").concat(infoValues(info, "Platform"));
  for (i = 0; i < platformRows.length; i++) {
    var vals = splitTagValues(platformRows[i].valueText);
    for (j = 0; j < vals.length; j++) platforms.push(vals[j]);
  }
  platforms = dedupeStrings(platforms);
  var tags = dedupeStrings(splitTagValues(classification).concat(platforms));
  var artistLinks = credits.artistLinks || [];
  var seenArtist = {};
  var relations = [];
  // Emit relations for ALL credited artists with their roles,
  // instead of only primaryArtists capped at 12
  for (var j = 0; j < artistLinks.length; j++) {
    var a = artistLinks[j];
    if (!a || !a.id || seenArtist[a.id]) continue;
    seenArtist[a.id] = true;
    // Determine kind from role
    var kind = "album_artist";
    if (/composer/i.test(a.role)) kind = "composer";
    else if (/conductor/i.test(a.role)) kind = "conductor";
    else if (/lyricist/i.test(a.role)) kind = "lyricist";
    else if (/performer/i.test(a.role)) kind = "performer";
    else if (/orchestra/i.test(a.role)) kind = "orchestra";
    else if (/band/i.test(a.role)) kind = "band";
    else if (/choir/i.test(a.role)) kind = "choir";
    // ... more role mappings can be added
    
    relations.push({
      kind: kind,
      position: relations.length,
      target: {
        ref: { providerId: CATALOG_PROVIDER, type: "artist", nativeId: String(a.id) },
        kindId: ARTIST_KIND,
        name: a.name,
        ids: { vgmdbid: String(a.id) }
      }
    });
  }


  var fields = {};
  var albumArtist = dedupeStrings(relations.map(function (r) { return r.target ? r.target.name : ""; })).join(", ");
  if (albumArtist) fields["caye.music:albumArtist"] = textValue(albumArtist);
  if (catalog) fields["caye.music:catalognumber"] = textValue(catalog);
  if (publishFormat) fields["caye.music:edition"] = textValue(publishFormat);
  if (release && release.year) fields["caye.music:year"] = numberValue(release.year);
  if (release && release.released) {
    fields["caye.music:released"] = textValue(release.released.at);
    fields["caye:all-day"] = { kind: "boolean", boolean: true };
  }
  if (tags.length) fields["caye.music:tags"] = listValue(tags);
  if (organizations.length) fields["caye.music:label"] = textValue(organizations[0]);
  if (classification) fields["caye.music:releaseType"] = textValue(classification);
  if (trackInfo.totalSeconds > 0) fields["caye.music:runtime"] = numberValue(trackInfo.totalSeconds);

  var item = {
    ref: albumRef(String(albumId)),
    kindId: ALBUM_KIND,
    name: title,
    ids: { vgmdbid: String(albumId) },
    fields: fields,
    relations: relations,
    staff: credits.staff || [],
    artwork: cover ? [{ role: "cover", mediaType: mediaTypeForUrl(cover), url: cover }] : [],
    summary: buildAlbumSummary(info, albumId, base),
    state: "complete"
  };
  if (trackInfo.discCount > 1) {
    var discNote = String(trackInfo.discCount) + " discs";
    item.summary = item.summary ? (discNote + "\n" + item.summary) : discNote;
  }
  item._tracks = trackInfo.tracks || [];
  item._childCount = (trackInfo.tracks || []).length;
  return item;
}

function normalizeArtistFields(info) {
  var fields = {};
  var type = firstInfoText(info, ["Type"]);
  var country = firstInfoText(info, ["Country", "Origin", "Location"]);
  var active = firstInfoText(info, ["Active", "Years active"]);
  if (type) fields["caye.music:type"] = textValue(type);
  if (country) fields["caye.music:country"] = textValue(country);
  if (active) fields["caye.music:activeYears"] = textValue(active);
  return fields;
}

function buildArtistSummary(info, artistId, base) {
  var parts = [];
  var alias = firstInfoText(info, ["Alias", "Aliases"]);
  var dob = firstInfoText(info, ["Born"]);
  var active = firstInfoText(info, ["Active", "Years active"]);
  var units = firstInfoText(info, ["Units", "Member of"]);
  if (alias) parts.push("Alias: " + alias);
  if (dob) parts.push("Born: " + dob);
  if (active) parts.push("Active: " + active);
  if (units) parts.push("Units: " + units);
  parts.push("VGMdb: " + base.replace(/\/+$/, "") + "/artist/" + String(artistId));
  return parts.join("\n");
}

function buildArtistItemFromPage(html, artistId, context) {
  var base = baseUrl(context);
  var name = extractArtistTitle(html) || ("Artist " + String(artistId));
  var info = parseInfoRows(html);
  var item = {
    ref: artistRef(String(artistId)),
    kindId: ARTIST_KIND,
    name: name,
    ids: { vgmdbid: String(artistId) },
    fields: normalizeArtistFields(info),
    summary: buildArtistSummary(info, artistId, base),
    state: "complete"
  };
  var pic = artistImageFromPage(html);
  if (pic) item.artwork = [{ role: "cover", mediaType: mediaTypeForUrl(pic), url: pic }];
  return item;
}

function parseSearchAlbumRows(html, base) {
  var block = findDivById(html, "albumresults");
  if (!block && /id="(?:artistresults|orgresults|productresults)"/i.test(html)) return [];
  var source = block || html;
  var rows = extractRows(source);
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.indexOf("/album/") === -1) continue;
    var links = [];
    var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    var m;
    var albumId = "";
    var title = "";
    while ((m = re.exec(row)) !== null) {
      var attrs = m[1] || "";
      var href = decodeEntities(firstMatch(attrs, /\bhref="([^"]+)"/i));
      var id = parseAlbumIdFromUrl(href);
      if (!id) continue;
      albumId = id;
      if (attrs.indexOf("albumtitle") !== -1 || /class="[^"]*albumtitle[^"]*"/i.test(attrs)) {
        title = pickLangText(m[2] || "", "albumtitle") || cleanText(stripTags(m[2] || ""));
      } else if (!title) {
        var t = pickLangText(m[2] || "", "albumtitle") || cleanText(stripTags(m[2] || ""));
        if (t) title = t;
      }
      links.push({ href: toAbsoluteUrl(href, base), id: id, attrs: attrs, text: cleanText(stripTags(m[2] || "")) });
    }
    if (!albumId || seen[albumId]) continue;
    var cells = extractCells(row);
    var catalog = "";
    var dateText = "";
    var year = null;
    var format = "";
    catalog = stripTags(firstMatch(row, /<span[^>]*class="[^"]*\bcatalog\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i));
    if (!catalog && cells.length >= 1) catalog = stripTags(cells[0]);
    if (cells.length >= 4) dateText = stripTags(cells[3]);
    if (cells.length >= 5) format = stripTags(cells[4]);
    if (!catalog) {
      catalog = cleanText(stripTags(firstMatch(row, /<span[^>]*class="[^"]*catalog[^"]*"[^>]*>([\s\S]*?)<\/span>/i)));
    }
    if (!dateText) {
      var dateMatch = row.match(/\b(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}|[A-Z][a-z]{2}\s+\d{4}|\d{4})\b/);
      dateText = dateMatch ? dateMatch[0] : "";
    }
    var rel = releaseValue(dateText);
    if (rel && rel.year) year = rel.year;
    var tags = [];
    if (/album-game/i.test(row)) tags.push("Game");
    if (/album-anime/i.test(row)) tags.push("Animation");
    if (/album-doujin/i.test(row)) tags.push("Doujin");
    if (/album-bootleg/i.test(row)) tags.push("Bootleg");
    if (/album-compilation/i.test(row)) tags.push("Compilation");
    if (/album-bonus/i.test(row)) tags.push("Bonus");
    if (/album-demo/i.test(row)) tags.push("Demo");
    tags = dedupeStrings(tags);
    if (!title) {
      for (var k = 0; k < links.length; k++) {
        if (links[k].id === albumId && links[k].text) { title = links[k].text; break; }
      }
    }
    if (!title) title = "Album " + albumId;
    var item = {
      ref: albumRef(albumId),
      kindId: ALBUM_KIND,
      name: cleanText(title.replace(/^\s*[\/\-]\s*/, "")),
      ids: { vgmdbid: String(albumId) },
      fields: {},
      state: "complete"
    };
    if (catalog) item.fields["caye.music:catalognumber"] = textValue(catalog);
    if (year) item.fields["caye.music:year"] = numberValue(year);
    if (rel && rel.released) {
      item.fields["caye.music:released"] = textValue(rel.released.at);
      item.fields["caye:all-day"] = { kind: "boolean", boolean: true };
    } else if (rel && rel.releasedText) {
      item.fields["caye.music:released"] = textValue(rel.releasedText);
    }
    if (format) item.fields["caye.music:edition"] = textValue(format);
    if (tags.length) item.fields["caye.music:tags"] = listValue(tags);
    seen[albumId] = true;
    out.push(item);
  }
  return out;
}

function searchUrl(context, query) {
  var base = baseUrl(context);
  var q = cleanText(query.q || query.text || "");
  var sort = cleanText(firstFilter(query, "sort") || query.sort || "relevance").toLowerCase();
  var u = base + "/search?q=" + encodeURIComponent(q) + "&type=album";
  if (sort === "title" || sort === "date" || sort === "cn") {
    u += "&field=" + encodeURIComponent(sort);
  }
  return u;
}

function filterByYear(items, query) {
  var yearFilter = cleanText(firstFilter(query, "year"));
  if (!yearFilter) return items;
  return (items || []).filter(function (item) {
    var y = item && item.fields && item.fields["caye.music:year"] && item.fields["caye.music:year"].number;
    return String(y || "") === yearFilter;
  });
}

function paginate(items, query) {
  var limit = clampInt(query && query.limit, 1, MAX_LIMIT, 50);
  var offset = parseInt(cleanText(query && query.cursor), 10);
  if (!isFinite(offset) || offset < 0) offset = 0;
  var sliced = (items || []).slice(offset, offset + limit);
  var next = offset + limit < (items || []).length ? String(offset + limit) : "";
  return { items: sliced, nextCursor: next, state: "complete" };
}
function parseListAlbumRows(html, opts) {
  opts = opts || {};
  var block = findDivById(html, "innermain") || html;
  var rows = extractRows(stripMenuPopups(block));
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.indexOf("/album/") === -1) continue;
    var cells = extractCells(row);
    if (cells.length < 2) continue;
    var albumId = "";
    var title = "";
    var titleCellIndex = -1;
    for (var c = 0; c < cells.length; c++) {
      var cellHtml = cells[c];
      if (cellHtml.indexOf("/album/") === -1) continue;
      var linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      var m;
      var cellBestTitle = "";
      var cellBestId = "";
      var cellBestRank = -1;
      while ((m = linkRe.exec(cellHtml)) !== null) {
        var attrs = m[1] || "";
        var href = decodeEntities(firstMatch(attrs, /\bhref\s*=\s*["']([^"']+)["']/i));
        var aid = parseAlbumIdFromUrl(href);
        if (!aid) continue;
        var txt = pickLangText(m[2] || "", "albumtitle") || stripTags(m[2] || "");
        txt = cleanText(txt.replace(/^\s*[\/\-]\s*/, ""));
        var rank = attrs.indexOf("albumtitle") !== -1 ? 2 : (txt ? 1 : 0);
        if (rank > cellBestRank || (rank === cellBestRank && !cellBestId)) {
          cellBestRank = rank;
          cellBestTitle = txt;
          cellBestId = aid;
        }
      }
      if (cellBestId && (cellBestTitle || !albumId)) {
        albumId = cellBestId;
        title = cellBestTitle;
        titleCellIndex = c;
        if (cellBestTitle) break;
      }
    }
    if (!albumId || seen[albumId] || !title) continue;

    var catalog = "";
    var dateText = "";
    var catalogSpan = firstMatch(cells[0], /<span[^>]*class="[^"]*\bcatalog\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    if (catalogSpan) catalog = stripTags(catalogSpan);
    var lines0 = cleanLines(cells[0]);
    if (!catalog && lines0.length) catalog = lines0[0];
    if (lines0.length >= 2 && releaseValue(lines0[1])) dateText = lines0[1];

    if (!dateText) {
      for (var j = 0; j < cells.length; j++) {
        if (j === titleCellIndex || j === 0) continue;
        var cand = stripTags(cells[j]);
        if (cand && cand.length < 40 && releaseValue(cand)) {
          dateText = cand;
          break;
        }
      }
    }
    if (!catalog && lines0.length && lines0[0] !== dateText) catalog = lines0[0];

    var rel = releaseValue(dateText);
    var fields = {};
    if (catalog && catalog.length < 120) fields["caye.music:catalognumber"] = textValue(catalog);
    if (rel && rel.year) fields["caye.music:year"] = numberValue(rel.year);
    if (rel && rel.released) {
      fields["caye.music:released"] = textValue(rel.released.at);
      fields["caye:all-day"] = { kind: "boolean", boolean: true };
    }
    if (opts.includeFormat && cells.length >= 5 && titleCellIndex !== cells.length - 1) {
      var fmt = stripTags(cells[cells.length - 1]);
      if (fmt && fmt !== dateText && fmt !== catalog) fields["caye.music:edition"] = textValue(fmt);
    }
    var tags = [];
    if (/album-game/i.test(row)) tags.push("Game");
    if (/album-anime/i.test(row)) tags.push("Animation");
    if (/album-doujin/i.test(row)) tags.push("Doujin");
    if (/album-bootleg/i.test(row)) tags.push("Bootleg");
    if (/album-compilation/i.test(row)) tags.push("Compilation");
    if (/album-bonus/i.test(row)) tags.push("Bonus");
    if (/album-demo/i.test(row)) tags.push("Demo");
    tags = dedupeStrings(tags);
    if (tags.length) fields["caye.music:tags"] = listValue(tags);

    var item = {
      ref: albumRef(albumId),
      kindId: ALBUM_KIND,
      name: title,
      ids: { vgmdbid: String(albumId) },
      fields: fields,
      state: "complete"
    };
    seen[albumId] = true;
    out.push(item);
  }
  return out;
}

function parseRecentRows(html, base) {
  return parseListAlbumRows(html, { includeFormat: false });
}

function parseAlphabeticalRows(html, base) {
  return parseListAlbumRows(html, { includeFormat: false });
}

var ALPHA_LETTERS = ["A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z","#"];

function normalizeAlphaLetter(raw) {
  var l = cleanText(raw || "").toUpperCase();
  if (l === "0-9" || l === "%23") l = "#";
  if (ALPHA_LETTERS.indexOf(l) === -1) return "";
  return l;
}

function parseAlphaCursor(cursor) {
  var raw = cleanText(cursor);
  if (!raw) return { letter: "A", page: 1, offset: 0 };
  var m = raw.match(/^([A-Z#]|0-9|%23)\s*[:/]\s*(\d+)(?:\s*[:/]\s*(\d+))?$/i);
  if (m) {
    return {
      letter: normalizeAlphaLetter(m[1]) || "A",
      page: clampInt(m[2], 1, 9999, 1),
      offset: clampInt(m[3], 0, 100000, 0)
    };
  }
  var single = normalizeAlphaLetter(raw);
  if (single) return { letter: single, page: 1, offset: 0 };
  return { letter: "A", page: 1, offset: 0 };
}

function parseRecentCursor(cursor) {
  var raw = cleanText(cursor);
  var m = raw.match(/^(\d+)\s*[:/]\s*(\d+)$/);
  if (m) return { page: clampInt(m[1], 1, 99999, 1), offset: clampInt(m[2], 0, 100000, 0) };
  var off = parseInt(raw, 10);
  if (isFinite(off) && off > 0) return { page: 1, offset: off };
  return { page: 1, offset: 0 };
}

function nextAlphaCursor(letter, page, gotCount, html) {
  var rawHtml = String(html || "");
  var aRe = /<a\b([^>]*)>/gi;
  var m;
  while ((m = aRe.exec(rawHtml)) !== null) {
    var attrs = m[1] || "";
    if (!/\brel\s*=\s*["'][^"']*\bnext\b[^"']*["']/i.test(attrs)) continue;
    var href = decodeEntities(firstMatch(attrs, /\bhref\s*=\s*["']([^"']+)["']/i));
    if (href.indexOf("albums.php") === -1) continue;
    var ltrM = href.match(/[?&]ltr=([^&]+)/i);
    var pgM = href.match(/[?&]page=(\d+)/i);
    var ltr = ltrM ? normalizeAlphaLetter(decodeURIComponent(ltrM[1])) : "";
    var pg = pgM ? parseInt(pgM[1], 10) : 1;
    if (ltr && pg >= 1 && (ltr !== letter || pg !== page)) return ltr + ":" + String(pg);
  }
  var idx = ALPHA_LETTERS.indexOf(letter);
  if (idx === -1) idx = 0;
  if (gotCount >= PAGE_SIZE) return ALPHA_LETTERS[idx] + ":" + String(page + 1);
  if (idx + 1 < ALPHA_LETTERS.length) return ALPHA_LETTERS[idx + 1] + ":1";
  return "";
}

function normalizeLimit(query) {
  return clampInt(query && query.limit, 1, MAX_LIMIT, 50);
}

async function catalogSpec() {
  return {
    methods: ["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"],
    kinds: [ARTIST_KIND, ALBUM_KIND, TRACK_KIND],
    connectionScopes: ["server"],
    identifierTags: [
      { tag: "vgmdbid", type: "album" },
      { tag: "vgmdbid", type: "artist" }
    ],
    feeds: [
      { id: "recent", name: "Recently added albums", kindIds: [ALBUM_KIND] },
      { id: "alphabetical", name: "Albums A-Z", kindIds: [ALBUM_KIND] }
    ],
    filters: [
      {
        key: "sort",
        values: [
          { id: "relevance", label: "Relevance" },
          { id: "title", label: "Title" },
          { id: "date", label: "Date" },
          { id: "cn", label: "Catalog number" }
        ]
      },
      { key: "year" }
    ]
  };
}

async function catalogFind(context, input) {
  var query = input || {};
  var q = cleanText(query.q || query.text || "");
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var url = searchUrl(context, query);
  var page = await fetchPage(context, url, { cache: true, ttlSeconds: SEARCH_CACHE_TTL });
  if (page.notFound) return { items: [], nextCursor: "", state: "complete" };
  var finalUrl = cleanText(page.finalUrl || page.url || url);
  var albumId = parseAlbumIdFromUrl(finalUrl);
  if (albumId && looksLikeAlbumPage(page.body, finalUrl)) {
    var item = buildAlbumItemFromPage(page.body, albumId, finalUrl, context);
    delete item._tracks;
    delete item._childCount;
    var exact = filterByYear([item], query);
    if (exact.length) await enrichAlbumArtistImages(context, exact[0]);
    return { items: exact, nextCursor: "", state: "complete" };
  }
  if (finalUrl && finalUrl.indexOf("/search") === -1) {
    return { items: [], nextCursor: "", state: "complete" };
  }
  var rows = parseSearchAlbumRows(page.body, baseUrl(context));
  rows = filterByYear(rows, query);
  var result = paginate(rows, query);
  await enrichCovers(context, result.items);
  return result;
}

async function catalogBrowse(context, input) {
  var query = input || {};
  var feed = cleanText(query.feed).toLowerCase();
  if (!feed) return { items: [], nextCursor: "", state: "complete" };
  var base = baseUrl(context);
  if (feed === "recent") {
    var rCur = parseRecentCursor(query.cursor);
    var recentUrl = base + "/db/recent.php?do=view_albums" + (rCur.page > 1 ? "&page=" + String(rCur.page) : "");
    var recentPage = await fetchPage(context, recentUrl, { cache: true, ttlSeconds: SEARCH_CACHE_TTL });
    if (recentPage.notFound) return { items: [], nextCursor: "", state: "complete" };
    var recentRows = parseRecentRows(recentPage.body, base);
    var rLimit = normalizeLimit(query);
    var rSlice = recentRows.slice(rCur.offset, rCur.offset + rLimit);
    var rNext = "";
    if (rCur.offset + rLimit < recentRows.length) rNext = String(rCur.page) + ":" + String(rCur.offset + rLimit);
    else if (recentRows.length > 0) rNext = String(rCur.page + 1) + ":0";
    await enrichCovers(context, rSlice);
    return { items: rSlice, nextCursor: rNext, state: "complete" };
  }
  if (feed === "alphabetical") {
    var cur = parseAlphaCursor(query.cursor);
    var alphaUrl = base + "/db/albums.php?ltr=" + encodeURIComponent(cur.letter) + "&field=title&perpage=" + String(PAGE_SIZE) + (cur.page > 1 ? "&page=" + String(cur.page) : "");
    var alphaPage = await fetchPage(context, alphaUrl, { cache: true, ttlSeconds: SEARCH_CACHE_TTL });
    if (alphaPage.notFound) {
      var nextMissing = nextAlphaCursor(cur.letter, cur.page, 0, "");
      return { items: [], nextCursor: nextMissing, state: "complete" };
    }
    var alphaRows = parseAlphabeticalRows(alphaPage.body, base);
    var aLimit = normalizeLimit(query);
    var aSlice = alphaRows.slice(cur.offset, cur.offset + aLimit);
    var nextCursor = "";
    if (cur.offset + aLimit < alphaRows.length) {
      nextCursor = cur.letter + ":" + String(cur.page) + ":" + String(cur.offset + aLimit);
    } else {
      nextCursor = nextAlphaCursor(cur.letter, cur.page, alphaRows.length, alphaPage.body);
    }
    await enrichCovers(context, aSlice);
    return { items: aSlice, nextCursor: nextCursor, state: "complete" };
  }
  return { items: [], nextCursor: "", state: "complete" };
}
function missingRead(type, nativeId) {
  var kindId = kindFromType(type);
  return {
    ref: { providerId: CATALOG_PROVIDER, type: type, nativeId: cleanText(nativeId) },
    kindId: kindId,
    name: "",
    fields: {},
    state: "missing"
  };
}

function trackFromAlbum(albumItem, nativeId) {
  if (!albumItem) return null;
  var sources = [];
  if (Array.isArray(albumItem._tracks)) sources = sources.concat(albumItem._tracks);
  if (Array.isArray(albumItem.children)) sources = sources.concat(albumItem.children);
  for (var i = 0; i < sources.length; i++) {
    if (cleanText(sources[i] && sources[i].ref && sources[i].ref.nativeId) === cleanText(nativeId)) return sources[i];
  }
  return null;
}

async function readAlbum(context, id, details, opts) {
  var base = baseUrl(context);
  var url = base + "/album/" + encodeURIComponent(String(id));
  var page = await fetchPage(context, url, { cache: true, ttlSeconds: CACHE_TTL });
  if (page.notFound || !looksLikeAlbumPage(page.body, page.finalUrl || url)) {
    return missingRead("album", String(id));
  }
  var item = buildAlbumItemFromPage(page.body, String(id), page.finalUrl || url, context);
  var children = (item._tracks || []).map(function (t) {
    var copy = {
      ref: t.ref,
      kindId: t.kindId,
      name: t.name,
      fields: t.fields || {},
      state: t.state || "complete"
    };
    if (item.artwork && item.artwork.length) copy.artwork = item.artwork;
    return copy;
  });
  var childCount = children.length;
  delete item._tracks;
  delete item._childCount;
  var wantChildren = !!(details && details.indexOf("children") !== -1);
  if (wantChildren) item.children = children;
  else item.childCount = childCount;
  if (!opts || !opts.skipArtistImages) await enrichAlbumArtistImages(context, item);
  return item;
}

async function readArtist(context, id) {
  var base = baseUrl(context);
  var url = base + "/artist/" + encodeURIComponent(String(id));
  var page = await fetchPage(context, url, { cache: true, ttlSeconds: CACHE_TTL });
  if (page.notFound || !looksLikeArtistPage(page.body, page.finalUrl || url)) {
    return missingRead("artist", String(id));
  }
  return buildArtistItemFromPage(page.body, String(id), context);
}

async function readTrack(context, nativeId, details) {
  var id = cleanText(nativeId);
  var m = id.match(/^(\d+):(\d+):(\d+)$/);
  if (!m) return missingRead("track", id);
  var album = await readAlbum(context, m[1], ["children"], { skipArtistImages: true });
  if (!album || album.state === "missing") return missingRead("track", id);
  var track = trackFromAlbum(album, id);
  if (!track) return missingRead("track", id);
  var out = {
    ref: { providerId: CATALOG_PROVIDER, type: "track", nativeId: id },
    kindId: TRACK_KIND,
    name: track.name,
    fields: {},
    summary: album && album.name ? album.name : undefined,
    state: "complete"
  };
  for (var k in (track.fields || {})) {
    if (Object.prototype.hasOwnProperty.call(track.fields, k)) out.fields[k] = track.fields[k];
  }
  if (album && album.fields && album.fields["caye.music:albumArtist"]) {
    out.fields["caye.music:artist"] = album.fields["caye.music:albumArtist"];
  }
  if (album && album.artwork && album.artwork.length) out.artwork = album.artwork;
  return out;
}

async function catalogRead(context, input) {
  var query = input || {};
  var nativeId = cleanText(query.nativeId);
  var type = cleanText(query.type) || typeFromNativeId(nativeId);
  if (!nativeId) return missingRead(type || "album", "");
  if (type === "artist" || /^\d+$/.test(nativeId) && query.type === "artist") return readArtist(context, nativeId);
  if (type === "track" || /^\d+:\d+:\d+$/.test(nativeId)) return readTrack(context, nativeId, query.details || []);
  if (!/^\d+$/.test(nativeId)) return missingRead(type || "album", nativeId);
  return readAlbum(context, nativeId, query.details || []);
}

async function actionRun(context, input) {
  var actionId = cleanText(input && input.actionId);
  if (actionId === "v.vgmdbplugin:login") {
    throw makeChallengeError(baseUrl(context) + "/login");
  }
  if (actionId === "v.vgmdbplugin:check") {
    var page = await fetchPage(context, baseUrl(context) + "/", { cache: false });
    var ok = page && page.status >= 200 && page.status < 400 && !page.notFound;
    var title = extractAlbumTitle(page.body) || extractArtistTitle(page.body) || "";
    var msg = ok ? "VGMdb reachable." : "VGMdb check failed.";
    if (title) msg += " (" + title + ")";
    return { kind: "text", text: msg };
  }
  return { kind: "text", text: "Unknown VGMdb action." };
}

caye.register(CATALOG_PROVIDER, {
  catalog: {
    spec: function (context) { return catalogSpec(context); },
    find: function (context, input) { return catalogFind(context, input || {}); },
    read: function (context, input) { return catalogRead(context, input || {}); },
    browse: function (context, input) { return catalogBrowse(context, input || {}); }
  }
});

caye.register(TOOLS_PROVIDER, {
  action: {
    run: function (context, input) { return actionRun(context, input || {}); }
  }
});
