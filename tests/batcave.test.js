#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const BACKEND_PATH = path.join(ROOT, "batcave", "backend.js");
const FIXTURE_DIR = path.join(__dirname, "fixtures");

const cache = new Map();
const httpLog = [];
let mockState = { mode: "fixtures" };

function readFixture(name) {
  try { return fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8"); } catch (e) { return ""; }
}

function futureIso(min) {
  return new Date(Date.now() + (min || 30) * 60000).toISOString();
}

function fixtureResponse(url, opts) {
  const u = String(url || "");
  opts = opts || {};
  httpLog.push({ url: u, method: opts.method || "GET", mode: opts.mode || "", hasBody: Boolean(opts.body) });

  if (mockState.mode === "network-fail") {
    throw { code: "unavailable", message: "simulated network failure" };
  }
  if (mockState.mode === "challenge") {
    return { status: 403, headers: { "cf-mitigated": "challenge" }, body: "<title>Just a moment...</title>", url: u };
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

  if (opts.mode === "handle") {
    return {
      status: 200,
      headers: {},
      body: "",
      url: u,
      handle: { expiresAt: futureIso(30), size: 2048 }
    };
  }

  if (opts.method === "POST" && u.indexOf("getChapterData") !== -1) {
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: {
          images: [
            "/uploads/pages/29442/101/001.jpg",
            "/uploads/pages/29442/101/002.jpg",
            "/uploads/pages/29442/101/003.png"
          ],
          pages: 3
        }
      }),
      url: u
    };
  }

  if (opts.method === "POST" && u.indexOf("/comix") !== -1) {
    return { status: 200, headers: {}, body: readFixture("batcave-search.html"), url: u };
  }

  if (u.indexOf("/search/") !== -1) {
    return { status: 200, headers: {}, body: readFixture("batcave-search.html"), url: u };
  }
  if (u.indexOf("/reader/") !== -1) {
    return { status: 200, headers: {}, body: readFixture("batcave-reader.html"), url: u };
  }
  if (/\/\d{2,}-[a-z0-9-]+\.html/i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("batcave-comic.html"), url: u };
  }
  if (/\/page\/\d+\/?($|\?)/i.test(u) || /\/$/.test(u)) {
    return { status: 200, headers: {}, body: readFixture("batcave-home.html"), url: u };
  }
  return { status: 200, headers: {}, body: "", url: u };
}

function makeContext(overrides) {
  overrides = overrides || {};
  return {
    config: Object.assign({ siteUrl: "https://batcave.biz" }, overrides.config || {}),
    shared: overrides.shared || {}
  };
}

function loadBackend(context) {
  var src = fs.readFileSync(BACKEND_PATH, "utf8");
  var sandbox = {
    caye: {
      http: function (opts) { return fixtureResponse(opts.url, opts); },
      cache: {
        get: function (k) {
          var entry = cache.get(k.key);
          if (!entry) throw { code: "not_found" };
          return Promise.resolve(entry);
        },
        set: function (k) { cache.set(k.key, k.value); return Promise.resolve(); }
      },
      request: function (method, args) {
        if (method === "getItem") {
          return Promise.resolve({
            itemId: args.path.itemId,
            title: "Library Item " + args.path.itemId,
            name: "Library Item " + args.path.itemId
          });
        }
        return Promise.reject({ code: "unavailable", message: "unknown request " + method });
      },
      register: function () {}
    },
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Date: Date,
    JSON: JSON,
    Math: Math,
    Array: Array,
    Object: Object,
    String: String,
    Number: Number,
    Boolean: Boolean,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isFinite: isFinite,
    isNaN: isNaN,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent
  };
  vm.createContext(sandbox);
  new vm.Script(src).runInContext(sandbox);
  return {
    sandbox: sandbox,
    catalogSpec: sandbox.catalogSpec,
    catalogFind: sandbox.catalogFind,
    catalogRead: sandbox.catalogRead,
    catalogBrowse: sandbox.catalogBrowse,
    sourceSearch: sandbox.sourceSearch,
    sourceRead: sandbox.sourceRead,
    sourceList: sandbox.sourceList,
    sourceFind: sandbox.sourceFind,
    sourceResolve: sandbox.sourceResolve,
    acquisitionFind: sandbox.acquisitionFind,
    acquisitionResolve: sandbox.acquisitionResolve,
    actionRun: sandbox.actionRun,
    sha256Hex: sandbox.sha256Hex,
    hexLeadingZeroBits: sandbox.hexLeadingZeroBits,
    solveReaderPoW: sandbox.solveReaderPoW,
    parseChapterNativeId: sandbox.parseChapterNativeId,
    parseComicLinks: sandbox.parseComicLinks,
    extractDataJson: sandbox.extractDataJson,
    parseComicPage: sandbox.parseComicPage
  };
}

