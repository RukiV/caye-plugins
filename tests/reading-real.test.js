#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const FIX = path.join(__dirname, "fixtures");

function findFile(predicate) {
  const name = fs.readdirSync(FIX).find((n) => n.endsWith(".html") && predicate(n));
  if (!name) throw new Error("fixture not found for predicate");
  return path.join(FIX, name);
}

const RCO_COMIC = findFile((n) => n.includes("Symbie") && !n.includes("#"));
const RCO_READER = findFile((n) => n.includes("Symbie") && n.includes("#1") && !n.includes("p.2"));

const rcoComicHtml = fs.readFileSync(RCO_COMIC, "utf8");
const rcoReaderHtml = fs.readFileSync(RCO_READER, "utf8");

const cache = new Map();

function makeHttp(route) {
  return function (opts) {
    const u = String(opts.url || "");
    if (opts.mode === "handle") {
      return Promise.resolve({ status: 200, headers: {}, body: "", url: u, handle: { expiresAt: new Date(Date.now() + 1800000).toISOString(), size: 1234 } });
    }
    const body = route(u);
    if (body === null) return Promise.resolve({ status: 404, headers: {}, body: "nf", url: u });
    return Promise.resolve({ status: 200, headers: {}, body, url: u });
  };
}

function loadBackend(relPath, route) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  const sandbox = {
    caye: {
      http: makeHttp(route),
      cache: {
        get: (k) => { const e = cache.get(k.key); return e ? Promise.resolve(e) : Promise.reject({ code: "not_found" }); },
        set: (k) => { cache.set(k.key, k.value); return Promise.resolve(); }
      },
      register: () => {}
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, Date, JSON, Math, Array, Object, String, Number, Boolean,
    parseInt, parseFloat, isFinite, isNaN, encodeURIComponent, decodeURIComponent
  };
  vm.createContext(sandbox);
  new vm.Script(src).runInContext(sandbox);
  return sandbox;
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS", name); }
  catch (e) { failed++; console.log("FAIL", name, "->", e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e); }
}
const eq = (a, b, m) => assert.strictEqual(a, b, m || "");
const ok = (v, m) => assert.ok(v, m || "");

async function main() {
  const RCO_SLUG = "the-amazing-spider-man-symbie-2026";
  const rco = loadBackend("readcomicsonline/backend.js", (u) => {
    if (u.includes("/comic/" + RCO_SLUG + "/1")) return rcoReaderHtml;
    if (u.includes("/comic/" + RCO_SLUG)) return rcoComicHtml;
    return "<html></html>";
  });

  await test("RCO real comic: parses the single issue chapter with full path id", () => {
    const ch = rco.parseChapters(rcoComicHtml, RCO_SLUG);
    eq(ch.length, 1);
    eq(ch[0].nativeId, "comic/" + RCO_SLUG + "/1");
    ok(/#1/.test(ch[0].name), "name has #1: " + ch[0].name);
    eq(ch[0].number, 1);
  });

  await test("RCO real reader: extracts all #reader-all webp pages in order", () => {
    const pages = rco.parseReaderPages(rcoReaderHtml, "https://readcomicsonline.ru", "https://readcomicsonline.ru/comic/" + RCO_SLUG + "/1");
    ok(pages.length >= 27, "pages=" + pages.length);
    ok(/01-/.test(pages[0].url), "first is page 1 hash file: " + pages[0].url);
    ok(/\.webp/i.test(pages[0].url), "webp");
    eq(pages[0].id, pages[0].url.length <= 200 ? pages[0].url : "1");
  });

  await test("RCO source.list -> source.find -> resolve end to end", async () => {
    const list = await rco.sourceList({ config: { siteUrl: "https://readcomicsonline.ru" } }, { nativeId: RCO_SLUG });
    eq(list.installments.length, 1);
    const chId = list.installments[0].ref.nativeId;
    eq(chId, "comic/" + RCO_SLUG + "/1");
    const found = await rco.sourceFind({ config: {} }, { nativeId: chId });
    eq(found.state, "complete");
    eq(found.items[0].pages.length >= 27, true);
    const resolved = await rco.sourceResolve({ config: {} }, { ref: { nativeId: chId }, sourceId: "pages", pageId: "1" });
    ok(resolved.handle, "handle");
    eq(resolved.origin, "pages");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
