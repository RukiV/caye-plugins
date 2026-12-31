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
  var p = path.join(FIXTURE_DIR, name);
  try { return fs.readFileSync(p, "utf8"); } catch (e) { return ""; }
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  var want = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === want) return String(headers[k]);
  }
  return "";
}

function fixtureResponse(url, opts) {
  const u = String(url || "");
  httpLog.push({ url: u, headers: opts && opts.headers || {}, timeoutMs: opts && opts.timeoutMs });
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
  // Handle mode requests (stream handles)
  if (opts && opts.mode === "handle") {
    return {
      status: 200,
      headers: {},
      body: "",
      url: u,
      handle: {
        expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
        size: 1024
      }
    };
  }
  if (/index\.php|\/$/i.test(u) && !u.includes("search")) {
    return { status: 200, headers: {}, body: readFixture("batcave-home.html"), url: u };
  }
  if (/search/i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("batcave-search.html"), url: u };
  }
  if (/\/reader\//i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("batcave-reader.html"), url: u };
  }
  if (/\d{5,}-[a-z0-9-]+\.html/i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("batcave-comic.html"), url: u };
  }
  return { status: 200, headers: {}, body: "", url: u };
}

function makeContext(overrides) {
  var config = overrides && overrides.config ? overrides.config : {};
  var shared = overrides && overrides.shared ? overrides.shared : {};
  return {
    config: Object.assign({ siteUrl: "https://batcave.biz" }, config),
    shared: shared,
    http: function (opts) { return fixtureResponse(opts.url, opts); },
    cache: {
      get: function (k) {
        var entry = cache.get(k.key);
        if (!entry) throw { code: "not_found" };
        return Promise.resolve(entry);
      },
      set: function (k) { cache.set(k.key, k.value); return Promise.resolve(); }
    },
    request: function (m, args) {
      if (m === "getItem") {
        return Promise.resolve({ itemId: args.path.itemId, title: "Library Item " + args.path.itemId, name: "Library Item " + args.path.itemId });
      }
      return Promise.reject({ code: "unavailable", message: "unknown request " + m });
    }
  };
}

function runBackend(src, context) {
  var sandbox = {
    caye: {
      http: context.http,
      cache: context.cache,
      sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); },
      register: function () {},
      request: context.request
    },
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    Date: Date,
    JSON: JSON,
    Math: Math,
    Array: Array,
    Object: Object,
    String: String,
    Number: Number,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isFinite: isFinite,
    isNaN: isNaN,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent
  };
  var script = new vm.Script(src);
  script.runInNewContext(sandbox);
  return sandbox;
}

function loadBackend(context) {
  var src = fs.readFileSync(BACKEND_PATH, "utf8");
  var sandbox = runBackend(src, context);
  return {
    catalogSpec: sandbox.catalogSpec,
    catalogFind: sandbox.catalogFind,
    catalogRead: sandbox.catalogRead,
    catalogBrowse: sandbox.catalogBrowse,
    acquisitionFind: sandbox.acquisitionFind,
    acquisitionResolve: sandbox.acquisitionResolve,
    actionRun: sandbox.actionRun,
    sourceSearch: sandbox.sourceSearch,
    sourceRead: sandbox.sourceRead,
    sourceList: sandbox.sourceList,
    sourceFind: sandbox.sourceFind,
    sourceResolve: sandbox.sourceResolve
  };
}

var passed = 0;
var failed = 0;

function test(name, fn) {
  return Promise.resolve().then(function () { return fn(); }).then(function () {
    passed++;
    process.stdout.write("PASS " + name + "\n");
  }).catch(function (err) {
    failed++;
    process.stdout.write("FAIL " + name + ": " + (err && err.stack ? err.stack : String(err)) + "\n");
  });
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || "") + " expected " + JSON.stringify(expected) + " got " + JSON.stringify(actual));
}

function assertOk(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}

function assertArray(arr, msg) {
  assertOk(Array.isArray(arr), msg || "expected array");
}

function assertValidItem(item) {
  assertOk(item && typeof item === "object", "item is object");
  assertOk(item.ref && item.ref.providerId, "has ref.providerId");
  assertOk(item.ref.nativeId, "has ref.nativeId");
  assertOk(item.kindId, "has kindId");
  assertOk(item.name, "has name");
  assertOk(item.fields && typeof item.fields === "object", "has fields object");
  assertOk(typeof item.childCount === "number", "has childCount number");
}

