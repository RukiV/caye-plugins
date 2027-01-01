const CATALOG_PROVIDER = "v.readcomicsonlineplugin:catalog";
const SOURCE_PROVIDER = "v.readcomicsonlineplugin:source";
const TOOLS_PROVIDER = "v.readcomicsonlineplugin:tools";
const LOGIN_ACTION = "v.readcomicsonlineplugin:login";
const CHECK_ACTION = "v.readcomicsonlineplugin:check";
const DEFAULT_BASE = "https://readcomicsonline.ru";
const SERIES_KIND = "caye.manga:manga";
const CHAPTER_KIND = "caye.manga:chapter";
const HEADERS = {
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
const PAGES_TTL = 21600;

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
  uuml: "ü", auml: "ä", aring: "å", oacute: "ó", iacute: "í", ntilde: "ñ",
  "#039": "'"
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

function clip(value, max) {
  var s = String(value == null ? "" : value);
  return s.length > max ? s.slice(0, max) : s;
}

function secureUrl(url) {
  var u = String(url || "").trim();
  if (!u) return "";
  if (u.indexOf("http://") === 0 && u.indexOf("127.0.0.1") === -1 && u.indexOf("localhost") === -1) {
    u = "https://" + u.slice(7);
  }
  return u;
}

function artworkFor(url) {
  var u = secureUrl(url);
  if (!u) return null;
  var mediaType = /\.png(?:\?|$)/i.test(u) ? "image/png"
    : /\.webp(?:\?|$)/i.test(u) ? "image/webp"
    : /\.gif(?:\?|$)/i.test(u) ? "image/gif"
    : "image/jpeg";
  return { role: "cover", mediaType: mediaType, url: u };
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
  var u = String(url || "").trim();
  if (!u) return "";
  if (u.indexOf("data:") === 0) return "";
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
  var lower = String(body || "").toLowerCase();
  if (lower.indexOf("<title>just a moment...</title>") !== -1) return true;
  if (lower.indexOf("challenges.cloudflare.com") !== -1) return true;
  if (lower.indexOf("cf-browser-verification") !== -1) return true;
  if (lower.indexOf("attention required! | cloudflare") !== -1) return true;
  var status = (res && res.status) || 0;
  if ((status === 403 || status === 503) && (lower.indexOf("just a moment") !== -1 || lower.indexOf("enable javascript and cookies to continue") !== -1)) return true;
  return false;
}

function makeChallengeError(url) {
  return {
    code: "challenge",
    url: url,
    message: "Read Comics Online is behind a Cloudflare check. Run the Login action, pass the check in the opened window, then close it to save your session."
  };
}

async function fetchPage(context, url) {
  var res;
  try {
    res = await caye.http({ url: url, headers: HEADERS, timeoutMs: 15000 });
  } catch (e) {
    var err = (e && typeof e === "object") ? e : {};
    if (err.code === "challenge") throw err;
    throw { code: "unavailable", message: "Could not reach Read Comics Online: " + String(err.message || e) };
  }
  var status = (res && res.status) || 0;
  var body = String((res && res.body) || "");
  var finalUrl = String((res && res.url) || url);
  if (isChallenge(res, body)) throw makeChallengeError(finalUrl || url);
  if (status === 404) return { status: 404, body: body, finalUrl: finalUrl, url: url, notFound: true };
  if (status >= 500 || status === 403 || status === 503 || status === 0) {
    throw { code: "unavailable", message: "Read Comics Online returned HTTP " + String(status || "error") + "." };
  }
  return { status: status, body: body, finalUrl: finalUrl, url: url };
}

// ---------- URL / id helpers ----------

function pathOf(href) {
  var s = String(href || "");
  var m = s.match(/^https?:\/\/[^/]+(\/[^?#]*)?/i);
  if (m) return m[1] || "/";
  if (s.charAt(0) === "/") return s.split("?")[0].split("#")[0];
  return "";
}

function comicSlugFromPath(pathname) {
  var seg = String(pathname || "").split("/").filter(Boolean);
  if (seg.length >= 2 && seg[0] === "comic") return seg[1];
  return "";
}

function chapterNativeId(slug, chapterPath) {
  return "comic/" + slug + "/" + chapterPath;
}

// Chapter refs are the chapter's site-relative path, e.g. "comic/<slug>/<n>".
// Accept the legacy "<slug>/<n>" form as well.
function parseChapterNativeId(nativeId) {
  var s = String(nativeId || "").trim().replace(/^\/+/, "").split("#")[0].split("?")[0];
  if (!s) return null;
  if (/^(comic|reader)\//i.test(s)) return { readerPath: s };
  if (s.indexOf("/") !== -1) return { readerPath: "comic/" + s };
  return null;
}

function resolvePageUrl(base, pageUrl, u) {
  u = String(u || "").trim();
  if (!u) return "";
  if (/^https?:\/\//i.test(u)) return u;
  if (u.indexOf("//") === 0) return "https:" + u;
  var root = String(base || "").replace(/\/+$/, "");
  if (u.charAt(0) === "/") return root + u;
  var dir = String(pageUrl || "").split("#")[0].split("?")[0].replace(/\/[^/]*$/, "/");
  return dir + u.replace(/^\.\//, "");
}

function pageIdFor(url, index) {
  return url && url.length <= 200 ? url : String(index + 1);
}

function pickPage(pages, pageId) {
  if (!pages || !pages.length) return null;
  if (pageId === undefined || pageId === null || pageId === "") return pages[0];
  var key = String(pageId);
  for (var i = 0; i < pages.length; i++) {
    if (pages[i].id === key || pages[i].url === key) return pages[i];
  }
  if (/^\d+$/.test(key)) {
    var n = parseInt(key, 10);
    if (n >= 1 && n <= pages.length) return pages[n - 1];
    if (n >= 0 && n < pages.length) return pages[n];
  }
  return pages[0];
}

function guessCover(base, slug) {
  return base + "/uploads/manga/" + slug + "/cover/cover_250x350.jpg";
}

// ---------- HTML helpers ----------

function imgRealUrl(tag) {
  var attrs = ["data-background-image", "data-cfsrc", "data-lazy-src", "data-src", "src"];
  for (var i = 0; i < attrs.length; i++) {
    var re = new RegExp(attrs[i] + "\\s*=\\s*['\"]([^'\"]+)['\"]", "i");
    var m = String(tag || "").match(re);
    if (m) {
      var u = m[1].trim();
      if (u && u.indexOf("data:image") !== 0) return u;
    }
  }
  return "";
}

function humanizeSlug(slug) {
  return String(slug || "").replace(/[-_]+/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); }).trim();
}

// Search / browse cards. Only exact /comic/<slug> links are series; deeper links are chapters.
function parseComicLinks(html, base) {
  var body = String(html || "");
  var map = {};
  var order = [];
  var re = /<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(body)) !== null) {
    var href = m[1];
    var inner = m[2] || "";
    var pathname = pathOf(href);
    var slug = comicSlugFromPath(pathname);
    if (!slug) continue;
    var seg = pathname.split("/").filter(Boolean);
    if (seg.length !== 2) continue;

    var title = "";
    var pM = inner.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (pM) title = cleanText(pM[1]);
    if (!title) {
      var altM = inner.match(/<img[^>]+alt=["']([^"']+)["']/i);
      if (altM) title = cleanText(altM[1]);
    }
    if (!title) title = cleanText(inner);

    var cover = "";
    var innerImg = inner.match(/<img\b[^>]*>/i);
    if (innerImg) cover = imgRealUrl(innerImg[0]);
    if (!cover) {
      var start = Math.max(0, m.index - 1200);
      var end = Math.min(body.length, m.index + m[0].length + 1200);
      var win = body.slice(start, end);
      var wImg = win.match(/<img\b[^>]*>/i);
      if (wImg) cover = imgRealUrl(wImg[0]);
    }

    if (!map[slug]) {
      map[slug] = {
        slug: slug,
        title: title,
        coverUrl: cover ? absoluteUrl(base, cover) : guessCover(base, slug),
        url: base + "/comic/" + slug
      };
      order.push(slug);
    } else {
      var rec = map[slug];
      if (title && (!rec.title || title.length > rec.title.length)) rec.title = title;
      if (!rec.coverUrl && cover) rec.coverUrl = absoluteUrl(base, cover);
    }
  }
  return order.map(function (slug) {
    var rec = map[slug];
    if (!rec.title) rec.title = humanizeSlug(slug);
    return rec;
  });
}

function hasNextPage(html) {
  return /rel=["']next["']/i.test(String(html || ""));
}

function extractAfterLabel(html, label) {
  var idx = String(html || "").toLowerCase().indexOf(label.toLowerCase());
  if (idx === -1) return "";
  return String(html).slice(idx, idx + 600);
}

function parseChapterNumber(name, chapterPath) {
  var hashM = String(name || "").match(/#\s*(\d+(?:\.\d+)?)/);
  if (hashM) return parseFloat(hashM[1]);
  var pathM = String(chapterPath || "").match(/(\d+(?:\.\d+)?)/);
  if (pathM) return parseFloat(pathM[1]);
  var all = String(name || "").match(/(\d+(?:\.\d+)?)/g);
  if (all && all.length) return parseFloat(all[all.length - 1]);
  return 0;
}

function parseChapters(html, slug) {
  var body = String(html || "");
  var out = [];
  var seen = {};
  var ctaRe = /^(read first|start reading|read now|first|last|next|prev|previous)$/i;
  var re = /<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(body)) !== null) {
    var href = m[1];
    var pathname = pathOf(href);
    if (!pathname) continue;
    var seg = pathname.split("/").filter(Boolean);
    // Chapter rows point at /comic/<slug>/<chapter> (exactly 3 segments).
    if (seg[0] !== "comic" || seg[1] !== slug || seg.length !== 3) continue;
    var fullPath = seg.join("/");
    if (seen[fullPath]) continue;

    var inner = m[2] || "";
    var rawText = cleanText(inner);
    // Sidebar CTA buttons ("Read First", "Start Reading") point at the same
    // chapter URL as the real row but must not claim it before the list row.
    if (ctaRe.test(rawText)) continue;

    var name = "";
    var titleM = inner.match(/font-medium[^>]*>([\s\S]*?)<\/span>/i);
    if (titleM) name = cleanText(titleM[1]);
    if (!name) {
      var brandM = inner.match(/class="[^"]*text-brand-400[^"]*"[^>]*>([\s\S]*?)<\//i);
      if (brandM) name = cleanText(brandM[1]);
    }
    if (!name) name = rawText;

    var date = "";
    var dateM = inner.match(/class="[^"]*text-slate-500[^"]*"[^>]*>([\s\S]*?)<\//i);
    if (dateM) date = cleanText(dateM[1]);
    if (!date) {
      var after = body.slice(m.index, m.index + m[0].length + 500);
      var dM = after.match(/(\d{1,2}\s+[A-Za-z]{3,}\.?\s+\d{4})/);
      if (dM) date = dM[1];
    }
    if (date) name = name.replace(new RegExp(date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "").trim();
    if (!name) name = humanizeSlug(seg[2]);

    seen[fullPath] = true;
    out.push({
      chapterPath: seg[2],
      path: fullPath,
      nativeId: fullPath,
      name: clip(name, 500),
      number: parseChapterNumber(name, seg[2]),
      date: date
    });
  }
  return out;
}

function parseComicPage(html, base, slug) {
  var body = String(html || "");
  var out = {
    slug: slug,
    title: "",
    coverUrl: guessCover(base, slug),
    description: "",
    genres: [],
    author: "",
    status: "",
    chapters: []
  };

  var titleM = body.match(/<h1[^>]*class="[^"]*text-2xl[^"]*"[^>]*>([\s\S]*?)<\/h1>/i)
    || body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (titleM) out.title = cleanText(titleM[1]);
  if (!out.title) {
    var headerRe = /class="[^"]*listmanga-header[^"]*"[^>]*>([\s\S]*?)</gi;
    var hm;
    while ((hm = headerRe.exec(body)) !== null) {
      var t = cleanText(hm[1]);
      if (t && !/chapter/i.test(t)) { out.title = t; break; }
    }
  }
  if (!out.title) {
    var ogT = body.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    if (ogT) out.title = decodeEntities(ogT[1]).replace(/\s*[-|]\s*Read Comics Online.*$/i, "").trim();
  }

  var coverTag = body.match(/<img[^>]+class="[^"]*w-full[^"]*rounded-xl[^"]*"[^>]*>/i)
    || body.match(/<img[^>]+class="[^"]*rounded-xl[^"]*"[^>]*>/i);
  if (coverTag) {
    var cu = imgRealUrl(coverTag[0]);
    if (cu) out.coverUrl = absoluteUrl(base, cu);
  }
  if (out.coverUrl === guessCover(base, slug)) {
    var coverM = body.match(/<img[^>]+(?:src|data-src)=["']([^"']*\/cover\/[^"']+)["']/i);
    if (coverM) out.coverUrl = absoluteUrl(base, coverM[1]);
  }

  var synIdx = body.toLowerCase().indexOf("synopsis");
  if (synIdx !== -1) {
    var pM = body.slice(synIdx, synIdx + 2500).match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (pM) out.description = cleanText(pM[1]);
  }
  if (!out.description) {
    var mtM = body.match(/<p[^>]*class="[^"]*mt-5[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    if (mtM) out.description = cleanText(mtM[1]);
  }
  if (!out.description) {
    var metaM = body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    if (metaM) out.description = decodeEntities(metaM[1]).trim();
  }

  var genreWindow = extractAfterLabel(body, "Genres:") || extractAfterLabel(body, "Genre:");
  if (genreWindow) {
    var stop = genreWindow.search(/author\s*:|<\/dl>/i);
    if (stop !== -1) genreWindow = genreWindow.slice(0, stop);
    var gRe = /<a[^>]*>([\s\S]*?)<\/a>/gi;
    var gm;
    while ((gm = gRe.exec(genreWindow)) !== null) {
      var g = cleanText(gm[1]);
      if (g && out.genres.indexOf(g) === -1) out.genres.push(g);
    }
  }
  if (!out.genres.length) {
    var gLinkRe = /href=["'][^"']*\/genres?\/([a-z0-9-]+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    var gl;
    while ((gl = gLinkRe.exec(body)) !== null) {
      var gn = cleanText(gl[2]) || gl[1];
      if (gn && out.genres.indexOf(gn) === -1) out.genres.push(gn);
    }
  }

  var authorWindow = extractAfterLabel(body, "Author:");
  if (authorWindow) {
    var aM = authorWindow.match(/<a[^>]*>([\s\S]*?)<\/a>/i) || authorWindow.match(/Author:\s*([^<\n]{2,80})/i);
    if (aM) out.author = cleanText(aM[1]);
  }

  var statusM = body.match(/<span[^>]*class="[^"]*rounded-full[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
  if (statusM) {
    var st = cleanText(statusM[1]).toLowerCase();
    if (/complete|finished/.test(st)) out.status = "completed";
    else if (/ongoing|releasing/.test(st)) out.status = "ongoing";
    else if (/drop|cancel/.test(st)) out.status = "dropped";
  }

  out.chapters = parseChapters(body, slug);
  return out;
}

function pageNumberFromUrl(url) {
  var file = String(url || "").split("?")[0].split("/").pop() || "";
  var lead = file.match(/^(\d{1,4})(?:[-_. ]|$)/);
  if (lead) return parseInt(lead[1], 10);
  var tail = file.match(/(\d+)\.(?:jpe?g|png|webp)$/i);
  return tail ? parseInt(tail[1], 10) : 0;
}

function parseReaderPages(html, base, pageUrl) {
  var body = String(html || "");
  var found = {};
  var order = [];

  function add(rawUrl) {
    var abs = resolvePageUrl(base, pageUrl, rawUrl);
    if (!abs || abs.indexOf("data:") === 0) return;
    if (/\/images\/|logo|banner|avatar|icon|favicon|cover_/i.test(abs)) return;
    if (!found[abs]) { found[abs] = true; order.push(abs); }
  }

  // Direct CDN/upload paths anywhere in the page.
  var re = /((?:https?:)?\/\/[a-z0-9.\-]+)?(\/uploads\/[^\s"'<>]+?\.(?:jpe?g|png|webp))/gi;
  var m;
  while ((m = re.exec(body)) !== null) {
    var host = m[1] || "";
    var path = m[2];
    var url;
    if (host.indexOf("//") === 0) url = "https:" + host + path;
    else if (host.indexOf("http") === 0) url = host + path;
    else url = path;
    add(url);
  }

  // Container-scoped <img> tags (current theme renders all pages inside #reader-all).
  var anchor = body.indexOf('id="reader-all"');
  if (anchor === -1) anchor = body.indexOf('id="readerall"');
  if (anchor === -1) anchor = body.indexOf('id="reader-page"');
  var region = anchor === -1 ? body : body.slice(anchor, anchor + 600000);
  var imgRe = /<img\b[^>]*>/gi;
  var im;
  while ((im = imgRe.exec(region)) !== null) {
    add(imgRealUrl(im[0]));
  }

  order.sort(function (a, b) {
    var na = pageNumberFromUrl(a);
    var nb = pageNumberFromUrl(b);
    if (na && nb && na !== nb) return na - nb;
    return 0;
  });

  return order.map(function (url, i) {
    return { id: pageIdFor(url, i), name: "Page " + (i + 1), url: url };
  });
}

// ---------- Network ----------

async function searchComics(context, query, pageNum) {
  var base = baseUrl(context);
  var page = Math.max(1, pageNum || 1);
  var url = base + "/advanced-search?name=" + encodeURIComponent(String(query || "").trim()) + "&page=" + page;
  var res = await fetchPage(context, url);
  return { rows: parseComicLinks(res.body, base), hasNext: hasNextPage(res.body), page: page };
}

async function fetchComicList(context, sort, pageNum) {
  var base = baseUrl(context);
  var page = Math.max(1, pageNum || 1);
  var url = base + "/comic-list?sort=" + encodeURIComponent(sort) + "&page=" + page;
  var res = await fetchPage(context, url);
  return { rows: parseComicLinks(res.body, base), hasNext: hasNextPage(res.body), page: page };
}

async function fetchComic(context, slug) {
  var base = baseUrl(context);
  var res = await fetchPage(context, base + "/comic/" + slug);
  return parseComicPage(res.body, base, slug);
}

async function fetchChapterPages(context, nativeId) {
  var parsed = parseChapterNativeId(nativeId);
  if (!parsed) throw { code: "not-found", message: "Invalid chapter reference." };
  var base = baseUrl(context);
  var url = base + "/" + parsed.readerPath;
  var res = await fetchPage(context, url);
  var pageUrl = res.finalUrl || url;
  var pages = parseReaderPages(res.body, base, pageUrl);
  if (!pages.length) throw { code: "unavailable", message: "No readable pages found for this chapter." };
  return pages;
}

async function chapterPagesCached(context, nativeId) {
  var key = "rco:pages:" + shortHash(nativeId);
  var cached = await cacheGetJson(key);
  if (cached && Array.isArray(cached.pages) && cached.pages.length) return cached.pages;
  var pages = await fetchChapterPages(context, nativeId);
  await cacheSetJson(key, { pages: pages }, PAGES_TTL);
  return pages;
}

// ---------- Catalog item ----------

function buildSeriesItem(comic) {
  var artwork = [];
  var cover = artworkFor(comic.coverUrl);
  if (cover) artwork.push(cover);
  var item = {
    ref: { providerId: CATALOG_PROVIDER, type: "manga", nativeId: clip(comic.slug, 200) },
    kindId: SERIES_KIND,
    name: clip(comic.title || humanizeSlug(comic.slug), 500),
    summary: clip(comic.description || "", 60000),
    fields: {},
    state: "complete",
    childCount: Array.isArray(comic.chapters) ? comic.chapters.length : 0,
    equivalents: [sourceRefFor("manga", clip(comic.slug, 200))]
  };
  if (artwork.length) item.artwork = artwork;
  return item;
}

function buildChapterItem(ch) {
  return {
    ref: { providerId: CATALOG_PROVIDER, type: "chapter", nativeId: ch.nativeId },
    kindId: CHAPTER_KIND,
    name: ch.name,
    fields: {},
    state: "complete",
    equivalents: [sourceRefFor("chapter", ch.nativeId)]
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
    var items = result.rows.slice(0, limit).map(function (r) {
      return buildSeriesItem({ slug: r.slug, title: r.title, coverUrl: r.coverUrl, description: "", chapters: [] });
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
    var sort = feed === "popular" ? "views" : "latest";
    var result = await fetchComicList(context, sort, page);
    var items = result.rows.slice(0, limit).map(function (r) {
      return buildSeriesItem({ slug: r.slug, title: r.title, coverUrl: r.coverUrl, description: "", chapters: [] });
    });
    return { items: items, nextCursor: result.hasNext ? String(page + 1) : "", state: "complete" };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { items: [], nextCursor: "", state: "partial" };
  }
}

async function catalogRead(context, query) {
  query = query || {};
  var nativeId = clip(String(query.nativeId || "").trim(), 200);
  if (!nativeId) {
    return {
      ref: { providerId: CATALOG_PROVIDER, type: "manga", nativeId: "unknown" },
      kindId: SERIES_KIND,
      name: "Unknown",
      fields: {},
      state: "complete",
      childCount: 0
    };
  }
  try {
    var comic = await fetchComic(context, nativeId);
    var item = buildSeriesItem(comic);
    item.ref = { providerId: CATALOG_PROVIDER, type: query.type || "manga", nativeId: nativeId };
    return item;
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return {
      ref: { providerId: CATALOG_PROVIDER, type: query.type || "manga", nativeId: nativeId },
      kindId: SERIES_KIND,
      name: "Unknown",
      fields: {},
      state: "complete",
      childCount: 0
    };
  }
}

// ---------- Source provider ----------

async function sourceSearch(context, query) {
  query = query || {};
  var q = query.q ? String(query.q).trim() : (query.text ? String(query.text).trim() : "");
  if (!q) return { items: [], nextCursor: "", state: "complete" };
  var limit = query.limit ? Math.min(Math.max(query.limit, 1), 200) : 24;
  try {
    var result = await searchComics(context, q, 1);
    var items = result.rows.slice(0, limit).map(function (r) {
      return { ref: sourceRefFor("manga", r.slug), name: r.title };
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
    return { ref: sourceRefFor("manga", comic.slug), name: comic.title || humanizeSlug(comic.slug) };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { ref: sourceRefFor("manga", "unknown"), name: "Unknown" };
  }
}

async function sourceList(context, ref) {
  ref = ref || {};
  var rawId = String(ref.nativeId || "").trim();
  var emptyChoices = {};
  if (!rawId) return { installments: [], choices: emptyChoices };
  var norm = parseChapterNativeId(rawId);
  var slug = norm ? norm.readerPath.split("/")[1] : rawId;
  try {
    var comic = await fetchComic(context, slug);
    var installments = comic.chapters.map(function (ch) {
      var inst = {
        name: clip(ch.name || ("Chapter " + ch.chapterPath), 500),
        ref: sourceRefFor("chapter", clip(ch.nativeId, 200))
      };
      if (ch.number > 0 && isFinite(ch.number)) inst.number = ch.number;
      return inst;
    });
    return { installments: installments, choices: emptyChoices };
  } catch (e) {
    if (e && e.code === "challenge") throw e;
    return { installments: [], choices: emptyChoices };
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
        origin: "pages",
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
    if (!probe || !probe.handle) throw { code: "unavailable", message: "Could not open page handle." };
    return {
      id: sourceId,
      capabilities: ["pages"],
      origin: "pages",
      expiresAt: normalizeExpiry(probe.handle),
      handle: probe.handle,
      tracks: [],
      ranges: []
    };
  }

  var pages = await chapterPagesCached(context, nativeId);
  var page = pickPage(pages, pageId);
  if (!page) throw { code: "not-found", message: "Requested page was not found." };

  var norm = parseChapterNativeId(nativeId);
  var referer = norm ? baseUrl(context) + "/" + norm.readerPath : baseUrl(context) + "/";
  var res = await caye.http({
    url: page.url,
    mode: "handle",
    timeoutMs: 30000,
    headers: { Referer: referer }
  });
  if (!res || !res.handle) throw { code: "unavailable", message: "Could not open image handle." };
  return {
    id: sourceId,
    capabilities: ["pages"],
    origin: "pages",
    expiresAt: normalizeExpiry(res.handle),
    handle: res.handle,
    tracks: [],
    ranges: []
  };
}

// ---------- Tools ----------

async function actionRun(context, input) {
  input = input || {};
  var actionId = input.actionId || "";
  if (actionId === LOGIN_ACTION) throw makeChallengeError(baseUrl(context) + "/");
  if (actionId === CHECK_ACTION) {
    try {
      var page = await fetchPage(context, baseUrl(context) + "/");
      var ok = page && page.status >= 200 && page.status < 400;
      return { kind: "text", text: ok ? "Read Comics Online reachable." : "Check failed (HTTP " + String(page.status) + ")." };
    } catch (e) {
      if (e && e.code === "challenge") throw e;
      return { kind: "text", text: "Connection failed: " + String(e.message || e) };
    }
  }
  return { kind: "text", text: "Unknown action." };
}

caye.register(CATALOG_PROVIDER, {
  catalog: { spec: catalogSpec, find: catalogFind, read: catalogRead, browse: catalogBrowse }
});

caye.register(SOURCE_PROVIDER, {
  source: { search: sourceSearch, read: sourceRead, list: sourceList, find: sourceFind, resolve: sourceResolve }
});

caye.register(TOOLS_PROVIDER, {
  action: { run: actionRun }
});
