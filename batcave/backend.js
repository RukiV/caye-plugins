const CATALOG_PROVIDER = "v.batcaveplugin:catalog";
const SOURCE_PROVIDER = "v.batcaveplugin:source";
const ACQUISITION_PROVIDER = "v.batcaveplugin:downloads";
const TOOLS_PROVIDER = "v.batcaveplugin:tools";
const LOGIN_ACTION = "v.batcaveplugin:login";
const CHECK_ACTION = "v.batcaveplugin:check";
const DEFAULT_BASE = "https://batcave.biz";
const SERIES_KIND = "caye.manga:manga";
const CHAPTER_KIND = "caye.manga:chapter";
const READER_AJAX = "/engine/ajax/controller.php?mod=api&action=reader/getChapterData";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
const CACHE_TTL = 900;
const PAGES_TTL = 21600;
const OPTID_TTL = 604800;
const POW_MAX = 3000000;

function baseUrl(context) {
  var cfg = (context && context.config) || {};
  var shared = (context && context.shared) || {};
  var raw = cfg.siteUrl || shared.siteUrl || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, "");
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

function cleanText(value) {
  return decodeEntities(String(value || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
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

async function cacheGetJson(key) {
  try {
    var v = await caye.cache.get({ key: key });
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

function absoluteUrl(base, url) {
  var u = String(url || "");
  if (!u) return "";
  if (u.indexOf("http://") === 0 || u.indexOf("https://") === 0) return u;
  if (u.indexOf("//") === 0) return "https:" + u;
  return String(base || "").replace(/\/+$/, "") + "/" + u.replace(/^\/+/, "");
}

function futureIso(minutes) {
  return new Date(Date.now() + (minutes || 15) * 60 * 1000).toISOString();
}

function sourceRefFor(type, nativeId) {
  return { providerId: SOURCE_PROVIDER, type: type, nativeId: nativeId };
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
  if (!res) return false;
  var mitigated = headerValue(res.headers, "cf-mitigated").toLowerCase();
  if (mitigated && mitigated !== "none") return true;
  var finalUrl = String(res.url || "");
  if (/\/_c(?:[?#]|$)/i.test(finalUrl)) return true;
  var loc = headerValue(res.headers, "location");
  if (loc && /\/_c(?:[?#]|$)/i.test(loc)) return true;
  var lower = String(body || "").toLowerCase();
  if (lower.indexOf("<title>just a moment...</title>") !== -1) return true;
  if (lower.indexOf("challenges.cloudflare.com") !== -1) return true;
  if (lower.indexOf("cf-browser-verification") !== -1) return true;
  if (lower.indexOf("attention required! | cloudflare") !== -1) return true;
  if (lower.indexOf("ddos-guard") !== -1) return true;
  if (lower.indexOf("targeturl = decodeuricomponent") !== -1) return true;
  if (lower.indexOf("__guard_trust") !== -1) return true;
  var status = (res && res.status) || 0;
  if ((status === 403 || status === 503) && (lower.indexOf("just a moment") !== -1 || lower.indexOf("enable javascript and cookies to continue") !== -1)) return true;
  return false;
}

function makeChallengeError(url) {
  return {
    code: "challenge",
    url: url,
    message: "Batcave.biz asks you to pass its human check. Use the Log in to Batcave action, solve the check in the opened window, then close it to save your session."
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
  if (isChallenge(res, body)) throw makeChallengeError(url);
  if (status === 404) return { status: 404, body: body, finalUrl: finalUrl, url: url, notFound: true };
  if (status >= 500 || status === 403 || status === 503 || status === 0) {
    throw { code: "unavailable", message: "Batcave returned HTTP " + String(status || "error") + "." };
  }
  return { status: status, body: body, finalUrl: finalUrl, url: url };
}

async function postForm(context, url, form) {
  var body = Object.keys(form).map(function (k) {
    return encodeURIComponent(k) + "=" + encodeURIComponent(form[k]);
  }).join("&");
  var res;
  try {
    res = await caye.http({
      url: url,
      method: "POST",
      headers: Object.assign({}, HEADERS, {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest"
      }),
      body: body,
      timeoutMs: 15000
    });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Batcave request failed: " + String(err.message || e) };
  }
  var text = String((res && res.body) || "");
  if (isChallenge(res, text)) throw makeChallengeError(url);
  if ((res.status || 0) >= 400) throw { code: "unavailable", message: "Batcave POST returned HTTP " + String(res.status) + "." };
  return text;
}

async function postJson(context, url, payload, referer) {
  var headers = Object.assign({}, HEADERS, {
    "Content-Type": "application/json",
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": baseUrl(context),
    "Referer": referer || baseUrl(context) + "/"
  });
  var res;
  try {
    res = await caye.http({ url: url, method: "POST", headers: headers, body: JSON.stringify(payload), timeoutMs: 20000 });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Batcave reader API failed: " + String(err.message || e) };
  }
  var text = String((res && res.body) || "");
  if (isChallenge(res, text)) throw makeChallengeError(referer || url);
  if ((res.status || 0) >= 400) throw { code: "unavailable", message: "Batcave reader API returned HTTP " + String(res.status) + "." };
  try { return JSON.parse(text); } catch (e) { throw { code: "unavailable", message: "Batcave reader API returned invalid JSON." }; }
}

// ---------- IDs ----------

function stemFromHref(href) {
  var m = String(href || "").match(/(\d{2,}-[a-z0-9][a-z0-9-]*?)\.html(?:[?#]|$)/i);
  return m ? m[1] : "";
}

function comicIdFromStem(stem) {
  var m = String(stem || "").match(/^(\d+)/);
  return m ? m[1] : "";
}

function comicPageUrl(context, stem) {
  return baseUrl(context) + "/" + stem + ".html";
}

function buildChapterNativeId(stem, chapter) {
  return stem + "/" + chapter.id + (chapter.xhash || "");
}

function parseChapterNativeId(nativeId) {
  var s = String(nativeId || "");
  var slash = s.indexOf("/");
  if (slash === -1) return null;
  var stem = s.slice(0, slash);
  var suffix = s.slice(slash + 1);
  var m = suffix.match(/^(\d+)([\s\S]*)$/);
  if (!m || !/^\d{2,}-/.test(stem)) return null;
  return { stem: stem, comicId: comicIdFromStem(stem), chapterId: m[1], xhash: m[2] || "", suffix: suffix };
}

// ---------- Parsing ----------

function parseComicLinks(html, base) {
  var body = String(html || "");
  var map = {};
  var order = [];
  var re = /<a\b[^>]*?href=["']([^"']*?(\d{2,}-[a-z0-9][a-z0-9-]*?)\.html[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(body)) !== null) {
    var href = m[1];
    var stem = m[2];
    var inner = m[3] || "";
    var id = comicIdFromStem(stem) || stem;
    var title = cleanText(inner);
    if (!map[id]) {
      var start = Math.max(0, m.index - 1800);
      var end = Math.min(body.length, m.index + m[0].length + 1800);
      var win = body.slice(start, end);
      var cover = "";
      var imgM = win.match(/<img[^>]+?(?:data-src|src)=["']([^"']+\.(?:jpe?g|png|webp|avif))(?:\?[^"']*)?["']/i);
      if (imgM) cover = imgM[1];
      map[id] = {
        issueId: id,
        stem: stem,
        title: title,
        coverUrl: cover ? absoluteUrl(base, cover) : "",
        url: absoluteUrl(base, href)
      };
      order.push(id);
    } else if (title && (!map[id].title || title.length > map[id].title.length)) {
      map[id].title = title;
    }
  }
  return order.map(function (id) {
    var rec = map[id];
    if (!rec.title) rec.title = rec.stem.replace(/^\d+-/, "").replace(/-/g, " ");
    return rec;
  });
}

function parsePaginationHasNext(html, currentPage) {
  var maxPage = currentPage;
  var re = /\/page\/(\d+)\//g;
  var m;
  while ((m = re.exec(String(html || ""))) !== null) {
    var n = parseInt(m[1], 10);
    if (isFinite(n) && n > maxPage) maxPage = n;
  }
  return maxPage > currentPage;
}

function extractDataJson(html) {
  var body = String(html || "");
  var marker = "window.__DATA__";
  var idx = body.indexOf(marker);
  if (idx === -1) return null;
  var eq = body.indexOf("=", idx + marker.length);
  if (eq === -1) return null;
  var i = eq + 1;
  while (i < body.length && body[i] !== "{") i++;
  if (i >= body.length) return null;
  var depth = 0;
  var inStr = false;
  var escaped = false;
  var quote = "";
  var start = i;
  for (; i < body.length; i++) {
    var ch = body[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === "\"" || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  try { return JSON.parse(body.slice(start, i)); } catch (e) { return null; }
}

function parseDetailList(html) {
  var out = {};
  var re = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  var m;
  while ((m = re.exec(String(html || ""))) !== null) {
    var text = cleanText(m[1]);
    var cm = text.match(/^([^:]{2,40}?)\s*:\s*(.+)$/);
    if (!cm) continue;
    var label = cm[1].trim().toLowerCase();
    var value = cm[2].trim();
    if (label.indexOf("writer") !== -1) out.writer = value;
    else if (label.indexOf("artist") !== -1) out.artist = value;
    else if (label.indexOf("publisher") !== -1) out.publisher = value;
    else if (label === "year" || label.indexOf("release year") !== -1) out.year = value;
    else if (label.indexOf("release type") !== -1) out.releaseType = value;
  }
  return out;
}

function parseComicPage(html, base, stem) {
  var body = String(html || "");
  var out = {
    stem: stem,
    comicId: comicIdFromStem(stem),
    title: "",
    description: "",
    coverUrl: "",
    year: 0,
    publisher: "",
    writer: "",
    artist: "",
    releaseType: "",
    tags: [],
    chapters: []
  };

  var h1M = body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1M) out.title = cleanText(h1M[1]);

  var posterM = body.match(/page__poster[\s\S]{0,1200}?<img[^>]+?(?:src|data-src)=["']([^"']+)["']/i);
  if (posterM) out.coverUrl = absoluteUrl(base, posterM[1]);
  if (!out.coverUrl) {
    var ogM = body.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
    if (ogM) out.coverUrl = absoluteUrl(base, ogM[1]);
  }

  var descM = body.match(/page__text[^>]*>([\s\S]*?)<\/div>/i);
  if (descM) out.description = cleanText(descM[1]);
  if (!out.description) {
    var metaM = body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    if (metaM) out.description = decodeEntities(metaM[1]).trim();
  }

  var details = parseDetailList(body);
  if (details.writer) out.writer = details.writer;
  if (details.artist) out.artist = details.artist;
  if (details.publisher) out.publisher = details.publisher;
  if (details.releaseType) out.releaseType = details.releaseType;
  if (details.year) {
    var ym = String(details.year).match(/(\d{4})/);
    if (ym) out.year = parseInt(ym[1], 10);
  }
  if (!out.year) {
    var yearM = body.match(/\b(19\d{2}|20\d{2})\b/);
    if (yearM) out.year = parseInt(yearM[1], 10);
  }

  var tagRe = /<a\b[^>]+href=["'][^"']*\/ComicList\/g=[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  var tm;
  while ((tm = tagRe.exec(body)) !== null) {
    var tag = cleanText(tm[1]);
    if (tag && out.tags.indexOf(tag) === -1) out.tags.push(tag);
  }

  var data = extractDataJson(body);
  if (data && Array.isArray(data.chapters)) {
    var xhash = data.xhash ? String(data.xhash) : "";
    var newsId = data.news_id ? String(data.news_id) : out.comicId;
    out.comicId = newsId || out.comicId;
    out.chapters = data.chapters.map(function (ch) {
      return {
        id: ch.id,
        number: typeof ch.posi === "number" ? ch.posi : parseFloat(ch.posi) || 0,
        title: ch.title ? String(ch.title) : ("Chapter " + ch.id),
        date: ch.date ? String(ch.date) : "",
        xhash: xhash
      };
    }).filter(function (ch) { return ch.id !== undefined && ch.id !== null; });
  }

  return out;
}

async function fetchComic(context, stem) {
  var base = baseUrl(context);
  var page = await fetchPage(context, comicPageUrl(context, stem));
  return parseComicPage(page.body, base, stem);
}

async function searchComics(context, query, pageNum) {
  var base = baseUrl(context);
  var q = encodeURIComponent(String(query || "").trim());
  var page = Math.max(1, pageNum || 1);
  var url = base + "/search/" + q + "/";
  if (page > 1) url = base + "/search/" + q + "/page/" + page + "/";
  var res = await fetchPage(context, url);
  return { rows: parseComicLinks(res.body, base), hasNext: parsePaginationHasNext(res.body, page), page: page };
}

async function fetchLatest(context, pageNum) {
  var base = baseUrl(context);
  var page = Math.max(1, pageNum || 1);
  var url = base + "/";
  if (page > 1) url = base + "/page/" + page + "/";
  var res = await fetchPage(context, url);
  return { rows: parseComicLinks(res.body, base), hasNext: parsePaginationHasNext(res.body, page), page: page };
}

async function fetchPopular(context, pageNum) {
  var base = baseUrl(context);
  var page = Math.max(1, pageNum || 1);
  var url = base + "/comix/";
  if (page > 1) url = base + "/comix/page/" + page + "/";
  var html = await postForm(context, url, {
    dlenewssortby: "rating",
    dledirection: "desc",
    set_new_sort: "dle_sort_cat_1",
    set_direction_sort: "dle_direction_cat_1"
  });
  return { rows: parseComicLinks(html, base), hasNext: parsePaginationHasNext(html, page), page: page };
}

// ---------- SHA-256 + reader proof of work ----------

function rotr32(x, n) { return (x >>> n) | (x << (32 - n)); }

function sha256Hex(message) {
  var bytes = [];
  var str = String(message);
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    } else if (c >= 0xD800 && c <= 0xDBFF) {
      var c2 = str.charCodeAt(++i);
      var cp = 0x10000 + ((c & 0x3FF) << 10) + (c2 & 0x3FF);
      bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    } else {
      bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  var bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  bytes.push(0, 0, 0, 0);
  bytes.push((bitLen >>> 24) & 255, (bitLen >>> 16) & 255, (bitLen >>> 8) & 255, bitLen & 255);

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var w = new Array(64);

  for (var off = 0; off < bytes.length; off += 64) {
    for (var t = 0; t < 16; t++) {
      var j = off + t * 4;
      w[t] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (t = 16; t < 64; t++) {
      var s0 = rotr32(w[t - 15], 7) ^ rotr32(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      var s1 = rotr32(w[t - 2], 17) ^ rotr32(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (t = 0; t < 64; t++) {
      var S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      var ch = (e & f) ^ ((~e) & g);
      var t1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      var S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  var hex = "";
  for (i = 0; i < 8; i++) hex += ("00000000" + H[i].toString(16)).slice(-8);
  return hex;
}

function hexLeadingZeroBits(hex) {
  var n = 0;
  for (var i = 0; i < hex.length; i++) {
    var v = parseInt(hex.charAt(i), 16);
    if (v === 0) { n += 4; continue; }
    if (v < 2) n += 3;
    else if (v < 4) n += 2;
    else if (v < 8) n += 1;
    break;
  }
  return n;
}

function randomNonce() {
  var s = "";
  for (var i = 0; i < 16; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

function solveReaderPoW(token, mode, difficulty) {
  var diff = parseInt(difficulty, 10);
  if (!isFinite(diff) || diff <= 0) diff = 8;
  var nonce = randomNonce();
  for (var counter = 0; counter < POW_MAX; counter++) {
    var digest = sha256Hex(String(token) + "|" + nonce + "|" + String(mode || "modern") + "|" + counter);
    if (hexLeadingZeroBits(digest) >= diff) return { nonce: nonce, solution: String(counter) };
  }
  throw { code: "unavailable", message: "Could not solve the Batcave reader proof of work." };
}

async function getChapterPages(context, chapterNativeId) {
  var parsed = parseChapterNativeId(chapterNativeId);
  if (!parsed) throw { code: "not-found", message: "Invalid Batcave chapter reference." };
  var base = baseUrl(context);
  var readerUrl = base + "/reader/" + parsed.comicId + "/" + parsed.suffix;
  var page = await fetchPage(context, readerUrl);
  var data = extractDataJson(page.body);
  if (!data || !data.rk) throw { code: "unavailable", message: "Batcave reader data was not found." };

  var solved = solveReaderPoW(data.rk, data.rp, data.rv);
  var payload = {
    news_id: data.news_id ? Number(data.news_id) : Number(parsed.comicId),
    chapter_id: data.chapter_id ? Number(data.chapter_id) : Number(parsed.chapterId),
    rk: data.rk,
    rn: solved.nonce,
    rs: solved.solution,
    rp: data.rp || "modern",
    hydrate: 1
  };
  var json = await postJson(context, base + READER_AJAX, payload, readerUrl);
  var d = json && json.data ? json.data : {};
  var images = Array.isArray(d.images) ? d.images : [];
  var count = typeof d.pages === "number" && d.pages > 0 ? d.pages : images.length;
  var out = [];
  for (var i = 0; i < images.length && i < count; i++) {
    var img = String(images[i] || "").trim();
    if (!img) continue;
    out.push({ id: String(i), name: "Page " + (i + 1), url: absoluteUrl(base, img) });
  }
  if (!out.length) throw { code: "unavailable", message: "Batcave returned no readable pages." };
  return out;
}

async function chapterPagesCached(context, chapterNativeId) {
  var key = "pages:" + shortHash(chapterNativeId);
  var cached = await cacheGetJson(key);
  if (cached && Array.isArray(cached.pages) && cached.pages.length) return cached.pages;
  var pages = await getChapterPages(context, chapterNativeId);
  await cacheSetJson(key, { pages: pages }, PAGES_TTL);
  return pages;
}

function findChapter(comic, chapterId) {
  if (!comic || !Array.isArray(comic.chapters)) return null;
  for (var i = 0; i < comic.chapters.length; i++) {
    if (String(comic.chapters[i].id) === String(chapterId)) return comic.chapters[i];
  }
  return comic.chapters[0] || null;
}

// ---------- Catalog item ----------

function buildSeriesItem(comic) {
  var fields = {};
  if (comic.year) fields["caye.manga:year"] = { kind: "number", number: comic.year };
  var artwork = [];
  if (comic.coverUrl) artwork.push({ role: "cover", mediaType: "image/jpeg", url: comic.coverUrl });
  var item = {
    ref: { providerId: CATALOG_PROVIDER, type: "manga", nativeId: comic.stem },
    kindId: SERIES_KIND,
    name: comic.title || comic.stem,
    summary: comic.description || "",
    fields: fields,
    childCount: comic.chapters.length,
    equivalents: [sourceRefFor("manga", comic.stem)]
  };
  if (artwork.length) item.artwork = artwork;
  return item;
}

function buildChapterItem(stem, chapter) {
  var nid = buildChapterNativeId(stem, chapter);
  return {
    ref: { providerId: CATALOG_PROVIDER, type: "chapter", nativeId: nid },
    kindId: CHAPTER_KIND,
    name: chapter.title || ("Chapter " + chapter.id),
    fields: {},
    equivalents: [sourceRefFor("chapter", nid)]
  };
}

// ---------- Catalog provider ----------

async function catalogSpec() {
  return {
    methods: ["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"],
    kinds: [SERIES_KIND, CHAPTER_KIND],
    feeds: [
      { id: "recent", name: "Latest", kindIds: [SERIES_KIND] },
      { id: "popular", name: "Popular", kindIds: [SERIES_KIND] }
    ],
    filters: [
      {
        key: "sort",
        values: [
          { id: "newest", label: "Newest" },
          { id: "rating", label: "Top rated" }
        ]
      }
    ],
    connectionScopes: ["server"]
  };
}

async function catalogFind(context, query) {
  query = query || {};
  var q = query.q ? String(query.q).trim() : (query.text ? String(query.text).trim() : "");
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 50;
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var page = Math.max(1, parseInt(query.cursor, 10) || 1);
  try {
    var result = await searchComics(context, q, page);
    var rows = result.rows.slice(0, limit);
    var items = rows.map(function (r) {
      return buildSeriesItem({ stem: r.stem, title: r.title, coverUrl: r.coverUrl, description: "", year: 0, chapters: [] });
    });
    return { items: items, nextCursor: result.hasNext ? String(page + 1) : "", state: "complete" };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "partial" };
  }
}

async function catalogBrowse(context, query) {
  query = query || {};
  var feed = query.feed || "recent";
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 50;
  var page = Math.max(1, parseInt(query.cursor, 10) || 1);
  try {
    var result;
    if (feed === "popular") result = await fetchPopular(context, page);
    else result = await fetchLatest(context, page);
    var items = result.rows.slice(0, limit).map(function (r) {
      return buildSeriesItem({ stem: r.stem, title: r.title, coverUrl: r.coverUrl, description: "", year: 0, chapters: [] });
    });
    return { items: items, nextCursor: result.hasNext ? String(page + 1) : "", state: "complete" };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "partial" };
  }
}

async function catalogRead(context, query) {
  query = query || {};
  var nativeId = String(query.nativeId || "").trim();
  var details = query.details || [];
  var emptyRef = { providerId: CATALOG_PROVIDER, type: "manga", nativeId: "unknown" };
  if (!nativeId) {
    return { ref: emptyRef, kindId: SERIES_KIND, name: "Unknown", fields: {}, childCount: 0 };
  }
  try {
    var comic = await fetchComic(context, nativeId);
    var item = buildSeriesItem(comic);
    item.ref = { providerId: CATALOG_PROVIDER, type: query.type || "manga", nativeId: nativeId };
    if (details.indexOf("children") !== -1) {
      item.children = comic.chapters.map(function (ch) { return buildChapterItem(comic.stem, ch); });
    }
    item.childCount = comic.chapters.length;
    return item;
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return {
      ref: { providerId: CATALOG_PROVIDER, type: query.type || "manga", nativeId: nativeId },
      kindId: SERIES_KIND,
      name: "Unknown",
      fields: {},
      childCount: 0
    };
  }
}

// ---------- Source provider ----------

async function sourceSearch(context, query) {
  query = query || {};
  var q = query.q ? String(query.q).trim() : (query.text ? String(query.text).trim() : "");
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var limit = query.limit ? Math.min(Math.max(query.limit, 1), 200) : 20;
  try {
    var result = await searchComics(context, q, 1);
    var items = result.rows.slice(0, limit).map(function (r) {
      return { ref: sourceRefFor("manga", r.stem), name: r.title };
    });
    return { items: items, nextCursor: "", state: "complete" };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "complete" };
  }
}

async function sourceRead(context, ref) {
  ref = ref || {};
  var nativeId = String(ref.nativeId || "").trim();
  if (!nativeId || nativeId === "unknown") {
    return { ref: sourceRefFor("manga", "unknown"), name: "Unknown" };
  }
  try {
    var comic = await fetchComic(context, nativeId);
    return { ref: sourceRefFor("manga", comic.stem), name: comic.title || comic.stem };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { ref: sourceRefFor("manga", "unknown"), name: "Unknown" };
  }
}

async function sourceList(context, ref) {
  ref = ref || {};
  var nativeId = String(ref.nativeId || "").trim();
  var choices = { quality: [{ id: "pages", label: "Pages" }] };
  if (!nativeId) return { installments: [], choices: choices };
  try {
    var comic = await fetchComic(context, nativeId);
    var installments = comic.chapters.map(function (ch) {
      return {
        number: ch.number || undefined,
        name: ch.title || ("Chapter " + ch.id),
        ref: sourceRefFor("chapter", buildChapterNativeId(comic.stem, ch))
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
  var nativeId = String(ref.nativeId || "");
  if (!parseChapterNativeId(nativeId)) return { items: [], state: "missing" };
  try {
    var pages = await chapterPagesCached(context, nativeId);
    return {
      items: [{
        id: "pages",
        capabilities: ["pages"],
        origin: "http",
        expiresAt: futureIso(30),
        tracks: [],
        ranges: [],
        pages: pages.map(function (p) { return { id: p.id, name: p.name }; })
      }],
      state: "complete"
    };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], state: "missing" };
  }
}

function normalizeExpiry(handle) {
  var exp = handle && handle.expiresAt;
  var t = exp ? Date.parse(exp) : NaN;
  if (!isFinite(t) || t <= Date.now() + 1000) return futureIso(30);
  if (t > Date.now() + 23 * 3600 * 1000) return new Date(Date.now() + 23 * 3600 * 1000).toISOString();
  return exp;
}

async function sourceResolve(context, input) {
  input = input || {};
  var ref = input.ref || {};
  var nativeId = String(ref.nativeId || "");
  var pageId = input.pageId !== undefined && input.pageId !== null ? String(input.pageId) : "";
  var sourceId = String(input.sourceId || "pages");

  if (!nativeId) {
    var probe = await caye.http({ url: baseUrl(context) + "/", mode: "handle", timeoutMs: 15000 });
    if (!probe || !probe.handle) throw { code: "unavailable", message: "Could not open Batcave page handle." };
    return {
      id: sourceId,
      capabilities: ["pages"],
      origin: "http",
      expiresAt: normalizeExpiry(probe.handle),
      handle: probe.handle,
      tracks: [],
      ranges: []
    };
  }

  var pages = await chapterPagesCached(context, nativeId);
  var page = null;
  if (pageId) {
    for (var i = 0; i < pages.length; i++) if (pages[i].id === pageId) { page = pages[i]; break; }
  }
  if (!page) page = pages[0];
  if (!page) throw { code: "not-found", message: "Requested Batcave page was not found." };

  var res = await caye.http({ url: page.url, mode: "handle", timeoutMs: 30000 });
  if (!res || !res.handle) throw { code: "unavailable", message: "Could not open Batcave image handle." };
  return {
    id: sourceId,
    capabilities: ["pages"],
    origin: "http",
    expiresAt: normalizeExpiry(res.handle),
    handle: res.handle,
    tracks: [],
    ranges: []
  };
}

// ---------- Downloads ----------

function buildDirectOption(params) {
  var opt = {
    id: params.id,
    name: params.name,
    kind: "direct",
    uri: params.url,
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
    group: params.group || "",
    pageUrl: params.pageUrl
  };
  if (params.size > 0 && isFinite(params.size)) {
    opt.size = Math.round(params.size);
    opt.files[0].size = opt.size;
  }
  return opt;
}

async function makeImageOptionId(url) {
  var direct = "img:" + url;
  if (direct.length <= 200) return direct;
  var id = "bci" + shortHash(url);
  await cacheSetJson("dlopt:" + id, { url: url }, OPTID_TTL);
  return id;
}

async function resolveImageOptionUrl(optionId) {
  var s = String(optionId || "");
  if (s.indexOf("img:") === 0) return s.slice(4);
  if (s.indexOf("bci") === 0) {
    var hit = await cacheGetJson("dlopt:" + s);
    if (hit && hit.url) return hit.url;
  }
  return "";
}

function cleanComicQuery(text) {
  return String(text || "")
    .replace(/\[[^\]]*\b(cbz|cbr|zip|pdf)\b[^\]]*\]/gi, " ")
    .replace(/\b(cbz|cbr)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function acquisitionFind(context, query) {
  query = query || {};
  var limit = query.limit && query.limit > 0 ? Math.min(Math.floor(query.limit), 200) : 0;
  var text = cleanComicQuery(query.text || "");
  var chapterNid = "";

  if (query.nativeId && String(query.nativeId).indexOf("/") !== -1) chapterNid = String(query.nativeId);

  if (query.itemId) {
    var info = null;
    try { info = await caye.request("getItem", { path: { itemId: String(query.itemId) } }); } catch (e) { info = null; }
    if (info) {
      var nid = info.nativeId || (info.ref && info.ref.nativeId) || (info.media && info.media.nativeId) || "";
      if (nid && String(nid).indexOf("/") !== -1) chapterNid = String(nid);
      var title = info.title || info.name || "";
      if (!text && title) text = cleanComicQuery(title);
    }
  }

  var comic = null;
  var chapter = null;

  if (chapterNid) {
    var parsed = parseChapterNativeId(chapterNid);
    if (parsed) {
      comic = await fetchComic(context, parsed.stem);
      chapter = findChapter(comic, parsed.chapterId);
    }
  } else if (text) {
    var found = await searchComics(context, text, 1);
    if (found.rows.length) {
      comic = await fetchComic(context, found.rows[0].stem);
      chapter = comic.chapters[0] || null;
    }
  }

  if (!comic || !chapter) return { items: [], state: "complete" };

  var chapterNidFull = buildChapterNativeId(comic.stem, chapter);
  var pages = await chapterPagesCached(context, chapterNidFull);
  var chapterName = chapter.title || ("Chapter " + chapter.id);
  var folderBase = safePathPart(comic.title || comic.stem);
  var folderChap = safePathPart(chapterName);
  var opts = [];
  var cap = limit || pages.length;

  for (var i = 0; i < pages.length && opts.length < cap; i++) {
    var page = pages[i];
    var oid = await makeImageOptionId(page.url);
    var extM = page.url.match(/\.(jpe?g|png|webp|avif)(?:\?|$)/i);
    var ext = extM ? extM[1].toLowerCase().replace("jpeg", "jpg") : "jpg";
    var num = String(i + 1);
    while (num.length < 3) num = "0" + num;
    var fileName = "Page_" + num + "." + ext;
    opts.push(buildDirectOption({
      id: oid,
      name: sanitizeFileName((comic.title || comic.stem) + " - " + chapterName + " - Page " + num),
      url: page.url,
      fileName: fileName,
      folder: folderBase + "/" + folderChap,
      group: comic.stem,
      pageUrl: baseUrl(context) + "/reader/" + comic.comicId + "/" + chapter.id + (chapter.xhash || ""),
      itemIds: query.itemId ? [String(query.itemId)] : [],
      best: i === 0,
      confirmed: Boolean(query.itemId),
      size: 0
    }));
  }

  return { items: opts, state: opts.length ? "complete" : "partial" };
}

async function acquisitionResolve(context, input) {
  input = input || {};
  var optionId = input.optionId || "";

  if (!optionId) {
    return buildDirectOption({
      id: "bci-probe",
      name: "Batcave page",
      url: baseUrl(context) + "/",
      fileName: "page.jpg",
      folder: "",
      group: "batcave",
      pageUrl: "",
      itemIds: [],
      best: true,
      confirmed: false,
      size: 0
    });
  }

  var url = await resolveImageOptionUrl(optionId);
  if (!url) {
    return buildDirectOption({
      id: String(optionId).slice(0, 200),
      name: "Batcave page",
      url: baseUrl(context) + "/",
      fileName: "page.jpg",
      folder: "",
      group: "batcave",
      pageUrl: "",
      itemIds: [],
      best: true,
      confirmed: true,
      size: 0
    });
  }

  return buildDirectOption({
    id: String(optionId).length <= 200 ? String(optionId) : "bci" + shortHash(optionId),
    name: "Batcave page image",
    url: url,
    fileName: "page.jpg",
    folder: "",
    group: "batcave",
    pageUrl: "",
    itemIds: [],
    best: true,
    confirmed: true,
    size: 0
  });
}

// ---------- Tools ----------

async function actionRun(context, input) {
  input = input || {};
  var actionId = input.actionId || "";

  if (actionId === LOGIN_ACTION) {
    throw makeChallengeError(baseUrl(context) + "/");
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

caye.register(CATALOG_PROVIDER, {
  catalog: {
    spec: catalogSpec,
    find: catalogFind,
    read: catalogRead,
    browse: catalogBrowse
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
    run: actionRun
  }
});