async function main() {
  var ctx = makeContext({ config: { siteUrl: "https://batcave.biz" }, shared: {} });
  var api = loadBackend(ctx);

  await test("catalog.spec returns valid spec", async function () {
    var spec = await api.catalogSpec(ctx, {});
    assertArray(spec.methods);
    assertOk(spec.methods.indexOf("catalog.find") !== -1, "has catalog.find");
    assertOk(spec.methods.indexOf("catalog.read") !== -1, "has catalog.read");
    assertOk(spec.methods.indexOf("catalog.browse") !== -1, "has catalog.browse");
    assertArray(spec.kinds);
    assertOk(spec.kinds.indexOf("caye.manga:issue") !== -1, "has caye.manga:issue kind");
  });

  await test("catalog.find {} returns empty items", async function () {
    var res = await api.catalogFind(ctx, {});
    assertArray(res.items);
    assertOk(res.state === "complete" || res.state === "partial", "has state");
  });

  await test("catalog.find with text returns items", async function () {
    var res = await api.catalogFind(ctx, { text: "batman", limit: 10 });
    assertArray(res.items);
    for (var i = 0; i < res.items.length; i++) {
      assertValidItem(res.items[i]);
    }
  });

  await test("catalog.read {} returns valid item", async function () {
    var res = await api.catalogRead(ctx, {});
    assertOk(res.ref, "has ref");
    assertOk(res.kindId, "has kindId");
    assertOk(res.name, "has name");
  });

  await test("catalog.read with nativeId returns item", async function () {
    var res = await api.catalogRead(ctx, { ref: { providerId: "v.batcaveplugin:catalog", type: "issue", nativeId: "29442" }, details: [] });
    assertEqual(res.ref.nativeId, "29442");
    assertOk(res.kindId === "caye.manga:issue", "kindId is comic:issue");
  });

  await test("catalog.read with children detail returns children", async function () {
    var res = await api.catalogRead(ctx, { ref: { providerId: "v.batcaveplugin:catalog", type: "issue", nativeId: "29442" }, details: ["children"] });
    assertOk(res.childCount >= 0, "has childCount");
  });

  await test("catalog.browse {} returns valid items", async function () {
    var res = await api.catalogBrowse(ctx, {});
    assertArray(res.items);
    assertOk(res.state === "complete" || res.state === "partial", "has state");
  });

  await test("catalog.browse recent feed", async function () {
    var res = await api.catalogBrowse(ctx, { feed: "recent", limit: 10 });
    assertArray(res.items);
  });

  await test("source.search {} returns empty items", async function () {
    var res = await api.sourceSearch(ctx, {});
    assertArray(res.items);
    assertEqual(res.items.length, 0);
  });

  await test("source.search with q returns items", async function () {
    var res = await api.sourceSearch(ctx, { q: "batman", limit: 10 });
    assertArray(res.items);
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].ref, "has ref");
      assertOk(res.items[i].ref.providerId === "v.batcaveplugin:source", "ref providerId is source");
      assertOk(res.items[i].name, "has name");
    }
  });

  await test("source.search with text returns items", async function () {
    var res = await api.sourceSearch(ctx, { text: "batman", limit: 10 });
    assertArray(res.items);
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].ref, "has ref");
      assertOk(res.items[i].ref.providerId === "v.batcaveplugin:source", "ref providerId is source");
      assertOk(res.items[i].name, "has name");
    }
  });

  await test("source.read {} returns Unknown item", async function () {
    var res = await api.sourceRead(ctx, {});
    assertOk(res.ref, "has ref");
    assertEqual(res.ref.providerId, "v.batcaveplugin:source", "ref providerId is source");
    assertEqual(res.ref.nativeId, "unknown", "ref nativeId is unknown");
    assertEqual(res.name, "Unknown", "name is Unknown");
  });

  await test("source.read with nativeId returns item", async function () {
    var res = await api.sourceRead(ctx, { providerId: "v.batcaveplugin:source", type: "issue", nativeId: "29442" });
    assertOk(res.ref, "has ref");
    assertEqual(res.ref.providerId, "v.batcaveplugin:source", "ref providerId is source");
    assertOk(res.name, "has name");
  });

  await test("source.list {} returns empty installments", async function () {
    var res = await api.sourceList(ctx, {});
    assertArray(res.installments);
    assertEqual(res.installments.length, 0);
    assertOk(res.choices, "has choices");
    assertArray(res.choices.quality, "choices.quality is array");
  });

  await test("source.list with nativeId returns installments", async function () {
    var res = await api.sourceList(ctx, { providerId: "v.batcaveplugin:source", type: "issue", nativeId: "29442" });
    assertArray(res.installments);
    assertOk(res.choices, "has choices");
    assertArray(res.choices.quality, "choices.quality is array");
    for (var i = 0; i < res.installments.length; i++) {
      assertOk(res.installments[i].number, "has number");
      assertOk(res.installments[i].name, "has name");
      assertOk(res.installments[i].ref, "has ref");
    }
  });

  await test("source.find {} returns missing", async function () {
    var res = await api.sourceFind(ctx, {});
    assertArray(res.items);
    assertEqual(res.state, "missing");
  });

  await test("source.find with nativeId returns skeleton", async function () {
    var res = await api.sourceFind(ctx, { providerId: "v.batcaveplugin:source", type: "issue", nativeId: "29442" });
    assertArray(res.items);
    assertEqual(res.state, "complete");
    assertOk(res.items[0].id === "cbz", "id is cbz");
    assertOk(res.items[0].container === "cbz", "container is cbz");
    assertOk(res.items[0].choices.quality === "cbz", "choices.quality is cbz");
  });

  await test("source.resolve {} returns valid source", async function () {
    var res = await api.sourceResolve(ctx, {});
    assertOk(res.id, "has id");
    assertOk(res.id.length <= 200, "id <= 200 chars");
    assertOk(res.handle, "has handle");
    assertEqual(res.container, "cbz", "container is cbz");
    assertEqual(res.choices.quality, "cbz", "choices.quality is cbz");
  });

  await test("source.resolve with ref echoes id", async function () {
    var res = await api.sourceResolve(ctx, { ref: { providerId: "v.batcaveplugin:source", type: "issue", nativeId: "29442" }, sourceId: "cbz" });
    assertOk(res.id, "has id");
    assertEqual(res.id, "cbz", "id matches sourceId");
  });

  await test("acquisition.find {} returns empty items", async function () {
    var res = await api.acquisitionFind(ctx, {});
    assertArray(res.items);
    assertEqual(res.items.length, 0);
  });

  await test("acquisition.find with text returns options", async function () {
    var res = await api.acquisitionFind(ctx, { text: "batman", limit: 10 });
    assertArray(res.items);
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].kind === "direct", "kind is direct");
      assertOk(typeof res.items[i].uri === "string", "has uri");
      assertArray(res.items[i].files);
    }
  });

  await test("acquisition.find with itemId sets confirmed", async function () {
    var res = await api.acquisitionFind(ctx, { itemId: "lib-123", text: "batman", limit: 5 });
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].confirmed === true, "itemId path => confirmed true");
    }
  });

  await test("acquisition.resolve {} returns valid option", async function () {
    var res = await api.acquisitionResolve(ctx, {});
    assertOk(res.id.length > 0, "has id");
    assertOk(res.id.length <= 200, "id <= 200 chars");
    assertOk(res.kind === "direct", "kind is direct");
    assertEqual(res.confirmed, false, "{} probe => confirmed false");
  });

  await test("acquisition.resolve echoes optionId <= 200 chars", async function () {
    var optId = "batcave-issue-29442";
    var res = await api.acquisitionResolve(ctx, { optionId: optId, sourceId: "cbz" });
    assertEqual(res.id, optId);
    assertEqual(res.confirmed, true);
  });

  await test("acquisition.resolve long optionId gets hashed id", async function () {
    var longId = "x".repeat(300);
    var res = await api.acquisitionResolve(ctx, { optionId: longId, sourceId: "cbz" });
    assertOk(res.id.length <= 200, "hashed id <= 200");
    assertOk(res.id.indexOf("bc") === 0, "bc-prefixed hash id");
  });

  await test("action.run login throws challenge", async function () {
    var ctx2 = makeContext({ config: { siteUrl: "https://batcave.biz" }, shared: {} });
    var api2 = loadBackend(ctx2);
    var thrown = null;
    try {
      await api2.actionRun(ctx2, { actionId: "v.batcaveplugin:login" });
    } catch (e) {
      thrown = e;
    }
    assertOk(thrown && thrown.code === "challenge", "login throws challenge error");
    assertOk(thrown.url && thrown.url.indexOf("batcave.biz") !== -1, "challenge url contains batcave.biz");
  });

  await test("action.run check returns OK", async function () {
    var ctx2 = makeContext({ config: { siteUrl: "https://batcave.biz" }, shared: {} });
    var api2 = loadBackend(ctx2);
    var res = await api2.actionRun(ctx2, { actionId: "v.batcaveplugin:check" });
    assertOk(res.kind === "text", "text result");
  });

  await test("action.run unknown action returns message", async function () {
    var ctx2 = makeContext({ config: { siteUrl: "https://batcave.biz" }, shared: {} });
    var api2 = loadBackend(ctx2);
    var res = await api2.actionRun(ctx2, { actionId: "unknown" });
    assertOk(res.kind === "text", "text result");
  });

  await test("challenge during catalog.find throws", async function () {
    mockState.mode = "challenge";
    var badCtx = makeContext({ config: { siteUrl: "https://batcave.biz" }, shared: {} });
    var badApi = loadBackend(badCtx);
    var thrown = null;
    try {
      await badApi.catalogFind(badCtx, { text: "batman", limit: 5 });
    } catch (e) {
      thrown = e;
    }
    assertOk(thrown && thrown.code === "challenge", "throws challenge on find");
    mockState.mode = "fixtures";
  });

  process.stdout.write("\n" + passed + " passed, " + failed + " failed\n");
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(function (err) {
  process.stdout.write("FATAL: " + String(err) + "\n");
  process.exit(1);
});
