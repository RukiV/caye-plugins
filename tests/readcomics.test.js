#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const BACKEND_PATH = path.join(ROOT, "readcomicsonline", "backend.js");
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
  httpLog.push({ url: u, method: opts.method || "GET", mode: opts.mode || "" });

  if (mockState.mode === "network-fail") throw { code: "unavailable", message: "down" };
  if (mockState.mode === "challenge") {
    return { status: 403, headers: { "cf-mitigated": "challenge" }, body: "<title>Just a moment...</title>", url: u };
  }
  if (mockState.mode === "server-error") return { status: 503, headers: {}, body: "oops", url: u };

  if (opts.mode === "handle") {
    return { status: 200, headers: {}, body: "", url: u, handle: { expiresAt: futureIso(30), size: 4096 } };
  }

  if (u.indexOf("/advanced-search") !== -1) {
    return { status: 200, headers: {}, body: readFixture("rco-search.html"), url: u };
  }
  if (u.indexOf("/comic-list") !== -1) {
    return { status: 200, headers: {}, body: readFixture("rco-home.html"), url: u };
  }
  if (/\/comic\/[^/]+\/[^/?#]+/.test(u)) {
    return { status: 200, headers: {}, body: readFixture("rco-reader.html"), url: u };
  }
  if (/\/comic\/[^/?#]+/.test(u)) {
    return { status: 200, headers: {}, body: readFixture("rco-comic.html"), url: u };
  }
  return { status: 200, headers: {}, body: readFixture("rco-home.html"), url: u };
}

function makeContext() {
  return { config: { siteUrl: "https://readcomicsonline.ru" }, shared: {} };
}

function loadBackend() {
  var src = fs.readFileSync(BACKEND_PATH, "utf8");
  var sandbox = {
    caye: {
      http: function (opts) { return fixtureResponse(opts.url, opts); },
      cache: {
        get: function (k) {
          var e = cache.get(k.key);
          if (!e) throw { code: "not_found" };
          return Promise.resolve(e);
        },
        set: function (k) { cache.set(k.key, k.value); return Promise.resolve(); }
      },
      register: function () {}
    },
    console: console,
    setTimeout: setTimeout,
    Date: Date, JSON: JSON, Math: Math, Array: Array, Object: Object, String: String,
    Number: Number, Boolean: Boolean, parseInt: parseInt, parseFloat: parseFloat,
    isFinite: isFinite, isNaN: isNaN, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent
  };
  vm.createContext(sandbox);
  new vm.Script(src).runInContext(sandbox);
  return {
    catalogSpec: sandbox.catalogSpec,
    catalogFind: sandbox.catalogFind,
    catalogRead: sandbox.catalogRead,
    catalogBrowse: sandbox.catalogBrowse,
    sourceSearch: sandbox.sourceSearch,
    sourceRead: sandbox.sourceRead,
    sourceList: sandbox.sourceList,
    sourceFind: sandbox.sourceFind,
    sourceResolve: sandbox.sourceResolve,
    actionRun: sandbox.actionRun,
    parseComicLinks: sandbox.parseComicLinks,
    parseChapters: sandbox.parseChapters,
    parseReaderPages: sandbox.parseReaderPages,
    parseComicPage: sandbox.parseComicPage
  };
}

var passed = 0, failed = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(function () { passed++; process.stdout.write("PASS " + name + "\n"); })
    .catch(function (err) {
      failed++;
      process.stdout.write("FAIL " + name + ": " + (err && err.stack ? err.stack.split("\n").slice(0, 4).join(" | ") : String(err)) + "\n");
    });
}
function assertArray(v, m) { assert.ok(Array.isArray(v), m || "array"); }
function assertEqual(a, b, m) { assert.strictEqual(a, b, (m || "") + " expected " + JSON.stringify(b) + " got " + JSON.stringify(a)); }
function assertOk(v, m) { if (!v) throw new Error(m || "assertion"); }

