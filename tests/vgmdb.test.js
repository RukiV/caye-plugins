#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const BACKEND_PATH = path.join(ROOT, "vgmdb", "backend.js");
const FIXTURE_DIR = path.join(__dirname, "fixtures");

const cache = new Map();
const handlers = {};
const httpLog = [];
let mockState = { mode: "fixtures" };

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8");
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  var want = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === want) return String(headers[k]);
  }
  return "";
}

function normalizeUrl(url) {
  return String(url || "");
}

function fixtureResponse(url, opts) {
  const u = normalizeUrl(url);
  httpLog.push({ url: u, headers: opts && opts.headers || {}, timeoutMs: opts && opts.timeoutMs });
  if (mockState.mode === "network-fail") {
    throw { code: "unavailable", message: "simulated network failure" };
  }
  if (mockState.mode === "challenge") {
    return { status: 403, headers: { "cf-mitigated": "challenge" }, body: readFixture("vgmdb-challenge.html"), url: u };
  }
  if (mockState.mode === "rate-limit") {
    return { status: 429, headers: { "retry-after": "17" }, body: "Too Many Requests", url: u };
  }
  if (mockState.mode === "server-error") {
    return { status: 503, headers: {}, body: "oops", url: u };
  }
  if (mockState.mode === "notfound") {
    return { status: 404, headers: {}, body: "Not Found", url: u };
  }
  if (mockState.mode === "avatar-fail" && /\/artist\/\d+/.test(u)) {
    return { status: 503, headers: {}, body: "Service Unavailable", url: u };
  }

  if (mockState.mode === "many-covers" && u.includes("/search?q=")) {
    const rows = [];
    for (let i = 0; i < 25; i++) {
      const aid = 6000 + i;
      rows.push(`<tr><td class='alt2'><span class="catalog album-game">MC-${aid}</span></td><td class='alt2'></td><td class='alt2'><a class="albumtitle album-game" href="https://vgmdb.net/album/${aid}" title='Many Album ${aid}'><span class="albumtitle" lang="en">Many Album ${aid}</span></a></td><td class='alt2'>Mar 29, 2017</td><td class='alt2'>CD</td></tr>`);
    }
    return { status: 200, headers: {}, body: `<html><body><div id="albumresults"><table>${rows.join("")}</table></div></body></html>`, url: u };
  }
  if (u.includes("/search?q=")) {
    const q = decodeURIComponent((u.match(/[?&]q=([^&]*)/) || ["", ""])[1] || "").toLowerCase();
    if (q === "exactredirect") {
      return { status: 200, headers: {}, body: readFixture("vgmdb-album.html"), url: "https://vgmdb.net/album/79" };
    }
    if (q === "nothinghere") {
      return { status: 200, headers: {}, body: "<html><body><div id='albumresults'><h3>Album Results</h3><table></table></div></body></html>", url: u };
    }
    return { status: 200, headers: {}, body: readFixture("vgmdb-search.html"), url: u };
  }
  if (u.includes("/db/recent.php")) {
    return { status: 200, headers: {}, body: readFixture("vgmdb-recent.html"), url: u };
  }
  if (u.includes("/db/albums.php")) {
    return { status: 200, headers: {}, body: readFixture("vgmdb-albums-alpha.html"), url: u };
  }
  if (u.includes("/album/79")) {
    return { status: 200, headers: {}, body: readFixture("vgmdb-album.html"), url: u };
  }
  if (u.includes("/album/999999")) {
    return { status: 404, headers: {}, body: "Not Found", url: u };
  }
  if (u.includes("/album/66")) {
    return { status: 200, headers: {}, body: readFixture("vgmdb-nsfw-album.html"), url: u };
  }
  const genericAlbum = u.match(/\/album\/(\d+)(?:[?#]|$)/);
  if (genericAlbum) {
    if (mockState.mode === "cover-fail") {
      return { status: 503, headers: {}, body: "Service Unavailable", url: u };
    }
    const aid = genericAlbum[1];
    if (mockState.mode === "many-covers" && mockState.onAlbumFetch) mockState.onAlbumFetch(Number(aid));
    const body = readFixture("vgmdb-album.html").replace(
      /https:\/\/medium-media\.vgm\.io\/albums\/97\/79\/79-1266845684\.jpg/g,
      "https://medium-media.vgm.io/albums/12/" + aid + "/" + aid + "-test.jpg"
    );
    return { status: 200, headers: {}, body, url: u };
  }
  if (u.includes("/artist/77")) {
    return { status: 200, headers: {}, body: readFixture("vgmdb-artist.html"), url: u };
  }
  if (u.includes("/artist/404")) {
    return { status: 404, headers: {}, body: "Not Found", url: u };
  }
  const genericArtist = u.match(/\/artist\/(\d+)(?:[?#]|$)/);
  if (genericArtist) {
    if (mockState.mode === "avatar-fail") {
      return { status: 503, headers: {}, body: "Service Unavailable", url: u };
    }
    const rid = genericArtist[1];
    if (rid === "200") {
      return { status: 200, headers: {}, body: "<html><body><div id=\"innermain\"><h1><span class=\"artistname\">Sample Performer</span></h1></div><div id=\"leftfloat\"><img src=\"/db/icons/male.png\"/></div></div></body></html>", url: u };
    }
    const ahtml = `<html><body><div id="innermain"><h1><span class="artistname">Artist ${rid}</span></h1><div id="leftfloat"><div style="float: right; width: 100px"><a id='thumb_${rid}' href='https://media.vgm.io/artists/04/${rid}/${rid}-test.jpg' class='highslide' rel='highslide'><img src='https://thumb-media.vgm.io/artists/04/${rid}/${rid}-test.jpg' alt='' border='0' /></a></div></div></div></body></html>`;
    return { status: 200, headers: {}, body: ahtml, url: u };
  }
  if (u === "https://vgmdb.net/" || u === "https://vgmdb.net") {
    return { status: 200, headers: {}, body: "<html><body><div id='innermain'><h1>VGMdb</h1></div></body></html>", url: u };
  }
  if (u.includes("/login")) {
    return { status: 200, headers: {}, body: "<html><body>Login</body></html>", url: u };
  }
  return { status: 404, headers: {}, body: "Not Found", url: u };
}

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  URL,
  TextEncoder,
  TextDecoder,
  caye: {
    register: (id, h) => { handlers[id] = h; },
    http: async (opts) => {
      assert(opts && typeof opts.url === "string", "caye.http requires url string");
      return fixtureResponse(opts.url, opts);
    },
    cache: {
      get: async (input) => {
        assert(input && typeof input.key === "string", "cache.get wants {key}");
        if (!cache.has(input.key)) {
          const err = new Error("not found");
          err.code = "not_found";
          throw err;
        }
        return cache.get(input.key);
      },
      set: async (input) => {
        assert(input && typeof input.key === "string" && input.value && typeof input.value === "object", "cache.set wants {key,value}");
        cache.set(input.key, input.value);
      }
    },
    sleep: async () => {}
  }
};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(BACKEND_PATH, "utf8"), sandbox, { filename: "backend.js" });

const catalog = handlers["v.vgmdbplugin:catalog"];
const tools = handlers["v.vgmdbplugin:tools"];
assert(catalog && catalog.catalog, "catalog provider registered");
assert(tools && tools.action, "tools provider registered");

function plain(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function reset(mode) {
  cache.clear();
  httpLog.length = 0;
  mockState = { mode: mode || "fixtures" };
}

async function test(name, fn) {
  reset("fixtures");
  await fn();
  console.log("PASS " + name);
}

async function main() {
  await test("catalog.spec shape", async () => {
    const spec = await catalog.catalog.spec({});
    assert.deepStrictEqual(plain(spec.methods), plain(["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"]));
    assert.deepStrictEqual(plain(spec.kinds), plain(["caye.music:artist", "caye.music:album", "caye.music:track"]));
    assert.deepStrictEqual(plain(spec.connectionScopes), plain(["server"]));
    assert.deepStrictEqual(plain(spec.feeds.map((f) => f.id)), plain(["recent", "alphabetical"]));
    assert.deepStrictEqual(spec.filters[0].key, "sort");
    assert.deepStrictEqual(plain(spec.filters[0].values.map((v) => v.id)), plain(["relevance", "title", "date", "cn"]));
    assert.strictEqual(spec.filters[1].key, "year");
  });

  await test("empty probes do not throw and do not fetch", async () => {
    const f = await catalog.catalog.find({}, {});
    assert.deepStrictEqual(plain(f), plain({ items: [], nextCursor: "", state: "complete" }));
    const b = await catalog.catalog.browse({}, {});
    assert.deepStrictEqual(plain(b), plain({ items: [], nextCursor: "", state: "complete" }));
    const r = await catalog.catalog.read({}, {});
    assert.strictEqual(r.state, "missing");
    assert.strictEqual(r.ref.providerId, "v.vgmdbplugin:catalog");
    assert.strictEqual(r.ref.nativeId, "");
    assert.deepStrictEqual(plain(r.fields), plain({}));
    const a = await tools.action.run({}, {});
    assert.strictEqual(a.kind, "text");
    assert.strictEqual(httpLog.length, 0);
  });

  await test("find search returns metadata-only album rows", async () => {
    const res = await catalog.catalog.find({}, { q: "nier", limit: 50 });
    assert.strictEqual(res.state, "complete");
    assert.strictEqual(res.items.length, 3);
    const it = res.items[0];
    assert.strictEqual(it.ref.providerId, "v.vgmdbplugin:catalog");
    assert.strictEqual(it.ref.type, "album");
    assert.strictEqual(it.ref.nativeId, "500");
    assert.strictEqual(it.kindId, "caye.music:album");
    assert.strictEqual(it.name, "NieR:Automata Original Soundtrack");
    assert.strictEqual(it.ids.vgmdbid, "500");
    assert.strictEqual(it.fields["caye.music:catalognumber"].text, "SQEX-10487");
    assert.strictEqual(it.fields["caye.music:year"].number, 2017);
    assert.strictEqual(it.fields["caye.music:edition"].text, "3 CD");
    assert.strictEqual(it.fields["caye.music:released"].text, "2017-03-29T00:00:00Z");
    assert.deepStrictEqual(plain(it.fields["caye.music:tags"].list.map((x) => x.text)), ["Game"]);
    assert(it.artwork && it.artwork.length === 1);
    assert.strictEqual(it.artwork[0].role, "cover");
    assert.strictEqual(it.artwork[0].url, "https://media.vgm.io/albums/12/500/500-test.jpg");
    assert(res.items.every((x) => x.artwork && x.artwork[0].url.startsWith("https://media.vgm.io/")));
    assert(httpLog[0].url.includes("/search?q="));
    assert(httpLog.some((h) => h.url.includes("/album/500")));
    for (const h of httpLog) {
      assert(!("User-Agent" in (h.headers || {})) && !("user-agent" in (h.headers || {})));
      assert(!("Cookie" in (h.headers || {})) && !("cookie" in (h.headers || {})));
    }

    httpLog.length = 0;
    const cachedRepeat = await catalog.catalog.find({}, { q: "nier", limit: 50 });
    assert.strictEqual(cachedRepeat.items.length, 3);
    assert(cachedRepeat.items.every((x) => x.artwork && x.artwork[0].role === "cover"));
    assert.strictEqual(httpLog.length, 0);
  });

  await test("exact redirect search returns album page item", async () => {
    const res = await catalog.catalog.find({}, { q: "exactredirect" });
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].ref.nativeId, "79");
    assert.strictEqual(res.items[0].name, "FITHOS LUSEC WECOS VINOSEC");
    assert.strictEqual(res.items[0].artwork[0].url, "https://media.vgm.io/albums/97/79/79-1266845684.jpg");
  });

  await test("browse recent and alphabetical", async () => {
    const recent = await catalog.catalog.browse({}, { feed: "recent", limit: 10 });
    assert.strictEqual(recent.items.length, 2);
    assert.strictEqual(recent.items[0].ref.nativeId, "9001");
    assert.strictEqual(recent.items[0].fields["caye.music:released"].text, "2026-04-01T00:00:00Z");
    assert.strictEqual(recent.items[0].fields["caye.music:catalognumber"].text, "ABCD-0001");
    assert.strictEqual(recent.items[0].fields["caye:all-day"].boolean, true);
    assert(recent.items[0].artwork && recent.items[0].artwork[0].url === "https://media.vgm.io/albums/12/9001/9001-test.jpg");
    assert.strictEqual(recent.items[1].fields["caye.music:released"].text, "2026-04-02T00:00:00Z");

    reset("fixtures");
    const alpha = await catalog.catalog.browse({}, { feed: "alphabetical" });
    assert.strictEqual(alpha.items.length, 2);
    assert.strictEqual(alpha.items[0].name, "Ace Combat 7 Original Soundtrack");
    assert(alpha.items[0].artwork && alpha.items[0].artwork[0].url === "https://media.vgm.io/albums/12/7001/7001-test.jpg");
    assert.strictEqual(alpha.nextCursor, "A:2");
    httpLog.length = 0;
    const alpha2 = await catalog.catalog.browse({}, { feed: "alphabetical", cursor: "B:1" });
    const alphaPages = httpLog.filter((h) => h.url.includes("albums.php"));
    assert.strictEqual(alphaPages.length, 1);
    assert(alphaPages[0].url.includes("ltr=B"));
    assert(!alphaPages[0].url.includes("&page="));
  });

  await test("find sort filter and numeric offset pagination", async () => {
    const r1 = await catalog.catalog.find({}, { q: "nier", limit: 1, filters: { sort: ["title"] } });
    assert.strictEqual(r1.items.length, 1);
    assert.strictEqual(r1.items[0].ref.nativeId, "500");
    assert.strictEqual(r1.nextCursor, "1");
    assert(httpLog[0].url.includes("field=title"));
    const r2 = await catalog.catalog.find({}, { q: "nier", limit: 1, cursor: "1" });
    assert.strictEqual(r2.items[0].ref.nativeId, "501");
    assert.strictEqual(r2.nextCursor, "2");
    const y = await catalog.catalog.find({}, { q: "nier", filters: { year: ["2019"] } });
    assert.strictEqual(y.items.length, 1);
    assert.strictEqual(y.items[0].ref.nativeId, "502");
  });

  await test("read album includes rich metadata, children, relations, cover", async () => {
    const album = await catalog.catalog.read({}, { type: "album", nativeId: "79", details: ["children"] });
    assert.strictEqual(album.state, "complete");
    assert.strictEqual(album.ref.type, "album");
    assert.strictEqual(album.ref.nativeId, "79");
    assert.strictEqual(album.kindId, "caye.music:album");
    assert.strictEqual(album.name, "FITHOS LUSEC WECOS VINOSEC");
    assert.strictEqual(album.ids.vgmdbid, "79");
    assert.strictEqual(album.fields["caye.music:catalognumber"].text, "SSCX-10037");
    assert.strictEqual(album.fields["caye.music:year"].number, 2000);
    assert.strictEqual(album.fields["caye.music:released"].text, "2000-02-23T00:00:00Z");
    assert.strictEqual(album.fields["caye:all-day"].boolean, true);
    assert.strictEqual(album.fields["caye.music:edition"].text, "Commercial, Limited Edition");
    assert.strictEqual(album.fields["caye.music:label"].text, "DigiCube");
    assert.deepStrictEqual(plain(album.fields["caye.music:tags"].list.map((x) => x.text)), ["Arrangement", "PlayStation"]);
    assert.strictEqual(album.fields["caye.music:albumArtist"].text, "Nobuo Uematsu, Sample Performer");
    assert.strictEqual(album.fields["caye.music:runtime"].number, 741);
    assert.strictEqual(album.artwork.length, 1);
    assert.strictEqual(album.artwork[0].role, "cover");
    assert.strictEqual(album.artwork[0].mediaType, "image/jpeg");
    assert.strictEqual(album.artwork[0].url, "https://media.vgm.io/albums/97/79/79-1266845684.jpg");
    assert(Array.isArray(album.children));
    assert.strictEqual(album.childCount, undefined);
    assert.strictEqual(album.children.length, 3);
    assert.strictEqual(album.children[0].ref.nativeId, "79:1:1");
    assert.strictEqual(album.children[0].kindId, "caye.music:track");
    assert.strictEqual(album.children[0].fields["caye:number"].number, 1);
    assert.strictEqual(album.children[0].fields["caye.music:disc"].number, 1);
    assert.strictEqual(album.children[0].fields["caye.music:runtime"].number, 189);
    assert.strictEqual(album.children[0].name, "Liberi Fatali");
    assert(album.children[0].artwork && album.children[0].artwork[0].url === "https://media.vgm.io/albums/97/79/79-1266845684.jpg");
    assert.strictEqual(album.children[2].ref.nativeId, "79:2:1");
    assert.strictEqual(album.children[2].name, "Eyes On Me");
    assert.strictEqual(album.children[2].fields["caye.music:disc"].number, 2);
    assert.strictEqual(album.children[2].fields["caye.music:discTitle"].text, "Special Bonus");
    assert(album.relations.some((r) => r.kind === "composer" && r.target.ref.type === "artist" && r.target.ref.nativeId === "77" && r.target.name === "Nobuo Uematsu"));
    const rel = album.relations.find((r) => r.target.ref.nativeId === "77");
    assert.strictEqual(rel.target.kindId, "caye.music:artist");
    assert.strictEqual(rel.target.ids.vgmdbid, "77");
    assert.strictEqual(rel.position, 0);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(rel.target.ref, "scope"), false);
    assert(album.staff.some((st) => st.name === "Nobuo Uematsu" && st.role === "Composer"));
    const uematsuCredit = album.staff.find((st) => st.name === "Nobuo Uematsu");
    assert.strictEqual(uematsuCredit.imageUrl, "https://media.vgm.io/artists/04/77/77-test.jpg");
    const noPhotoCredit = album.staff.find((st) => /^a200-/.test(st.id));
    assert(noPhotoCredit && !noPhotoCredit.imageUrl && !Object.prototype.hasOwnProperty.call(noPhotoCredit, "imageUrl"));
    assert.strictEqual(rel.target.artworkUrl, "https://media.vgm.io/artists/04/77/77-test.jpg");
    assert.strictEqual(album._tracks, undefined);
    assert.strictEqual(album._staffArtistIds, undefined);
    assert(!album.staff.some((st) => st.name.includes("植松")));
    assert(album.summary.includes("Catalog: SSCX-10037"));
    assert(album.summary.includes("VGMdb: https://vgmdb.net/album/79"));
    assert(!album.summary.includes("Other Printings"));
  });

  await test("read album without children returns childCount", async () => {
    const album = await catalog.catalog.read({}, { type: "album", nativeId: "79" });
    assert.strictEqual(album.state, "complete");
    assert.strictEqual(album.children, undefined);
    assert.strictEqual(album.childCount, 3);
  });

  await test("read artist and track", async () => {
    const artist = await catalog.catalog.read({}, { type: "artist", nativeId: "77" });
    assert.strictEqual(artist.state, "complete");
    assert.strictEqual(artist.ref.type, "artist");
    assert.strictEqual(artist.kindId, "caye.music:artist");
    assert.strictEqual(artist.name, "Yasunori Mitsuda");
    assert.strictEqual(artist.ids.vgmdbid, "77");
    assert.strictEqual(artist.fields["caye.music:type"].text, "Person");
    assert(artist.summary.includes("Born: Jan 21, 1972"));
    assert(artist.artwork && artist.artwork.length === 1);
    assert.strictEqual(artist.artwork[0].role, "cover");
    assert.strictEqual(artist.artwork[0].url, "https://media.vgm.io/artists/04/77/77-test.jpg");
    httpLog.length = 0;

    reset("fixtures");
    const track = await catalog.catalog.read({}, { type: "track", nativeId: "79:2:1" });
    assert.strictEqual(track.state, "complete");
    assert.strictEqual(track.ref.type, "track");
    assert.strictEqual(track.ref.nativeId, "79:2:1");
    assert.strictEqual(track.kindId, "caye.music:track");
    assert.strictEqual(track.name, "Eyes On Me");
    assert.strictEqual(track.fields["caye.music:disc"].number, 2);
    assert.strictEqual(track.fields["caye:number"].number, 1);
    assert.strictEqual(track.fields["caye.music:artist"].text, "Nobuo Uematsu, Sample Performer");
    assert.strictEqual(httpLog.filter((h) => h.url.includes("/artist/")).length, 0);
    assert(track.artwork && track.artwork[0].url === "https://media.vgm.io/albums/97/79/79-1266845684.jpg");
  });

  await test("missing reads return missing state", async () => {
    const missingAlbum = await catalog.catalog.read({}, { type: "album", nativeId: "999999" });
    assert.strictEqual(missingAlbum.state, "missing");
    assert.strictEqual(missingAlbum.ref.nativeId, "999999");
    reset("fixtures");
    const missingArtist = await catalog.catalog.read({}, { type: "artist", nativeId: "404" });
    assert.strictEqual(missingArtist.state, "missing");
    reset("fixtures");
    const missingTrack = await catalog.catalog.read({}, { type: "track", nativeId: "79:9:9" });
    assert.strictEqual(missingTrack.state, "missing");
    assert.strictEqual(missingTrack.ref.nativeId, "79:9:9");
  });

  await test("check action and unknown action", async () => {
    const ok = await tools.action.run({}, { actionId: "v.vgmdbplugin:check" });
    assert.strictEqual(ok.kind, "text");
    assert(ok.text.includes("VGMdb reachable"));
    const unknown = await tools.action.run({}, { actionId: "nope" });
    assert.strictEqual(unknown.kind, "text");
    assert(unknown.text.toLowerCase().includes("unknown"));
  });

  await test("login action throws challenge", async () => {
    await assert.rejects(
      () => tools.action.run({}, { actionId: "v.vgmdbplugin:login" }),
      (err) => err && err.code === "challenge" && String(err.url).includes("/login") && /log in/i.test(err.message)
    );
  });

  await test("challenge response propagates", async () => {
    reset("challenge");
    await assert.rejects(
      () => catalog.catalog.find({}, { q: "nier" }),
      (err) => err && err.code === "challenge" && /vgmdb\.net/i.test(err.url)
    );
  });

  await test("rate limit propagates with retry_after", async () => {
    reset("rate-limit");
    await assert.rejects(
      () => catalog.catalog.browse({}, { feed: "recent" }),
      (err) => err && err.code === "rate-limited" && err.retry_after === 17
    );
  });

  await test("server error maps to unavailable", async () => {
    reset("server-error");
    await assert.rejects(
      () => catalog.catalog.read({}, { type: "artist", nativeId: "77" }),
      (err) => err && err.code === "unavailable"
    );
  });

  await test("nsfw placeholder pages are not cached", async () => {
    reset("fixtures");
    const first = await catalog.catalog.read({}, { type: "album", nativeId: "66", details: ["children"] });
    assert.strictEqual(first.state, "complete");
    assert.strictEqual(first.artwork.length, 0);
    const callsAfterFirst = httpLog.length;
    const second = await catalog.catalog.read({}, { type: "album", nativeId: "66", details: ["children"] });
    assert.strictEqual(second.state, "complete");
    assert(httpLog.length > callsAfterFirst, "nsfw page should not be served from cache");
  });

  await test("normal page uses cache", async () => {
    reset("fixtures");
    await catalog.catalog.read({}, { type: "album", nativeId: "79" });
    const calls = httpLog.length;
    await catalog.catalog.read({}, { type: "album", nativeId: "79" });
    assert.strictEqual(httpLog.length, calls);
  });


  await test("parseTracklist dotted numbering without disc headers", async () => {
    const html = '<div id="tracklist"><span class="tl" id="tl77">' +
      '<table class="role"><tr class="rolebit"><td><span class="label">1.01</span></td><td colspan="2">A</td><td><span class="time">1:00</span></td></tr>' +
      '<tr class="rolebit"><td><span class="label">1.02</span></td><td colspan="2">B</td><td><span class="time">1:01</span></td></tr>' +
      '<tr class="rolebit"><td><span class="label">2.01</span></td><td colspan="2">C</td><td><span class="time">1:02</span></td></tr></table>' +
      '</span></div>';
    const script = "parseTracklist(" + JSON.stringify(html) + ", '79')";
    const out = vm.runInContext(script, sandbox);
    assert.strictEqual(out.tracks.length, 3);
    assert.strictEqual(out.tracks[2].ref.nativeId, "79:2:1");
    assert.strictEqual(out.tracks[2].fields["caye.music:disc"].number, 2);
    assert.strictEqual(out.tracks[2].fields["caye:number"].number, 1);
    assert.strictEqual(out.tracks[1].ref.nativeId, "79:1:2");
  });

  await test("cover URL rewrite and exclusions", async () => {
    assert.strictEqual(vm.runInContext("rewriteVgmdbImageUrl('https://thumb-media.vgm.io/albums/12/34/34.png')", sandbox), "https://media.vgm.io/albums/12/34/34.png");
    assert.strictEqual(vm.runInContext("coverFromPage('<div id=\"coverart\" style=\"background-image: url(\\'https://media.vgm.io/albums/nocover/album-nocover.png\\')\"></div>')", sandbox), "");
    assert.strictEqual(vm.runInContext("coverFromPage('<div id=\"coverart\" style=\"background-image: url(https://media.vgm.io/albums/1/2.png)\"></div>')", sandbox), "https://media.vgm.io/albums/1/2.png");
  });


  await test("browse limit smaller than page size does not skip rows", async () => {
    const r1 = await catalog.catalog.browse({}, { feed: "recent", limit: 1 });
    assert.strictEqual(r1.items.length, 1);
    assert.strictEqual(r1.items[0].ref.nativeId, "9001");
    assert.strictEqual(r1.nextCursor, "1:1");
    const r2 = await catalog.catalog.browse({}, { feed: "recent", limit: 1, cursor: r1.nextCursor });
    assert.strictEqual(r2.items[0].ref.nativeId, "9002");
    assert.strictEqual(r2.nextCursor, "2:0");

    const a1 = await catalog.catalog.browse({}, { feed: "alphabetical", limit: 1 });
    assert.strictEqual(a1.items[0].ref.nativeId, "7001");
    assert.strictEqual(a1.nextCursor, "A:1:1");
    const a2 = await catalog.catalog.browse({}, { feed: "alphabetical", limit: 1, cursor: a1.nextCursor });
    assert.strictEqual(a2.items[0].ref.nativeId, "7002");
    assert.strictEqual(a2.nextCursor, "A:2");
  });


  await test("search succeeds even when cover prefetches fail", async () => {
    reset("cover-fail");
    const res = await catalog.catalog.find({}, { q: "nier", limit: 50 });
    assert.strictEqual(res.items.length, 3);
    assert.strictEqual(res.items[0].ref.nativeId, "500");
    assert(res.items.every((x) => !x.artwork || x.artwork.length === 0));
    reset("fixtures");
  });


  await test("read album still succeeds when artist avatar fetches fail", async () => {
    reset("avatar-fail");
    const album = await catalog.catalog.read({}, { type: "album", nativeId: "79" });
    assert.strictEqual(album.state, "complete");
    assert(album.staff.length >= 2);
    assert(album.staff.every((st) => !st.imageUrl));
    assert(album.relations.every((r) => !r.target.artworkUrl));
    assert(album.artwork && album.artwork.length === 1);
    reset("fixtures");
  });


  await test("search enriches covers for all 25 results and stops slow waves at budget", async () => {
    reset("many-covers");
    let r = await catalog.catalog.find({}, { q: "many", limit: 50 });
    assert.strictEqual(r.items.length, 25);
    assert(r.items.every((x) => x.artwork && x.artwork[0].role === "cover"));
    assert.strictEqual(httpLog.filter((h) => h.url.includes("/album/")).length, 25);

    httpLog.length = 0;
    r = await catalog.catalog.find({}, { q: "many", limit: 50 });
    assert(r.items.every((x) => x.artwork && x.artwork.length === 1));
    assert.strictEqual(httpLog.length, 0);

    reset("many-covers");
    vm.runInContext("globalThis.__origDateNow = Date.now;", sandbox);
    let fakeNow = 1000000;
    sandbox.__fakeNow = fakeNow;
    vm.runInContext("Date.now = () => globalThis.__fakeNow;", sandbox);
    mockState.onAlbumFetch = () => { sandbox.__fakeNow += 6000; };
    try {
      r = await catalog.catalog.find({}, { q: "many", limit: 50 });
    } finally {
      mockState.onAlbumFetch = null;
      vm.runInContext("Date.now = globalThis.__origDateNow;", sandbox);
    }
    assert.strictEqual(r.items.length, 25);
    assert.strictEqual(r.state, "complete");
    const covered = r.items.filter((x) => x.artwork && x.artwork.length === 1).length;
    assert(covered >= 4 && covered < 25, "budget should cover an initial batch but stop before all 25, got " + covered);
  });

  console.log("All VGMdb tests passed.");
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
