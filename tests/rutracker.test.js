#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const BACKEND_PATH = path.join(ROOT, "rutracker", "backend.js");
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
    return { status: 403, headers: { "cf-mitigated": "challenge" }, body: "", url: u };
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
  if (mockState.mode === "login-fail") {
    return { status: 200, headers: {}, body: "<html><form><input name='login_username'></form></html>", url: u };
  }
  if (/login\.php/i.test(u)) {
    return { status: 200, headers: { "set-cookie": "bb_session=abc123; path=/; domain=rutracker.org" }, body: readFixture("rutracker-login-min.html"), url: u };
  }
  if (/tracker\.php/i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("rutracker-search-min.html"), url: u };
  }
  if (/viewtopic\.php/i.test(u)) {
    return { status: 200, headers: {}, body: readFixture("rutracker-topic-min.html"), url: u };
  }
  if (/dl\.php/i.test(u)) {
    return { status: 200, headers: {}, body: "torrent binary", url: u };
  }
  if (/index\.php/i.test(u)) {
    return { status: 200, headers: {}, body: "<html>ok</html>", url: u };
  }
  return { status: 200, headers: {}, body: "", url: u };
}

function makeContext(overrides) {
  var config = overrides && overrides.config ? overrides.config : {};
  var shared = overrides && overrides.shared ? overrides.shared : {};
  return {
    config: Object.assign({ siteUrl: "https://rutracker.org" }, config),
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
    acquisitionFind: sandbox.acquisitionFind,
    acquisitionResolve: sandbox.acquisitionResolve,
    actionRun: sandbox.actionRun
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

function assertValidDownloadOption(opt) {
  assertOk(opt && typeof opt === "object", "option is object");
  assertOk(typeof opt.id === "string" && opt.id.length > 0, "has id");
  assertOk(opt.id.length <= 200, "id <= 200 chars");
  assertOk(opt.kind === "direct", "kind is direct");
  assertOk(typeof opt.uri === "string", "has uri");
  assertArray(opt.files, "has files array");
  assertOk(opt.files.length === 1, "single file");
  assertOk(typeof opt.files[0].name === "string", "file name");
  assertOk(opt.availability === "available", "availability available");
  assertOk(opt.eligible === true, "eligible true");
  assertArray(opt.facts, "facts array");
  assertArray(opt.reasons, "reasons array");
  assertOk(typeof opt.confirmed === "boolean", "confirmed boolean");
  assertOk(typeof opt.best === "boolean", "best boolean");
}

async function main() {
  var ctx = makeContext({ config: { siteUrl: "https://rutracker.org", username: "testuser", password: "testpass", format: "magnet" }, shared: {} });
  var api = loadBackend(ctx);

  await test("acquisition.find {} returns empty items", async function () {
    var res = await api.acquisitionFind(ctx, {});
    assertArray(res.items);
    assertEqual(res.items.length, 0);
    assertOk(res.state === "complete" || res.state === "partial", "has state");
  });

  await test("acquisition.find with text returns options", async function () {
    var res = await api.acquisitionFind(ctx, { text: "test album", limit: 10 });
    assertArray(res.items);
    for (var i = 0; i < res.items.length; i++) {
      assertValidDownloadOption(res.items[i]);
    }
  });

  await test("acquisition.find with itemId sets confirmed", async function () {
    var res = await api.acquisitionFind(ctx, { itemId: "lib-123", text: "test", limit: 5 });
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].confirmed === true, "itemId path => confirmed true");
    }
  });

  await test("acquisition.resolve echoes optionId <= 200 chars", async function () {
    var optId = "magnet:testhash123";
    var res = await api.acquisitionResolve(ctx, { optionId: optId, sourceId: "magnet" });
    assertEqual(res.id, optId);
    assertEqual(res.confirmed, true);
    assertOk(typeof res.uri === "string" && res.uri.length > 0, "has uri");
  });

  await test("acquisition.resolve long optionId gets hashed id", async function () {
    var longId = "x".repeat(300);
    var res = await api.acquisitionResolve(ctx, { optionId: longId, sourceId: "torrent" });
    assertOk(res.id.length <= 200, "hashed id <= 200");
    assertEqual(res.id.indexOf("rt"), 0, "rt-prefixed hash id");
  });

  await test("acquisition.resolve magnet passes through", async function () {
    var magnet = "magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12";
    var res = await api.acquisitionResolve(ctx, { optionId: magnet, sourceId: "magnet" });
    assertOk(res.uri.indexOf("https://") === 0, "uri is https (dl.php)");
    assertOk(res.pageUrl.indexOf("magnet:") === 0, "pageUrl carries magnet");
  });

  await test("action.run unknown action returns message", async function () {
    var ctx2 = makeContext({ config: { siteUrl: "https://rutracker.org" }, shared: {} });
    var api2 = loadBackend(ctx2);
    var res = await api2.actionRun(ctx2, { actionId: "unknown" });
    assertOk(res.kind === "text", "text result");
  });

  await test("parseSearchResults parses real fixture", async function () {
    var fixture = readFixture("rutracker-search-min.html");
    assertOk(fixture.length > 1000, "search fixture loaded");
    var searchMod = loadBackend(makeContext({ config: { username: "u", password: "p" }, shared: {} }));
    // simulate by calling acquisitionFind with text -> uses fixture via mock
    var res = await searchMod.acquisitionFind(makeContext({ config: { username: "u", password: "p", siteUrl: "https://rutracker.org" }, shared: {} }), { text: "Nier", limit: 5 });
    assertArray(res.items);
    assertOk(res.items.length >= 3, "found at least 3 torrents, got " + res.items.length);
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].id.length > 0, "item has id");
      assertOk(res.items[i].uri.indexOf("https://") === 0, "uri is https");
      assertOk(res.items[i].files[0].name.length > 0, "file name set");
    }
  });

  await test("parseSearchResults extracts sizes", async function () {
    var res = await api.acquisitionFind(ctx, { text: "Nier", limit: 5 });
    var withSize = res.items.filter(function (o) { return o.size > 0; });
    assertOk(withSize.length > 0, "at least one option has size > 0, got " + withSize.length + " of " + res.items.length);
  });

  await test("parseSearchResults dedupes topic ids", async function () {
    var res = await api.acquisitionFind(ctx, { text: "Nier", limit: 100 });
    var ids = {};
    for (var i = 0; i < res.items.length; i++) ids[res.items[i].id] = true;
    assertEqual(Object.keys(ids).length, res.items.length, "all option ids unique");
  });

  await test("acquisition.find caps at limit", async function () {
    var res = await api.acquisitionFind(ctx, { text: "Nier", limit: 3 });
    assertOk(res.items.length <= 3, "items <= limit, got " + res.items.length);
  });

  await test("acquisition.resolve returns https uri for topic id", async function () {
    var res = await api.acquisitionResolve(ctx, { optionId: "https://rutracker.org/forum/dl.php?t=6960427", sourceId: "torrent" });
    assertOk(res.id.length <= 200, "id <= 200");
    assertOk(res.uri.indexOf("https://") === 0, "uri is https");
    assertEqual(res.confirmed, true, "confirmed true");
  });

  await test("search with itemId sets confirmed", async function () {
    var res = await api.acquisitionFind(ctx, { itemId: "lib-123", text: "Nier", limit: 5 });
    for (var i = 0; i < res.items.length; i++) {
      assertOk(res.items[i].confirmed === true, "itemId path => confirmed true");
    }
  });

  await test("challenge throws challenge error", async function () {
    mockState.mode = "challenge";
    var badCtx = makeContext({ config: { siteUrl: "https://rutracker.org" }, shared: {} });
    var badApi = loadBackend(badCtx);
    var thrown = null;
    try {
      await badApi.acquisitionFind(badCtx, { text: "Nier", limit: 5 });
    } catch (e) {
      thrown = e;
    }
    assertOk(thrown && thrown.code === "challenge", "throws challenge error");
    mockState.mode = "fixtures";
  });

  await test("action.run login throws challenge", async function () {
    var ctx = makeContext({ config: { siteUrl: "https://rutracker.org" }, shared: {} });
    var api = loadBackend(ctx);
    var thrown = null;
    try {
      await api.actionRun(ctx, { actionId: "v.rutrackerplugin:login" });
    } catch (e) {
      thrown = e;
    }
    assertOk(thrown && thrown.code === "challenge", "login throws challenge");
  });

  await test("action.run check returns OK", async function () {
    var ctx = makeContext({ config: { siteUrl: "https://rutracker.org" }, shared: {} });
    var api = loadBackend(ctx);
    var res = await api.actionRun(ctx, { actionId: "v.rutrackerplugin:check" });
    assertOk(res.kind === "text", "text result");
    assertOk(res.text.indexOf("OK") !== -1, "contains OK");
  });

  process.stdout.write("\n" + passed + " passed, " + failed + " failed\n");
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(function (err) {
  process.stdout.write("FATAL: " + String(err) + "\n");
  process.exit(1);
});