var passed = 0;
var failed = 0;

function test(name, fn) {
  return Promise.resolve().then(fn).then(function () {
    passed++;
    process.stdout.write("PASS " + name + "\n");
  }).catch(function (err) {
    failed++;
    process.stdout.write("FAIL " + name + ": " + (err && err.stack ? err.stack.split("\n").slice(0, 4).join(" | ") : String(err)) + "\n");
  });
}

function assertArray(v, msg) { assert.ok(Array.isArray(v), msg || "expected array"); }
function assertEqual(a, b, msg) { assert.strictEqual(a, b, (msg || "") + " expected " + JSON.stringify(b) + " got " + JSON.stringify(a)); }
function assertOk(v, msg) { if (!v) throw new Error(msg || "assertion failed"); }

async function main() {
  var ctx = makeContext();
  var api = loadBackend(ctx);

  await test("catalog.spec matches manifest kinds/feeds/scopes", async function () {
    var spec = await api.catalogSpec(ctx, {});
    assertArray(spec.methods);
    ["catalog.find", "catalog.read", "catalog.browse", "catalog.spec"].forEach(function (m) {
      assertOk(spec.methods.indexOf(m) !== -1, "missing " + m);
    });
    assertOk(spec.kinds.indexOf("caye.manga:manga") !== -1, "has manga parent kind");
    assertOk(spec.kinds.indexOf("caye.manga:chapter") !== -1, "has chapter kind");
    assertEqual(spec.connectionScopes[0], "server");
    var feedIds = spec.feeds.map(function (f) { return f.id; });
    assertOk(feedIds.indexOf("recent") !== -1 && feedIds.indexOf("popular") !== -1, "feeds recent+popular");
    spec.feeds.forEach(function (f) { assertEqual(f.kindIds[0], "caye.manga:manga"); });
  });

  await test("catalog.find {} returns empty without network", async function () {
    var before = httpLog.length;
    var res = await api.catalogFind(ctx, {});
    assertArray(res.items);
    assertEqual(res.items.length, 0);
    assertEqual(res.state, "complete");
    assertEqual(httpLog.length, before, "no http for empty query");
  });

  await test("catalog.find q returns manga items with equivalents", async function () {
    var res = await api.catalogFind(ctx, { q: "batman", limit: 10 });
    assertArray(res.items);
    assertEqual(res.items.length, 3);
    res.items.forEach(function (item) {
      assertEqual(item.kindId, "caye.manga:manga");
      assertOk(item.ref && item.ref.providerId === "v.batcaveplugin:catalog", "catalog ref");
      assertOk(item.ref.nativeId.indexOf(".html") === -1, "nativeId is stem");
      assertOk(item.equivalents && item.equivalents[0].providerId === "v.batcaveplugin:source", "source equivalent");
      assertOk(item.artwork && item.artwork[0].url.indexOf("http") === 0, "absolute cover");
    });
    assertEqual(res.nextCursor, "2", "pagination cursor");
  });

  await test("catalog.find accepts text fallback", async function () {
    var res = await api.catalogFind(ctx, { text: "batman" });
    assertEqual(res.items.length, 3);
  });

  await test("catalog.read {} returns Unknown", async function () {
    var res = await api.catalogRead(ctx, {});
    assertOk(res.ref, "ref");
    assertEqual(res.name, "Unknown");
    assertEqual(res.kindId, "caye.manga:manga");
  });

  await test("catalog.read direct Ref parses details and children", async function () {
    var res = await api.catalogRead(ctx, {
      providerId: "v.batcaveplugin:catalog",
      type: "manga",
      nativeId: "29442-batman-year-one",
      details: ["children"]
    });
    assertEqual(res.ref.nativeId, "29442-batman-year-one");
    assertEqual(res.name, "Batman: Year One");
    assertEqual(res.childCount, 2);
    assertArray(res.children);
    assertEqual(res.children.length, 2);
    assertEqual(res.children[0].kindId, "caye.manga:chapter");
    assertOk(res.children[0].ref.nativeId.indexOf("29442-batman-year-one/101") === 0, "chapter nativeId");
    assertOk(res.children[0].equivalents[0].providerId === "v.batcaveplugin:source", "chapter source equivalent");
    assertOk(res.summary.indexOf("Gordon") !== -1, "description parsed");
  });

  await test("catalog.read without children detail omits children", async function () {
    var res = await api.catalogRead(ctx, { nativeId: "29442-batman-year-one" });
    assertOk(!res.children, "no children array");
    assertEqual(res.childCount, 2);
  });

  await test("catalog.browse recent parses latest grid", async function () {
    var res = await api.catalogBrowse(ctx, { feed: "recent" });
    assertArray(res.items);
    assertEqual(res.items.length, 2);
    assertEqual(res.items[0].name, "Superman: Red Son");
  });

  await test("catalog.browse popular POSTs and parses", async function () {
    var res = await api.catalogBrowse(ctx, { feed: "popular" });
    assertEqual(res.items.length, 3);
    var post = httpLog.filter(function (h) { return h.method === "POST" && h.url.indexOf("/comix") !== -1; });
    assertOk(post.length >= 1, "popular used POST /comix");
  });

  await test("source.search {} empty", async function () {
    var res = await api.sourceSearch(ctx, {});
    assertEqual(res.items.length, 0);
  });

  await test("source.search q returns source refs", async function () {
    var res = await api.sourceSearch(ctx, { q: "batman" });
    assertEqual(res.items.length, 3);
    res.items.forEach(function (r) {
      assertEqual(r.ref.providerId, "v.batcaveplugin:source");
      assertEqual(r.ref.type, "manga");
      assertOk(r.name.length > 0, "name");
    });
  });

  await test("source.read {} Unknown; direct stem resolves name", async function () {
    var empty = await api.sourceRead(ctx, {});
    assertEqual(empty.name, "Unknown");
    var res = await api.sourceRead(ctx, { providerId: "v.batcaveplugin:source", type: "manga", nativeId: "29442-batman-year-one" });
    assertEqual(res.name, "Batman: Year One");
    assertEqual(res.ref.providerId, "v.batcaveplugin:source");
  });

  await test("source.list {} empty choices array; stem lists chapters", async function () {
    var empty = await api.sourceList(ctx, {});
    assertArray(empty.installments);
    assertEqual(empty.installments.length, 0);
    assertArray(empty.choices.quality);
    var res = await api.sourceList(ctx, { nativeId: "29442-batman-year-one" });
    assertEqual(res.installments.length, 2);
    assertEqual(res.installments[0].ref.type, "chapter");
  });

  await test("source.find {} missing; chapter ref returns pages", async function () {
    var missing = await api.sourceFind(ctx, {});
    assertEqual(missing.state, "missing");
    var nid = "29442-batman-year-one/101";
    var res = await api.sourceFind(ctx, { providerId: "v.batcaveplugin:source", type: "chapter", nativeId: nid });
    assertEqual(res.state, "complete");
    assertEqual(res.items[0].id, "pages");
    assertOk(res.items[0].capabilities.indexOf("pages") !== -1, "pages capability");
    assertEqual(res.items[0].pages.length, 3);
  });

  await test("source.resolve {} returns handle probe", async function () {
    var res = await api.sourceResolve(ctx, {});
    assertOk(res.handle, "handle");
    assertOk(res.capabilities.indexOf("pages") !== -1);
    assertEqual(res.id, "pages");
  });

  await test("source.resolve chapter page returns image handle", async function () {
    var nid = "29442-batman-year-one/101";
    var res = await api.sourceResolve(ctx, {
      ref: { providerId: "v.batcaveplugin:source", type: "chapter", nativeId: nid },
      sourceId: "pages",
      pageId: "1"
    });
    assertEqual(res.id, "pages");
    assertOk(res.handle, "image handle");
    assertOk(res.expiresAt, "expiry");
  });

  await test("acquisition.find {} empty", async function () {
    var res = await api.acquisitionFind(ctx, {});
    assertEqual(res.items.length, 0);
    assertEqual(res.state, "complete");
  });

  await test("acquisition.find text expands chapter pages", async function () {
    var res = await api.acquisitionFind(ctx, { text: "batman", limit: 50 });
    assertEqual(res.items.length, 3);
    res.items.forEach(function (opt, i) {
      assertEqual(opt.kind, "direct");
      assertOk(/^https:\/\//.test(opt.uri), "absolute image uri");
      assertArray(opt.files);
      assertOk(opt.files[0].path.indexOf("Page_00" + (i + 1)) !== -1, "page filename");
      assertEqual(opt.best, i === 0, "only first best");
      assertEqual(opt.confirmed, false, "text search unconfirmed");
    });
  });

  await test("acquisition.find itemId marks confirmed", async function () {
    var res = await api.acquisitionFind(ctx, { itemId: "lib-7", text: "batman" });
    assertOk(res.items.length > 0, "options");
    res.items.forEach(function (o) { assertEqual(o.confirmed, true); });
    assertOk(res.items[0].files[0].itemIds.indexOf("lib-7") !== -1, "itemId attached");
  });

  await test("acquisition.resolve {} valid; echoes short optionId", async function () {
    var probe = await api.acquisitionResolve(ctx, {});
    assertOk(probe.id.length > 0 && probe.id.length <= 200);
    var optId = "img:https://batcave.biz/uploads/pages/29442/101/001.jpg";
    var res = await api.acquisitionResolve(ctx, { optionId: optId });
    assertEqual(res.id, optId);
    assertEqual(res.uri, "https://batcave.biz/uploads/pages/29442/101/001.jpg");
    assertEqual(res.confirmed, true);
  });

  await test("action login throws challenge; check answers; unknown text", async function () {
    var thrown = null;
    try { await api.actionRun(ctx, { actionId: "v.batcaveplugin:login" }); } catch (e) { thrown = e; }
    assertOk(thrown && thrown.code === "challenge", "login challenge");
    var check = await api.actionRun(ctx, { actionId: "v.batcaveplugin:check" });
    assertEqual(check.kind, "text");
    var unknown = await api.actionRun(ctx, { actionId: "nope" });
    assertOk(unknown.text.indexOf("Unknown") !== -1);
  });

  await test("challenge during catalog.find propagates", async function () {
    mockState.mode = "challenge";
    var bad = loadBackend(makeContext());
    var thrown = null;
    try { await bad.catalogFind(makeContext(), { q: "batman" }); } catch (e) { thrown = e; }
    assertOk(thrown && thrown.code === "challenge", "challenge thrown");
    mockState.mode = "fixtures";
  });

  await test("sha256 matches known vector", function () {
    assertEqual(
      api.sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  await test("proof of work solver satisfies difficulty", function () {
    var sol = api.solveReaderPoW("token-xyz", "modern", 2);
    assertOk(sol.nonce && sol.solution, "returns nonce+solution");
    var digest = api.sha256Hex("token-xyz|" + sol.nonce + "|modern|" + sol.solution);
    assertOk(api.hexLeadingZeroBits(digest) >= 2, "digest meets difficulty");
  });

  await test("chapter nativeId round trip", function () {
    var p = api.parseChapterNativeId("29442-batman-year-one/101?h=abc");
    assertEqual(p.stem, "29442-batman-year-one");
    assertEqual(p.comicId, "29442");
    assertEqual(p.chapterId, "101");
    assertEqual(p.xhash, "?h=abc");
    assertEqual(api.parseChapterNativeId("nope"), null);
  });

  await test("extractDataJson reads chapters from comic fixture", function () {
    var html = readFixture("batcave-comic.html");
    var data = api.extractDataJson(html);
    assertOk(data, "json extracted");
    assertEqual(data.news_id, 29442);
    assertEqual(data.chapters.length, 2);
    var comic = api.parseComicPage(html, "https://batcave.biz", "29442-batman-year-one");
    assertEqual(comic.title, "Batman: Year One");
    assertEqual(comic.year, 1987);
    assertEqual(comic.publisher, "DC Comics");
    assertEqual(comic.chapters.length, 2);
    assertOk(comic.tags.indexOf("Noir") !== -1, "tags parsed");
  });

  await test("parseComicLinks handles readed and latest markup", function () {
    var search = api.parseComicLinks(readFixture("batcave-search.html"), "https://batcave.biz");
    assertEqual(search.length, 3);
    assertEqual(search[0].stem, "29442-batman-year-one");
    assertOk(search[0].coverUrl.indexOf("29442-cover.jpg") !== -1, "data-src cover");
    var latest = api.parseComicLinks(readFixture("batcave-home.html"), "https://batcave.biz");
    assertEqual(latest.length, 2);
    assertOk(latest[0].coverUrl.indexOf("30001.jpg") !== -1, "src cover");
  });

  process.stdout.write("\n" + passed + " passed, " + failed + " failed\n");
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(function (err) {
  process.stdout.write("FATAL: " + (err && err.stack ? err.stack : String(err)) + "\n");
  process.exit(1);
});
