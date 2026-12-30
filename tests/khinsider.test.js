#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const cp = require("child_process");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const BACKEND_PATH = path.join(ROOT, "khinsider", "backend.js");
const FIXTURE_DIR = path.join(__dirname, "fixtures");

const args = process.argv.slice(2);
const runLive = args.includes("--live") || process.env.KHI_TEST_LIVE === "1";
const mockState = { offline: true };
const failMirrorFlag = { value: false };

const cache = new Map();
const handlers = {};
const httpLog = [];

function curlFetch(opts) {
  const url = opts.url;
  const method = opts.method || "GET";
  const isHead = method === "HEAD";
  const cli = ["-sS", "--compressed", "-L", "--max-time", String(Math.max(1, Math.ceil((opts.timeoutMs || 20000) / 1000)))];
  if (isHead) cli.push("-I");
  cli.push("-w", "\n__STATUS__%{http_code}__FINAL__%{url_effective}");
  const headers = opts.headers || {};
  for (const k of Object.keys(headers)) cli.push("-H", k + ": " + headers[k]);
  cli.push(url);
  let out;
  try {
    out = cp.execFileSync(process.platform === "win32" ? "curl.exe" : "curl", cli, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (e) {
    return { status: 599, headers: {}, body: String(e), url };
  }
  const m = out.match(/__STATUS__(\d+)__FINAL__([\s\S]*?)\s*$/);
  const status = m ? parseInt(m[1], 10) : 200;
  const finalUrl = m ? m[2].trim() : url;
  const rawBody = m ? out.slice(0, m.index) : out;
  const respHeaders = {};
  if (isHead || status === 200) {
    for (const line of rawBody.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx > 0 && /^[a-z0-9-]+:/i.test(line)) {
        respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
    }
  }
  return { status, headers: respHeaders, body: isHead ? "" : rawBody, url: finalUrl };
}

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  URL,
  TextEncoder,
  TextDecoder,
  Buffer,
  caye: {
    register: (id, h) => { handlers[id] = h; },
    http: async (opts) => {
      assert(opts && typeof opts.url === "string", "caye.http requires url string");
      if (mockState.offline) {
        httpLog.push(opts);
        if (opts.mode === "handle") {
          return {
            status: 200,
            headers: {},
            url: opts.url,
            handle: {
              id: "h-offline",
              origin: "http",
              size: 12345,
              expiresAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString()
            }
          };
        }
        return { status: 200, headers: { "content-type": "text/html" }, body: "<html><body><h2>Fixture</h2></body></html>", url: opts.url };
      }
      httpLog.push(opts);
      if (failMirrorFlag.value && opts.url.indexOf("khinsider.squid.wtf") !== -1) {
        throw { code: "unavailable", message: "simulated mirror failure" };
      }
      if (opts.mode === "handle") {
        const res = curlFetch({ url: opts.url, method: "HEAD", timeoutMs: opts.timeoutMs || 20000 });
        assert(res.status >= 200 && res.status < 300, "handle HEAD status " + res.status);
        const size = parseInt(res.headers["content-length"] || "0", 10);
        return {
          status: res.status,
          headers: res.headers,
          url: res.url,
          handle: {
            id: "h-" + Buffer.from(opts.url).toString("hex").slice(0, 16),
            origin: "http",
            size: size > 0 ? size : undefined,
            expiresAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString()
          }
        };
      }
      return curlFetch(opts);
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
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    html: { parse: () => { throw new Error("caye.html.parse must not be called by backend.js"); } },
    request: async (method, payload) => {
      assert.strictEqual(method, "getItem");
      const id = payload && payload.path && payload.path.itemId;
      if (id === "item-album-1") {
        return {
          id,
          kindId: "caye.music:album",
          name: "The Legend of Zelda: Ocarina of Time",
          links: [{ relation: "source", ref: { providerId: "v.khinsiderplugin:catalog", type: "album", nativeId: "legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd" } }],
          fields: [{ field: "caye.music:year", value: { kind: "number", number: 1998 } }]
        };
      }
      if (id === "item-track-1") {
        return {
          id,
          kindId: "caye.music:track",
          name: "Ahitaru SLAM",
          links: [{ relation: "source", ref: { providerId: "v.khinsiderplugin:source", type: "track", nativeId: "zelda-link-evil-faces-of-slamelon-2014/01.%2520Ahitaru%2520SLAM.mp3" } }],
          fields: { "caye.music:artist": { kind: "text", text: "KHInsider" } }
        };
      }
      if (id === "item-track-orphan") {
        return { id, kindId: "caye.music:track", name: "Title Theme", parentId: "item-album-orphan", fields: [] };
      }
      if (id === "item-album-orphan") {
        return { id, kindId: "caye.music:album", name: "The Legend of Zelda: Ocarina of Time", fields: [] };
      }
      const err = new Error("permission_denied");
      err.code = "permission_denied";
      throw err;
    },
    log: async () => {}
  }
};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(BACKEND_PATH, "utf8"), sandbox, { filename: "backend.js" });

const cat = handlers["v.khinsiderplugin:catalog"].catalog;
const src = handlers["v.khinsiderplugin:source"].source;
const acq = handlers["v.khinsiderplugin:downloads"].acquisition;
const tools = handlers["v.khinsiderplugin:tools"].action;

const CTX = {
  config: { siteUrl: "https://downloads.khinsider.com", format: "mp3" },
  deadline: new Date(Date.now() + 29000).toISOString()
};

function ctxWith(format) {
  return { config: { siteUrl: CTX.config.siteUrl, format }, deadline: new Date(Date.now() + 29000).toISOString() };
}

function validateFields(item) {
  assert(item.fields && typeof item.fields === "object" && !Array.isArray(item.fields), "fields must be a map");
  for (const k of Object.keys(item.fields)) {
    assert(k.indexOf("caye") === 0, "field key must start with caye: " + k);
    const v = item.fields[k];
    assert(v && typeof v.kind === "string", "Value envelope required for " + k);
  }
  assert(item.artwork === undefined || Array.isArray(item.artwork), "artwork must be an array when present");
}

function offline() {
  const t0 = Date.now();
  const albumHtml = fs.readFileSync(path.join(FIXTURE_DIR, "album.html"), "utf8");
  const trackHtml = fs.readFileSync(path.join(FIXTURE_DIR, "track.html"), "utf8");

  const pl = sandbox.parsePlayerTracks(albumHtml);
  assert.strictEqual(pl.length, 24, "expected 24 packed playlist tracks");

  const meta = sandbox.parseAlbumMeta(albumHtml, "legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd", "https://downloads.khinsider.com");
  assert.strictEqual(meta.tracks.length, 24, "expected 24 album rows");
  assert(meta.tracks.every((t) => t.mp3Url && t.mp3Url.indexOf("https://") === 0 && t.mp3Size > 0), "tracks have CDN mp3Url and size");
  assert(meta.tracks[0].nativeId.indexOf("/") > 0, "track nativeId includes album slug");
  assert.strictEqual(sandbox.sameTrackId(meta.tracks[0].nativeId, meta.tracks[0].nativeId.replace(/%2520/g, "%20")), true, "double/single encoded nativeIds match");

  const st = sandbox.parseTrackPageStreams(trackHtml, "https://downloads.khinsider.com");
  assert(st.mp3 && st.mp3.url.indexOf(".mp3") !== -1 && st.mp3.size > 0, "track page mp3 parsed");
  assert(st.flac && st.flac.url.indexOf(".flac") !== -1 && st.flac.size > 0, "track page flac parsed");

  const searchHtml = '<table class="albumList"><tr><th></th><th>Album</th><th>Platform</th><th>Type</th><th>Year</th></tr>' +
    '<tr><td class="albumIcon"><a href="/game-soundtracks/album/ocarina-2019"><img src="https://nu.vgmtreasurechest.com/soundtracks/ocarina-2019/thumbs_small/cover.jpg"></a></td>' +
    '<td><a href="/game-soundtracks/album/ocarina-2019">Ocarina</a></td><td><a href="/game-soundtracks/nintendo-64">N64</a></td><td>Arrangement</td><td>2019</td></tr></table>';
  const sr = sandbox.parseSearchRows(searchHtml, "https://downloads.khinsider.com/search?search=ocarina&type=album", "https://downloads.khinsider.com");
  assert.strictEqual(sr.rows.length, 1, "search row parsed");
  assert.strictEqual(sr.rows[0].slug, "ocarina-2019");
  assert.strictEqual(sr.rows[0].cover, "https://nu.vgmtreasurechest.com/soundtracks/ocarina-2019/cover.jpg", "search row cover normalized");
  const srArt = sandbox.coverArtworkUrls(sr.rows[0].cover);
  assert(srArt.length === 1 && srArt[0].role === "cover" && srArt[0].url.indexOf("/thumbs_small/") === -1, "search artwork url normalized");

  const squid = sandbox.squidAlbumItem({ title: "Ocarina", id: "/game-soundtracks/album/ocarina-2019", icon: "https://nu.vgmtreasurechest.com/soundtracks/ocarina-2019/thumbs_small/cover.jpg", year: 2019, albumType: "Arrangement" });
  assert(squid && squid.artwork && squid.artwork.length === 1, "squid item maps icon to artwork");
  assert.strictEqual(squid.artwork[0].url, "https://nu.vgmtreasurechest.com/soundtracks/ocarina-2019/cover.jpg", "squid artwork normalized");

  assert.strictEqual(sandbox.cleanFormatWords("  Song of Time MP3 "), "Song of Time", "cleanFormatWords strips mp3");
  assert.strictEqual(sandbox.cleanFormatWords("Title Theme flac"), "Title Theme", "cleanFormatWords strips flac");

  const cands = sandbox.songPhraseCandidates("Title Theme Ocarina of Time");
  assert.strictEqual(cands[0], "Title Theme Ocarina of Time", "full phrase is candidate 0");
  assert(cands.length <= 3, "at most 3 phrase candidates");
  const dashCands = sandbox.songPhraseCandidates("Zelda – Song of Time");
  assert(dashCands.indexOf("Song of Time") !== -1, "en/em dash tail becomes secondary phrase candidate");

  const norm = sandbox.normMatch;
  assert.strictEqual(sandbox.phraseTrackScore(norm("Song of Time"), "Song of Time"), 1, "exact phrase score 1");
  assert.strictEqual(sandbox.phraseTrackScore(norm("Ocarina 'Song of Time'"), "Song of Time"), 0.95, "contained phrase score 0.95");
  const warsScore = sandbox.phraseTrackScore(norm("Great Fairy Wars"), "Great Fairy Fountain");
  const exactScore = sandbox.phraseTrackScore(norm("Great Fairy Fountain"), "Great Fairy Fountain");
  assert(warsScore < 0.7 && warsScore < exactScore, "partial token overlap scores below substring/exact tiers");
  assert(sandbox.phraseTrackScore(norm("Great Fairy Fountain (Lo-Fi)"), "Great Fairy Fountain") >= 0.6, "variant track passes threshold");
  assert.strictEqual(sandbox.phraseTrackScore(norm("Fairy Fountain"), "Zelda Fairy Fountain"), 0.85, "reverse substring (album word in query) scores 0.85");

  const sized = sandbox.scoreTracksByPhrase({
    tracks: [
      { name: "Title Theme", number: 1, mp3Size: 9000 },
      { name: "Title Theme", number: 2, mp3Size: 4800000 }
    ]
  }, "Title Theme");
  assert.strictEqual(sized.length, 1, "tiny SFX blip filtered out");
  assert.strictEqual(sized[0].track.number, 2, "real track kept");

  console.log("Offline parser and scoring unit tests PASS (" + (Date.now() - t0) + "ms)");
}

async function contractEmptyProbes() {
  const probes = [
    ["catalog.find", () => cat.find(CTX, {})],
    ["catalog.read", () => cat.read(CTX, {})],
    ["catalog.browse", () => cat.browse(CTX, {})],
    ["source.search", () => src.search(CTX, {})],
    ["source.read", () => src.read(CTX, {})],
    ["source.list", () => src.list(CTX, {})],
    ["source.find", () => src.find(CTX, {})],
    ["source.resolve", () => src.resolve(CTX, {})],
    ["acquisition.find", () => acq.find(CTX, {})],
    ["acquisition.resolve", () => acq.resolve(CTX, {})]
  ];
  for (const [label, fn] of probes) {
    const r = await fn();
    assert(r && typeof r === "object", label + " returns object");
    if ("items" in r) assert(Array.isArray(r.items), label + " items is array");
    console.log("  empty probe " + label + " -> ok");
  }
  console.log("Empty-input contract probes PASS (offline canned HTTP)");
}

async function live() {
  mockState.offline = false;
  const t0 = Date.now();
  console.log("Running live KHInsider integration tests...");

  for (const q of [
    { q: "zelda ocarina of time", limit: 5 },
    { q: "zelda", limit: 5, filters: { sort: ["name"], year: ["1998"] } }
  ]) {
    const r = await cat.find(CTX, q);
    assert(r.items.length <= q.limit, "find respects limit");
    assert(r.items.every((i) => { validateFields(i); return i.name.length > 0; }), "find items valid");
    for (const it of r.items) {
      if (it.artwork) {
        assert(Array.isArray(it.artwork) && it.artwork.length > 0, "find artwork array");
        assert(it.artwork[0].role === "cover" && it.artwork[0].url.indexOf("https://") === 0, "find artwork cover url");
        assert(it.artwork[0].url.indexOf("/thumbs_small/") === -1, "find artwork normalized");
      }
    }
    if (q.q === "zelda ocarina of time") {
      assert(r.items.some((i) => i.artwork && i.artwork.length > 0), "search results include cover art");
    }
    console.log("  catalog.find", JSON.stringify(q), "->", r.items.length, "items");
  }

  const p1 = await cat.find(CTX, { q: "zelda", limit: 4 });
  const p2 = await cat.find(CTX, { q: "zelda", limit: 4, cursor: p1.nextCursor });
  assert(p1.items.length === 4 && p2.items.length === 4, "pagination pages full");
  const ids1 = new Set(p1.items.map((i) => i.ref.nativeId));
  assert(p2.items.every((i) => !ids1.has(i.ref.nativeId)), "page 2 does not overlap page 1");
  console.log("  pagination non-overlap ok");

  const slug = "legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd";
  const album = await cat.read(CTX, { providerId: "v.khinsiderplugin:catalog", type: "album", nativeId: slug, details: ["children"] });
  validateFields(album);
  assert(album.children.length > 0, "album has children tracks");
  album.children.forEach(validateFields);
  const trRef = album.children[0].ref;
  const tr = await cat.read(CTX, { providerId: "v.khinsiderplugin:catalog", type: "track", nativeId: trRef.nativeId });
  assert.strictEqual(tr.ref.nativeId, trRef.nativeId, "track read round-trips nativeId");

  for (const feed of ["recent", "soundtracks", "gamerips"]) {
    const b = await cat.browse(CTX, { feed, limit: 3 });
    assert(b.items.length > 0, "browse feed non-empty: " + feed);
    for (const it of b.items) {
      if (it.artwork) {
        assert(it.artwork[0].url.indexOf("https://") === 0, "browse artwork https");
        assert(it.artwork[0].url.indexOf("/thumbs_small/") === -1, "browse artwork normalized");
      }
    }
    if (feed === "recent") {
      assert(b.items.some((i) => i.artwork && i.artwork.length > 0), "browse recent includes cover art");
    }
    console.log("  browse", feed, "->", b.items.length, "items");
  }

  failMirrorFlag.value = true;
  try {
    const bf = await cat.browse(CTX, { feed: "soundtracks", limit: 3 });
    assert(bf.items.length > 0, "mirror-down fallback works");
    console.log("  mirror-down fallback ok");
  } finally {
    failMirrorFlag.value = false;
  }

  const chk = await tools.run(CTX, { actionId: "v.khinsiderplugin:check" });
  assert(chk && (chk.kind === "text" || (chk.value && chk.value.kind === "text")), "health action returns text result");

  const ss = await src.search(CTX, { q: "zelda ocarina", limit: 5 });
  assert(ss.items.length > 0, "source.search non-empty");

  const albumRef = { providerId: "v.khinsiderplugin:source", type: "album", nativeId: slug };
  const srAlbum = await src.read(CTX, albumRef);
  assert.strictEqual(srAlbum.ref.nativeId, albumRef.nativeId, "source.read album round-trips");
  const sl = await src.list(CTX, albumRef);
  assert(sl.installments.length > 0, "source.list returns tracks");
  const slTrack = await src.list(CTX, sl.installments[0].ref);
  assert(Array.isArray(slTrack.installments), "source.list track returns installments array");
  await src.read(CTX, sl.installments[0].ref);

  const sf = await src.find(CTX, sl.installments[0].ref);
  assert(sf.items.length > 0 && sf.items.every((s) => !s.handle), "source.find descriptors carry no handle");
  const sfCat = await src.find(CTX, { providerId: "v.khinsiderplugin:catalog", type: "track", nativeId: sl.installments[0].ref.nativeId });
  assert(sfCat.items.length > 0, "source.find accepts catalog refs via equivalents");
  const sfNonTrack = await src.find(CTX, albumRef);
  assert(sfNonTrack.state === "missing" && sfNonTrack.items.length === 0, "source.find non-track missing");

  for (const s of sf.items) {
    const res = await src.resolve(CTX, { ref: sl.installments[0].ref, sourceId: s.id });
    assert.strictEqual(res.id, s.id, "source.resolve echoes sourceId");
    assert.strictEqual(res.container, s.id, "container matches format");
    assert(res.handle && res.handle.expiresAt, "resolve has handle");
    assert(Date.parse(res.expiresAt) > Date.now() && Date.parse(res.expiresAt) <= Date.parse(res.handle.expiresAt), "expiresAt within handle lifetime");
    console.log("  source.resolve", s.id, "size", res.size);
  }

  const aMp3 = await acq.find(CTX, { text: "zelda link to the past", limit: 5 });
  assert(aMp3.items.length > 0 && aMp3.items.length <= 5, "cohesive album text search works");
  console.log("  acq cohesive album 'zelda link to the past' ->", aMp3.items.length);

  async function checkTrackQuery(query, expectedSubstr, limit) {
    const r = await acq.find(CTX, { text: query, limit });
    assert(r.items.length > 0 && r.items.length <= limit, query + " returns bounded non-empty options");
    for (const o of r.items) {
      assert(o.name.toLowerCase().indexOf(expectedSubstr) !== -1, query + " option name must contain '" + expectedSubstr + "': got " + o.name);
      assert.strictEqual(o.kind, "direct", "option kind direct");
      assert.strictEqual(o.confirmed, false, "text options unconfirmed");
      assert(o.uri && o.uri.indexOf("https://") === 0, "https uri");
      assert(o.files && o.files.length > 0 && o.files[0].path, "files with path");
    }
    const first = r.items[0];
    const res = await acq.resolve(CTX, { optionId: first.id });
    assert.strictEqual(res.id, first.id, "acquisition.resolve returns same id");
    assert(res.uri && res.uri.indexOf("https://") === 0, "resolve uri is https");
    if (res.size !== undefined) assert(res.size > 0, "resolve size positive when present");
    if (first.size > 0 && res.size > 0) {
      assert(Math.abs(res.size - first.size) / res.size < 0.03, "find and resolve sizes within 3% (page label rounding)");
    }
    console.log("  acq track query '" + query + "' ->", r.items.map((o) => o.name).join(" | "));
  }

  await checkTrackQuery("Title Theme Ocarina of Time", "title theme", 4);
  await checkTrackQuery("Great Fairy Fountain", "fairy fountain", 5);
  await checkTrackQuery("Song of Time", "song of time", 4);

  const aOrph = await acq.find(CTX, { itemId: "item-track-orphan", limit: 4 });
  assert(aOrph.items.length > 0, "orphan library track resolves via parent album title");

  const aItemAlbum = await acq.find(CTX, { itemId: "item-album-1", limit: 6 });
  assert.strictEqual(aItemAlbum.items.length, 6, "album itemId cap respected");

  const aFlac = await acq.find(ctxWith("flac"), { itemId: "item-album-1", limit: 6 });
  assert(aFlac.items.length > 0, "flac album download options returned");
  console.log("  flac album options ->", aFlac.items.map((o) => o.id.split(":")[0]).join(","));

  const aItemTrack = await acq.find(CTX, { itemId: "item-track-1", limit: 5 });
  assert(aItemTrack.items.length >= 1, "library track itemId returns options");
  const aRes = await acq.resolve(CTX, { optionId: aItemTrack.items[0].id });
  assert.strictEqual(aRes.id, aItemTrack.items[0].id, "track option resolve same id");

  console.log("All live tests PASS in", (Date.now() - t0), "ms");
}

(async () => {
  offline();
  await contractEmptyProbes();
  if (runLive) await live();
  else console.log("Skipped live tests (pass --live to enable network integration tests).");
})().catch((e) => {
  console.error("TEST FAILED:", e);
  process.exit(1);
});