async function main() {
  var ctx = makeContext();
  var api = loadBackend();

  await test("spec kinds/feeds/scopes", async function () {
    var s = await api.catalogSpec(ctx, {});
    assertOk(s.methods.indexOf("catalog.find") !== -1);
    assertOk(s.kinds.indexOf("caye.manga:manga") !== -1);
    assertOk(s.kinds.indexOf("caye.manga:chapter") !== -1);
    assertEqual(s.connectionScopes[0], "server");
    assertEqual(s.feeds.length, 2);
  });

  await test("catalog.find {} no network", async function () {
    var before = httpLog.length;
    var r = await api.catalogFind(ctx, {});
    assertEqual(r.items.length, 0);
    assertEqual(r.state, "complete");
    assertEqual(httpLog.length, before);
  });

  await test("catalog.find q parses advanced-search", async function () {
    var r = await api.catalogFind(ctx, { q: "batman" });
    assertEqual(r.items.length, 3);
    r.items.forEach(function (it) {
      assertEqual(it.kindId, "caye.manga:manga");
      assertEqual(it.ref.providerId, "v.readcomicsonlineplugin:catalog");
      assertOk(it.equivalents[0].providerId === "v.readcomicsonlineplugin:source");
      assertOk(/^https:\/\//.test(it.artwork[0].url), "cover absolute");
    });
    assertEqual(r.items[0].name, "Batman (2016-)");
    assertEqual(r.nextCursor, "2");
  });

  await test("catalog.find text fallback", async function () {
    var r = await api.catalogFind(ctx, { text: "batman" });
    assertEqual(r.items.length, 3);
  });

  await test("catalog.read {} Unknown", async function () {
    var r = await api.catalogRead(ctx, {});
    assertEqual(r.name, "Unknown");
    assertEqual(r.kindId, "caye.manga:manga");
  });

  await test("catalog.read direct slug parses detail + mixed chapters", async function () {
    var r = await api.catalogRead(ctx, { nativeId: "batman-2016", details: ["children"] });
    assertEqual(r.name, "Batman (2016-)");
    assertEqual(r.childCount, 3);
    assertArray(r.children);
    assertEqual(r.children.length, 3);
    var ids = r.children.map(function (c) { return c.ref.nativeId; });
    assertOk(ids.indexOf("batman-2016/100") !== -1, "ch100 id");
    assertOk(ids.indexOf("batman-2016/102") !== -1, "ch102 id");
    var nums = r.children.map(function (c) { return c.name; }).join(" ");
    assertOk(nums.indexOf("#100") !== -1 || nums.indexOf("100") !== -1, "chapter name");
    assertOk(r.summary.indexOf("Gotham") !== -1, "synopsis");
    assertOk(r.artwork[0].url.indexOf("cover_250x350.jpg") !== -1, "cover");
  });

  await test("catalog.read without children omits array", async function () {
    var r = await api.catalogRead(ctx, { nativeId: "batman-2016" });
    assertOk(!r.children);
    assertEqual(r.childCount, 3);
  });

  await test("catalog.browse recent + popular routes", async function () {
    var recent = await api.catalogBrowse(ctx, { feed: "recent" });
    assertEqual(recent.items.length, 3);
    assertEqual(recent.items[0].name, "Absolute Batman (2024-)");
    var before = httpLog.length;
    var popular = await api.catalogBrowse(ctx, { feed: "popular" });
    assertEqual(popular.items.length, 3);
    var popCall = httpLog.slice(before).some(function (h) { return h.url.indexOf("sort=views") !== -1; });
    assertOk(popCall, "popular uses sort=views");
  });

  await test("source.search", async function () {
    assertEqual((await api.sourceSearch(ctx, {})).items.length, 0);
    var r = await api.sourceSearch(ctx, { q: "batman" });
    assertEqual(r.items.length, 3);
    assertEqual(r.items[0].ref.providerId, "v.readcomicsonlineplugin:source");
  });

  await test("source.read", async function () {
    assertEqual((await api.sourceRead(ctx, {})).name, "Unknown");
    var r = await api.sourceRead(ctx, { nativeId: "batman-2016" });
    assertEqual(r.name, "Batman (2016-)");
  });

  await test("source.list chapters with numbers", async function () {
    var empty = await api.sourceList(ctx, {});
    assertEqual(empty.installments.length, 0);
    assertArray(empty.choices.quality);
    var r = await api.sourceList(ctx, { nativeId: "batman-2016" });
    assertEqual(r.installments.length, 3);
    var ch100 = r.installments.filter(function (i) { return i.ref.nativeId === "batman-2016/100"; })[0];
    assertOk(ch100, "installment exists");
    assertEqual(ch100.number, 100);
  });

  await test("source.find missing then pages", async function () {
    assertEqual((await api.sourceFind(ctx, {})).state, "missing");
    var r = await api.sourceFind(ctx, { nativeId: "batman-2016/100" });
    assertEqual(r.state, "complete");
    assertEqual(r.items[0].id, "pages");
    assertOk(r.items[0].capabilities.indexOf("pages") !== -1);
    assertEqual(r.items[0].pages.length, 3);
  });

  await test("source.resolve probe + page handle", async function () {
    var probe = await api.sourceResolve(ctx, {});
    assertOk(probe.handle);
    assertEqual(probe.id, "pages");
    var r = await api.sourceResolve(ctx, { ref: { nativeId: "batman-2016/100" }, sourceId: "pages", pageId: "2" });
    assertOk(r.handle);
    assertEqual(r.id, "pages");
  });

  await test("actions", async function () {
    var thrown = null;
    try { await api.actionRun(ctx, { actionId: "v.readcomicsonlineplugin:login" }); } catch (e) { thrown = e; }
    assertOk(thrown && thrown.code === "challenge");
    var check = await api.actionRun(ctx, { actionId: "v.readcomicsonlineplugin:check" });
    assertEqual(check.kind, "text");
    assertOk((await api.actionRun(ctx, { actionId: "x" })).text.indexOf("Unknown") !== -1);
  });

  await test("challenge propagates from catalog.find", async function () {
    mockState.mode = "challenge";
    var bad = loadBackend();
    var e = null;
    try { await bad.catalogFind(ctx, { q: "batman" }); } catch (err) { e = err; }
    assertOk(e && e.code === "challenge");
    mockState.mode = "fixtures";
  });

  await test("parseReaderPages reads lazy data-src and sorts", function () {
    var html = readFixture("rco-reader.html");
    var pages = api.parseReaderPages(html, "https://readcomicsonline.ru");
    assertEqual(pages.length, 3);
    assertOk(pages[0].url.indexOf("/01.jpg") !== -1, "page 1 first");
    assertOk(pages[2].url.indexOf("/03.jpg") !== -1, "page 3 last");
    assertOk(pages[0].url.indexOf("https://") === 0, "absolute");
  });

  await test("parseChapters handles old + new markup", function () {
    var html = readFixture("rco-comic.html");
    var ch = api.parseChapters(html, "batman-2016");
    assertEqual(ch.length, 3);
    var p = ch.map(function (c) { return c.chapterPath; });
    assertOk(p.indexOf("100") !== -1 && p.indexOf("102") !== -1);
    var newOne = ch.filter(function (c) { return c.chapterPath === "102"; })[0];
    assertEqual(newOne.name, "Batman #102");
  });

  await test("parseComicLinks ignores chapter links on detail page", function () {
    var links = api.parseComicLinks(readFixture("rco-comic.html"), "https://readcomicsonline.ru");
    assertEqual(links.length, 0);
    var search = api.parseComicLinks(readFixture("rco-search.html"), "https://readcomicsonline.ru");
    assertEqual(search.length, 3);
  });

  process.stdout.write("\n" + passed + " passed, " + failed + " failed\n");
  process.exit(failed ? 1 : 0);
}

main().catch(function (e) {
  process.stdout.write("FATAL " + (e && e.stack ? e.stack : String(e)) + "\n");
  process.exit(1);
});
