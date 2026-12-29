# Caye Extension Playbook (Catalog, Source, Downloads, Tools)

Practical, verified guide to building, testing, signing, and publishing Caye extensions like `v.khinsiderplugin` in the `V's Extentions` repository. Based on Caye Alpha's official plugin docs (`sdk ^1.0.0`), `caye.exe` CLI behavior on Windows/WSL, and live host verification.

## 1. What a Caye plugin is

A Caye plugin is a `.caye.zip` archive containing a JavaScript backend that runs in a sandboxed **Goja** VM inside Caye.

Required files in the zip root:
- `manifest.json` — plugin identity, `sdk`, `publisher`, `version`, `permissions`, `providers`, `actions`, connection settings, etc.
- `backend.js` — non-empty, at most 2 MiB, plain JS entrypoint.
- `LICENSE` — non-empty license text (MIT in this repo).
- Optional signed releases add `signature.json` (written automatically by `caye package pack --key`).

Allowed archive paths are strictly limited: `manifest.json`, `backend.js`, `backend.js.map` (≤ 1 MiB), `LICENSE`, `signature.json`, and files under `assets/`, `bin/`, or `sources/`. Icon in manifest/assets ≤ 256 KiB. Limits: ≤ 128 files, ≤ 32 MiB compressed, ≤ 64 MiB unpacked. `package pack` automatically includes only valid package files (`manifest.json`, `backend.js`, `LICENSE`, `assets/`, `sources/`, `bin/`) — `.caye-state.json` is not packed, but keep it `{}` anyway.

### Project directory vs archive

```
khinsider/
  manifest.json
  backend.js
  LICENSE
icons/
  v.khinsiderplugin.svg       # listing icon referenced by index.json "icon" URL
index.json                    # generated repository listing (committed to repo root)
scripts/
  caye_cli.py                 # runs caye.exe via CONOUT$ (WSL and Windows)
  release.py                  # test -> pack -> share -> index.json -> git -> GitHub Release
tests/
  khinsider.test.js           # offline Node vm harness (+ --live integration mode)
  fixtures/
```

## 2. `manifest.json` anatomy (verified on `v.khinsiderplugin`)

Key fields used by this repo:

```json
{
  "id": "v.khinsiderplugin",
  "name": "KHInsider Soundtracks",
  "version": "0.2.2",
  "publisher": "V's Extentions",
  "description": "...",
  "license": "MIT",
  "sdk": "^1.0.0",
  "backend": "backend.js",
  "resourceClass": "ordinary",
  "dataVersion": 1,
  "permissions": ["http:*", "cache", "library.read"],
  "releaseNotes": "Renamed publisher to V's Extentions.",
  "connectionFields": [
    { "id": "siteUrl", "kind": "url", "label": "KHInsider URL", "default": "https://downloads.khinsider.com", "required": false },
    { "id": "format", "kind": "choice", "label": "Preferred audio format", "default": "mp3", "required": false,
      "options": [ { "value": "mp3", "label": "MP3" }, { "value": "flac", "label": "FLAC" } ] }
  ],
  "providers": [
    {
      "id": "v.khinsiderplugin:catalog",
      "name": "KHInsider Catalog",
      "methods": ["catalog.spec", "catalog.find", "catalog.read", "catalog.browse"],
      "kinds": ["caye.music:album", "caye.music:track"],
      "connectionGroup": "khinsider",
      "connectionScopes": ["server"],
      "feeds": [
        { "id": "recent", "name": "Recently added", "kindIds": ["caye.music:album"] },
        { "id": "soundtracks", "name": "Soundtracks", "kindIds": ["caye.music:album"] },
        { "id": "gamerips", "name": "Gamerips", "kindIds": ["caye.music:album"] }
      ],
      "filters": [
        { "key": "year" },
        { "key": "sort", "values": [ { "id": "relevance", "label": "Relevance" }, { "id": "name", "label": "Name" }, { "id": "year", "label": "Year" } ] }
      ]
    }
  ],
  "actions": [
    { "id": "v.khinsiderplugin:check", "name": "Check KHInsider connection", "providerId": "v.khinsiderplugin:tools", "target": "none", "inputFields": [], "resultFields": [], "durable": false }
  ]
}
```

See `khinsider/manifest.json` for the exact full schema (`methods`, `feeds`, `filters`, `kinds`, `smartFilters`, `actions`, etc.) — do not guess field names; match working declarations.

Rules that matter:
- `id` is immutable once published. Never start an `id` with `caye.` or `caye:` (reserved). Use lowercase dot-separated segments (e.g. `v.khinsiderplugin`).
- Provider IDs follow `<pluginId>:<suffix>` (`v.khinsiderplugin:catalog`, `v.khinsiderplugin:source`, `v.khinsiderplugin:downloads`, `v.khinsiderplugin:tools`). Keep them stable forever — `Ref.providerId`, library `links`, `equivalents`, and user settings reference them.
- `sdk` stays `"^1.0.0"` unless Caye releases a breaking SDK generation.
- `resourceClass: "ordinary"` gives roughly a **30-second budget** (`context.deadline` is an RFC3339 timestamp / deadline hint). Keep HTTP timeouts bounded (10–15 s) and don't do unbounded sequential fetches inside one method.
- `dataVersion` only needs bumping when your **stored `caye.records` schema** changes. `caye.cache` is ephemeral cache and does **not** use `dataVersion` or `caye.migrate`.
- `connectionGroup` + `connectionScopes`: `"connectionGroup": "khinsider"` on catalog/source/acquisition lets Caye treat them as one logical site connection with shared `siteUrl` and `format` settings.
  - Note `connectionFields` use `"id"` and `"kind"` (`"url"`, `"choice"`, ...) — not `"key"`/`"type"`. `feeds` items are `{ "id", "name", "kindIds" }`, `filters` are `{ "key", "values"? }`. Providers identify their role via their `id` prefix (`v.khinsiderplugin:catalog`, `:source`, `:downloads`, `:tools`) plus `"methods"` and optional `"kinds"` — there is no `"type": "catalog"` field on provider objects. Custom action tools are declared in top-level `"actions"` with `"providerId"` pointing to a tools provider whose `"methods": ["action.run"]`.
- For `acquisition` (downloads), **`"connectionScopes": ["server"]` is mandatory** so the server-side download manager can resolve downloads without a desktop UI context. Also declare `"smartFilters": ["text", "best"]` and `id` `v.khinsiderplugin:downloads`. Do not declare `accepts` unless implementing `acquisition.submit`.
  - For `tools` (`action.run`), do **not** put it inside `connectionGroup` so the health action works without requiring a configured connection.

### Permissions and what triggers update review

Declare minimal permissions. This plugin uses `["http:*", "cache", "library.read"]`:
- `http:*` — needed because audio CDN hosts under `*.vgmtreasurechest.com` and mirror hosts vary; narrower `http:https://...` entries also work when all hosts are fixed.
- `cache` — `caye.cache.get` / `caye.cache.set`.
- `library.read` — `caye.request("getItem", ...)` when the download manager passes `itemId` from the user's library.

Caye pauses automatic updates and waits for administrator/user review (even when auto-update is enabled) if a new release:
- adds or widens `permissions`,
- adds `triggers`,
- adds trusted UI code when the installed version had none,
- changes `publisher` or the Ed25519 signer key,
- changes declared `kinds` or `facets` incompatibly.

So once stable, avoid touching `permissions` or `kinds` in routine version bumps so updates flow silently.

## 3. Goja JavaScript runtime rules

- **Fresh VM per invocation.** Module-level variables are re-initialized on every method call. Never store session state, caches, or queues in module scope expecting them to survive to `resolve` — encode state in `Ref.nativeId`, `optionId`, `cursor`, or persist it in `caye.cache`.
- **No `import`/`export` in unbundled `backend.js`.** This repo writes plain JS directly (`const`/`var`, `async function`). If you ever use TypeScript, bundle to a single IIFE `backend.js` with esbuild before packing (not needed here).
- **No `eval` or `new Function`.** Unpack JS-encoded data with pure string algorithms (see `parsePlayerTracks` in `docs/khinsider-internals.md`).
- **Regex limitations:** Goja uses Go's RE2-style regexp engine — no lookbehind/lookahead assertions, no backreferences in regex patterns, and **no `\p{...}` Unicode property escapes**. Use character classes like `[^a-z0-9]+` instead.
- **HTML parsing:** this project uses defensive regex helpers (`extractCells`, `findCell`, `stripToLines`, `decodeEntities`) rather than `caye.html`. Note that `caye package test` stubs/limits host surfaces differently from live Caye, and tests assert `caye.html` is never called.

### Host calls and concurrency budget

- Maximum **8 concurrent host calls** per invocation (wrap batches larger than 8 in waves — e.g. FLAC HEAD probes run 5 at a time, album pages 3 at a time).
- `caye.http` signature:
  - HTML/JSON: `await caye.http({ url, headers, timeoutMs })` → `{ status, body, headers, url }` (`url` is final URL after redirects — keep it!). Note `headers` keys may come back lowercase (`retry-after`, `content-length`) — check both cases.
  - Stream handle: `await caye.http({ url, mode: "handle", timeoutMs: 30000 })` → `{ handle: { id, size, expiresAt, ... }, ... }`. Audio CDN URLs generally need **no custom headers**.
  - HEAD probe: `await caye.http({ url, method: "HEAD", headers: CDN_HEADERS, timeoutMs: 6000 })`.
- Delays: `await caye.sleep(ms)` if available (wrap in helper `pauseMs` with fallback) instead of spinning CPU.
- Errors: throw plain objects with stable error codes and **integer** retry hints:
  - `{ code: "rate-limited", message: "...", retry_after: 60 }` (`retry_after` in **seconds**)
  - `{ code: "not-found", message: "..." }`
  - `{ code: "unavailable", message: "..." }` (for 403/503, bot challenges, network failures, timeouts)
  - Avoid `code: "challenge"` unless you deliberately want Caye to open an interactive browser challenge window. For background music servers, `unavailable` is safer.

### `caye.cache` exact contract

`caye.cache` stores **typed `Value` envelopes**, not raw strings or raw JS objects:

```js
// Set
await caye.cache.set({
  key: "streams:" + base + ":" + id,
  value: { kind: "text", text: JSON.stringify(obj) },
  ttlSeconds: 21600
});

// Get — THROWS on cache miss (wrap in try/catch!)
var hit = await caye.cache.get({ key: "page:" + url });
if (hit && hit.kind === "text" && typeof hit.text === "string") {
  var data = JSON.parse(hit.text);
}
```

Limits:
- Maximum `ttlSeconds` is `604800` (7 days).
- `cacheSetJson` skips payloads larger than 600,000 chars to avoid oversized cache writes.
- CLI `caye package invoke` keeps `caye.cache` only for the duration of that single process invocation (`--state` persists state between CLI runs where supported, but a fresh process without `--state` starts cold). Test cross-call caching inside real Caye or `package dev`, and test repeated calls inside one invocation when checking `caye.cache` behavior.

## 4. Provider contract reference (verified shapes)

A plugin registers handlers with `caye.register(providerId, spec)`. In this repo:

```js
caye.register("v.khinsiderplugin:catalog", { catalog: { spec, find, browse, read } });
caye.register("v.khinsiderplugin:source",  { source: { search, read, list, find, resolve } });
caye.register("v.khinsiderplugin:downloads", { acquisition: { find, resolve } });
caye.register("v.khinsiderplugin:tools",   { action: { run } });
```

Every handler receives `(context, input)`. Every handler **must not throw on `{}` input**.

### 4.1 `Ref` and `Item` shapes

```js
var ref = {
  providerId: "v.khinsiderplugin:catalog",
  type: "album",              // "album" | "track"
  nativeId: "legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd"
};
```

- Track `Ref.nativeId` may contain `/` (`<slug>/<filePart>`). Keep IDs stable and echo `query.nativeId` **exactly** when given one back in `catalog.read`.

`Item`:
```js
{
  ref: ref,
  kindId: "caye.music:album",             // or "caye.music:track"
  name: "Legend of Zelda...",
  fields: {
    "caye.music:year":        { kind: "number", number: 1998 },
    "caye.music:releaseType": { kind: "text", text: "Soundtrack" },
    "caye.music:runtime":     { kind: "number", number: 4200 }
  },
  state: "complete",                       // "complete" | "missing" | ...
  // optional:
  summary: "...",
  artwork: [{ role: "cover", mediaType: "image/jpeg", url: "https://..." }],
  equivalents: [{ providerId: "v.khinsiderplugin:source", type: "album", nativeId: slug }],
  childCount: 24,                          // when details lacks "children"
  children: [ /* Item[] */ ]               // when details includes "children"
}
```

**Critical `Item.fields` rule**: `fields` is a **map of `caye.*` string keys → `Value` envelopes** (`{ kind: "number", number }` or `{ kind: "text", text }`), not plain primitives and not an array of `{field, value}` (that's the *input* library item shape `fieldEntries` tolerates when reading `getItem`). `fields` keys must start with `caye`.

`equivalents` links catalog items to source-provider refs (and vice versa) so Caye knows an item found in catalog can be played via `source` provider. Keep ≤ 8 equivalents per `Item` and always point to a `providerId` declared in `manifest.json` (`v.khinsiderplugin:source`).

### 4.2 Catalog methods

- `catalog.spec(context, {})` → `{ methods, kinds, feeds, filters, connectionScopes }` consistent with `manifest.json`. `feeds` list `{ id, name/label }` objects as declared in `manifest.json` (`recent`, `soundtracks`, `gamerips`).
- `catalog.find(context, query)`:
  - `query`: `{ q, limit, cursor, filters, kinds, ... }`. `filters` is `Record<string, string[]>` (`filters.year[0]`).
  - Clamp `limit` to `[1, 200]` (default 50). Handle `q === undefined` as `""`.
  - Return `{ items, nextCursor, state: "complete" }` (`nextCursor` string, `""` when exhausted).
- `catalog.browse(context, query)`:
  - `query.feed` in `"recent" | "soundtracks" | "gamerips"`, `query.cursor` page number string (`"1"`, `"2"`, ...).
  - Return `{ items, nextCursor, state }`.
- `catalog.read(context, refAndDetails)`:
  - Receives a **direct `Ref` plus `details` array** (`{ providerId, type, nativeId, details: ["children"] }`) — not `{ ref: ... }` (be defensive and handle both if desired, ours uses `query.nativeId` directly).
  - Track (`type === "track"` or `nativeId` contains `/`): find matching track in album meta via `sameTrackId`; return `trackItem` with `ref.nativeId = qNative` and `summary = album.title`. If not found or empty slug → return Item with `state: "missing"`, `name: ""`, `fields: {}` (don't throw on `{}`).
  - Album without `"children"` in `details`: return album item with `childCount: tracks.length`.
  - Album with `"children"`: include `children` (cap e.g. 20000, way above real album sizes).
  - Include `artwork` array only when non-empty.

### 4.3 Source methods (listening / playback)

Input convention in this plugin (verified — note which take a direct ref vs nested `ref`):
- `source.search(context, query)` → `{ q/text, limit, year }`
- `source.read(context, ref)`, `source.list(context, ref)`, `source.find(context, ref)` → **direct `Ref`** (`input.nativeId`, `input.type`)
- `source.resolve(context, input)` → **`{ ref: { nativeId, ... }, sourceId }`** (`input.ref.nativeId` and `input.sourceId`)

Methods:
- `source.search(context, query)`:
  - Return `{ items: [{ ref: { providerId: SOURCE_PROVIDER, type: "album", nativeId: slug }, name, year? }], nextCursor: "", state: "complete" }`.
  - Our implementation searches albums (`type=album` HTML → mirror `/api/search` fallback).
- `source.read(context, ref)` → `{ ref: ref, name: title }` (echo `ref`; `{}` returns `{ ref: { providerId: SOURCE_PROVIDER, type: "album", nativeId: "unknown" }, name: "Unknown" }` with no network).
- `source.list(context, ref)`:
  - Input is direct `ref` (`ref.nativeId`). Returns:
    ```js
    {
      installments: [
        { number: 1, name: "Title Theme", ref: { providerId: SOURCE_PROVIDER, type: "track", nativeId: "slug/..." } }
      ],
      choices: { quality: [{ id: "mp3", label: "MP3" }, { id: "flac", label: "FLAC" }] }
    }
    ```
  - For album nativeId → all track installments (with real track numbers). For track nativeId → single installment (`number: 1`) for that track. For `{}` → `{ installments: [], choices: { quality: [...] } }` (fast, no network, no throw).
  - **Note the distinction**: `source.list` `choices.quality` is an array of `{ id, label }` descriptors, while a `Source` object's `choices.quality` is a **string** format id (`"mp3"`/`"flac"`).
- `source.find(context, ref)`:
  - Input is direct `ref` (`ref.type`, `ref.nativeId`).
  - Returns `{ items: Source[], state: "complete" }` (or `{ items: [], state: "missing" }` for non-track refs or tracks with no streams).
  - Each `Source` in `find` is a lightweight descriptor **without `handle`**:
    ```js
    {
      id: "mp3",                              // format id — passed back by Caye as input.sourceId on resolve
      container: "mp3",
      capabilities: ["audio"],
      origin: "http",
      expiresAt: "<RFC3339 now+15min>",       // futureIso(15) — minutes!
      tracks: [{ id: "audio", kind: "audio", language: "und", codec: "mp3", label: "MP3" }],
      ranges: [],
      choices: { quality: "mp3" }
    }
    ```
  - Return one `Source` per available format (preferred first, e.g. FLAC + MP3) so Caye can offer quality choices.
- `source.resolve(context, input)`:
  - Reads track nativeId from **`input.ref.nativeId`** and requested format from **`input.sourceId`** (`"flac"`/`"mp3"` — falls back to `preferredFormat(context)` if `sourceId` is something else).
  - Open handle: `await caye.http({ url: chosenCdnUrl, mode: "handle", timeoutMs: 30000 })` (**no custom headers**).
  - Return:
    ```js
    {
      id: String(input.sourceId || wantFormat),   // MUST equal source.find's Source.id (asserted by tests)
      container: actualFormat,                    // "flac" or "mp3" derived from actual chosen URL
      capabilities: ["audio"],
      origin: "http",
      expiresAt: expIso,                          // handle.expiresAt (capped at now+23h, or now+30m if missing/near-past)
      tracks: [{ id: "audio", kind: "audio", language: "und", codec: actualFormat, label: "MP3" }],
      ranges: [],
      choices: { quality: actualFormat },         // set to ACTUAL format if FLAC fell back to MP3
      handle: res.handle,
      size: Math.round(size)                      // only when positive finite
    }
    ```
  - `expIso` exact rule: use `res.handle.expiresAt` verbatim when `Date.parse` succeeds and `> Date.now() + 1000`, capped at `new Date(Date.now() + 23*3600*1000).toISOString()` if beyond 23h; use `futureIso(30)` (now+30 min) when missing/invalid/past. Always `> Date.now()` and `<= handle.expiresAt`.
  - Handle fallback from FLAC to MP3 gracefully (`streams[want] || streams.mp3 || streams.flac`) and always report `container` / `choices.quality` / `tracks[0].codec` matching the URL you actually opened — never claim `flac` on an `.mp3` handle.
  - `{}` input (`!input.ref.nativeId`): probes `baseUrl(context) + "/"` via `mode: "handle"` (timeout 15000) and returns a `Source` around that handle so `package test` (`typed-contract`) passes. In your own offline Node `{}` tests, make sure the mock `caye.http` returns a synthetic handle for `mode: "handle"` (do not run `{}` `source.resolve` against live network — a homepage HEAD probe can 403).

### 4.4 Downloads (`acquisition`) methods

- `manifest.json` requirements for `type: "acquisition"` provider:
  - `"methods": ["acquisition.find", "acquisition.resolve"]` (match manifest declarations)
  - `"connectionScopes": ["server"]` — mandatory
  - `"smartFilters": ["text", "best"]` — enables free-text download search and best-match filters
  - `"kinds": ["caye.music:album", "caye.music:track"]` (or whatever library kinds you support)
  - Do **not** put `accepts` on the provider unless implementing `acquisition.submit` (URL submission).
- `acquisition.find(context, query)`:
  - `query` may contain `{ itemId, text, limit, filters, ... }`. Note Caye's download UI may pass library targets via `query.itemId` (or `query.itemIds`/`ref` depending on surface — support `itemId` as ours does, and tolerate empty `{}` by returning `{ items: [], state: "complete" }` quickly).
  - `library.read` permission is needed to call `caye.request("getItem", { path: { itemId } })` to find what album/track that library item represents and its KHInsider `Ref` (`item.links[].ref`) and parent (`item.parentId`).
  - Return `{ items: DownloadOption[], state: "complete" | "partial" }`.
- `DownloadOption` shape (`kind: "direct"`):

```js
{
  id: "<optionId>",                 // <= 200 chars; echoed back in resolve
  name: "01 - Title Theme [MP3]",
  kind: "direct",
  uri: "https://nu.vgmtreasurechest.com/.../01%20-%20Title%20Theme.mp3",
  files: [
    { id: "0", name: "01 - Title Theme.mp3", path: "Album Folder/01 - Title Theme.mp3", size: 4917821, itemIds: ["..."] }
  ],
  size: 4917821,                    // optional; include only if positive finite integer
  facts: [],
  availability: "available",
  eligible: true,
  reasons: [],
  confirmed: true,                  // false for unconfirmed text search results, true at resolve
  best: true,
  group: "album-slug",              // groups tracks of one album together in download UI
  pageUrl: "https://downloads.khinsider.com/game-soundtracks/album/slug/..."
}
```

  - **`confirmed` semantics**: `confirmed: true` tells Caye's download UI this option is an exact/verified match. In this plugin `confirmed` is `true` for library-linked KHInsider refs (`itemId` resolving to an exact track ref or an album ref, or orphan parent album match with top score ≥ 0.85), and `false` for speculative plain-text searches (including plain-text album searches, which also set `confirmed: false` in `find`). `acquisition.resolve` sets `confirmed: true` and `best: true` once Caye resolves the chosen option.
  - `best` is not "every track is best": `tracksToDirectOptions` sets `best: true` only on the first option (`j === 0`) of each group, and `singleTrackOptions` sets `best: true` only on the preferred-format option.
  - **`id` and `optionId`**: Caye passes `input.optionId` (from `find`'s `id`) into `acquisition.resolve`. Echo it back as `id` (`input.optionId` when ≤ 200 chars).
- `acquisition.resolve(context, input)`:
  - Re-fetch fresh stream URLs (`resolveTrackStreams`) so download links are current.
  - Return the full `DownloadOption` with `confirmed: true`, `id: input.optionId` (for normal lengths), fresh `uri`, `files`, `size`.
  - For `{}` (`!input.optionId`), return a schema-valid placeholder `DownloadOption` (`id: "mp3:unknown"`, `uri: baseUrl + "/"`) with zero network calls so `typed-contract` never fails on it.

### 4.5 Tools provider (`action.run`)

For health/diagnostic actions (outside `connectionGroup`), registered under `action: { run }`:
- Input has `actionId` (`v.khinsiderplugin:check`).
- Returns a top-level `Value` envelope, e.g. `{ kind: "text", text: "Connected to KHInsider (N sample albums)." }` (or `{ kind: "text", text: "Unknown action." }`).
- If probing fails, either catch and report status text or throw `{ code: "unavailable" }` — our action throws `unavailable` if sample search returns 0 items.

## 5. Calling the Caye host API (`caye.request`)

Plugins use `caye.request(method, payload)` for host RPCs such as `library.read`:

```js
var raw = await caye.request("getItem", { path: { itemId: itemId } });
var item = (raw && raw.item) ? raw.item : raw;
```

Shapes observed / handled defensively:
- `getItem` may be wrapped as `{ item: {...} }` or return the item directly → unwrap both.
- Some host builds accept `{ path: { itemId } }`, others `{ itemId }` → try `{ path: { itemId } }` first, catch and retry `{ itemId }`, catch and return `null` on failure.
- Library item structure:
  - Title in `item.name` or `item.title` (or `fields` key ending `:title`).
  - Kind in `item.kindId` (`caye.music:track`, `caye.music:album`).
  - Linked plugin refs in `item.links` (`[{ providerId, ref: { providerId, type, nativeId } }]`, or refs directly), `item.refs`, `item.providerRefs`, or `item.ref` — search all of them for your plugin's `providerId` prefix (`v.khinsiderplugin`) instead of assuming one exact location.
  - Parent link in `item.parentId` (string) → fetch parent via another `getItem` to learn album title/nativeId.
  - `item.fields` may be a **map** `{ "caye.music:year": { kind: "number", number: 1998 } }` OR an **array** `[{ field: "caye.music:year", value: { kind: "number", number: 1998 } }]` — support both (`fieldEntries` + `valueText`/`valueNumber`).
- Always wrap `caye.request` in `try/catch` and degrade to text search when permission is denied or item is absent. Downloads from plain `text` must keep working even if `library.read` was denied.

## 6. Tooling: running `caye.exe` from WSL (`scripts/caye_cli.py`)

### Why raw `caye.exe` produces no stdout

`C:\Program Files\Caye Alpha\resources\binaries\caye.exe` is compiled as a **Windows GUI-subsystem** executable (`w64` GUI subsystem) that writes CLI output with `WriteConsoleW` to `CONOUT$`. In PowerShell/CMD it appears on screen, but `subprocess.run(..., capture_output=True)` pipes get `""` and rc `0` — making it look like commands output nothing.

`scripts/caye_cli.py` solves this cleanly:
- On Windows (`os.name == "nt"`): runs inside a hidden console (`AllocConsole`), launches `caye.exe` as a child inheriting that console, reads `CONOUT$` with `ReadConsoleOutputCharacterW` into a 30,000×5,000 screen buffer, and returns `{ rc, stdout, stderr, args }` via JSON on stdout. It never truncates stdout (unlike naive 120 KB console buffers) and writes no Temp result files.
- On WSL/Linux: finds Windows Python (`CAYE_WIN_PYTHON` or `/mnt/c/Users/*/AppData/Local/Python/pythoncore-*/python.exe`), re-invokes itself via Windows Python, converting `/mnt/d/...` arguments for `--dir`, `--out`, `--file`, `--key` to `D:\...` so `caye.exe` sees valid Windows paths.

Usage from WSL:

```bash
# Contract tests (stubs HTTP 200 empty body and handles!)
python3 scripts/caye_cli.py --timeout=60 package test --dir khinsider --limit 10s --verbose

# Live HTTP invoke (uses real network; handle responses are buffered by CLI to measure size)
python3 scripts/caye_cli.py --timeout=120 package invoke --dir khinsider \
  --method catalog.find --input '{"q":"zelda ocarina","limit":5}' --live-http --verbose

# With state file outside plugin dir (keeps .caye-state.json clean)
python3 scripts/caye_cli.py --timeout=120 package invoke --dir khinsider \
  --method source.resolve --input '{"nativeId":"slug/01%2520-song.mp3","type":"track","sourceId":"mp3"}' \
  --live-http --state /tmp/caye-khi-state.json
```

From Python:

```python
from scripts.caye_cli import run_caye
res = run_caye(["package", "test", "--dir", "khinsider", "--limit", "10s", "--verbose"], timeout=60)
assert res["rc"] == 0, res
```

Environment overrides:
- `CAYE_BIN` — custom path to `caye.exe`.
- `CAYE_WIN_PYTHON` — custom path to Windows `python.exe` when running under WSL.

Never kill the user's running Caye processes (`Caye Alpha` GUI, `caye.exe -installation desktop`, or `__plugin` worker processes) while testing CLI commands. `package invoke` and `package test` spawn isolated CLI plugin hosts and do not disturb the desktop app. Note also that WSL2's network namespace cannot directly `curl` `127.0.0.1:24120` (the Windows desktop Caye server) — use Windows Python/curl or `caye.exe` CLI instead.

## 7. Testing strategy (three layers)

### Layer 1: Offline Node VM harness (`node tests/khinsider.test.js`)

Loads `khinsider/backend.js` into a `vm.createContext` sandbox with a mock `caye` object (`register`, `http`, in-memory `cache` Map storing `{ kind: "text", text }`, `sleep`, throwing `html.parse`, mocked `request("getItem", ...)` for album/track/orphan-track fixtures).

Why mock `mode: "handle"` in offline tests? `package test` stubs handles itself, but if you run contract probes against live network, `source.resolve({}, ...)` would try to open a bogus handle URL and fail with a 403 `handle HEAD`. Keeping `{}` contract probes permanently on canned offline mocks guarantees they never touch the network.

What it checks offline (runs in < 100 ms, zero network):
- Parser fixtures (`tests/fixtures/album.html`, `track.html`): `parsePlayerTracks` (24 tracks with CDN `file` URLs), `parseAlbumMeta` (metadata, `%2520` track `nativeId`, track fields), `parseTrackPageStreams` (MP3 + FLAC links and sizes).
- ID equivalence (`sameTrackId` across `%2520`/`%20`/space forms), `cleanFormatWords`, `songPhraseCandidates` ordering and caps.
- `phraseTrackScore` exact/substring/reverse/partial tiers and pre-normalization requirement; `scoreTracksByPhrase` 120 KB minimum size filtering.
- All 10 provider methods with `{}` input returning valid shapes (`items` arrays, `fields` map, `choices.quality`, `action.run` handled separately or via health mock).
- Verify `caye.html.parse` is never called.

### Layer 2: Caye `typed-contract` (`package test`)

```bash
python3 scripts/caye_cli.py --timeout=60 package test --dir khinsider --limit 10s --verbose
```

Runs `caye.exe`'s own JSON-schema/contract validator against `manifest.json` and invokes **every declared method with `{}`** (12 method probes + action) with stubbed `caye.http` (`200` empty body, and stubbed handle response ~351 bytes). Must print `PASS typed-contract` and `rc: 0` before every release. `release.py` runs this automatically.

### Layer 3: Live integration (`node tests/khinsider.test.js --live` or real Caye)

`--live` switches the Node harness HTTP mock to real `curl` subprocess requests (and `curl -I` HEAD for `mode: "handle"` so tests never download entire FLACs to disk). It exercises:
- Real `catalog.find`, pagination cursor non-overlap, `catalog.read` with children, `catalog.browse` on all 3 feeds, and forced mirror-outage fallback (`failMirrorFlag` makes `khinsider.squid.wtf` throw so you prove primary/fallback HTML paths work).
- Real `source.search`/`read`/`list`/`find`/`resolve` (MP3 and FLAC — verifies `id` echo, `container`/`choices.quality`, `expiresAt <= handle.expiresAt`, no `handle` at `find`).
- Real `acquisition.find` + `resolve` for album text, tricky track text queries (`"Title Theme Ocarina of Time"`, `"Great Fairy Fountain"`, `"Song of Time"`), orphan `itemId` lookup, library album `itemId` cap, FLAC preference on album, track `itemId` lookup.

For changes that depend on real host wiring (`caye.cache` persistence across calls, `library.read` against real library items, real download manager queueing and `confirmed` UX, audio player handle streaming), also test inside the live Caye UI:
1. Pack a signed zip (`python3 scripts/release.py --dry-run` builds `dist/<id>-<version>.caye.zip` without publishing).
2. In Caye, either install the local `.zip` manually or install from the repository, then test:
   - Catalog search, browse feeds, opening an album, checking track list and cover art.
   - Playing tracks with connection `format` set to both `mp3` and `flac` (and a track without FLAC confirming MP3 fallback plays cleanly).
   - Downloading from the library via item context (`itemId` flow) and verifying `confirmed` behavior and download completion in Caye's Downloads manager.
   - Plain-text download search and checking file naming/folder layout on disk.
   - Running `"Check KHInsider connection"` action from Tools.

### HTTP fixture recording (`--record` / `--replay`)

`caye package test` and `package invoke` support `--record <file>` and `--replay <file>` flags for deterministic HTTP replay in Caye's runner. Project convention is to use the Node VM harness with `tests/fixtures/` for fast offline unit tests plus `package test` (`typed-contract`) for schema validation, keeping recorded network payloads out of the package directory.

## 8. Dev links vs repository installs

### Development links (`package dev`)

`caye package dev` (with optional `--once`, `--json`, `--live-http`) creates a development link on the desktop Caye server and pushes builds into it.
- Each link gets a token (`CAYE_DEV_TOKEN`) — **never commit or print tokens**.
- Dev links override the installed build on that Caye server. Creating a dev link can trigger an admin permission approval prompt if `permissions` changed.
- Caye's **Plugins → Development** screen only has **Connect** and **Revoke** buttons — there is no Delete button for dev links in the UI.
- **Revoking** a dev link switches Caye back to the installed (repository or zip) version and keeps builds/logs on disk while killing the token. The link's row remains visible in history marked `Revoked` / `Ended <date>` — this is expected and harmless.
- After publishing to a repository, tell users to **Revoke** old dev links so they receive normal repository updates rather than a stale dev build.

### Installing from a repository

1. Publish a public GitHub repo with `index.json` at the default branch root (`main`).
2. In Caye: **Plugins → Repositories → Add repository**:
   - Address accepts `owner/repo` (`RukiV/caye-plugins`), `https://github.com/owner/repo`, or a direct `https://` URL to `index.json`.
   - Caye expands `owner/repo` to `https://raw.githubusercontent.com/<owner>/<repo>/HEAD/index.json`.
   - Save and ensure the repository is enabled (`Use <name>` toggle — if all repositories are turned off, Caye won't list them).
3. Click **Browse repositories** → find the plugin → **Install** → approve permissions.
4. Alternatively install directly via **Plugins → Install a package from a .zip file or an HTTPS link** (`addFromFileOrLink`) by dropping `v.khinsiderplugin-<version>.caye.zip` or pasting its GitHub Release asset URL.

### Automatic updates

- Caye checks enabled repositories **on startup (after 2 minutes) and every 6 hours** (skipped in offline mode).
- It compares installed semver `version` against `releases[].version` in `index.json`.
- Downloaded archives are verified to match listing `pluginId`, `version`, and `digest` (`"sha256:..."` as returned by `package share` works directly).
- Users can toggle **Automatic updates** per installed plugin. Even with auto-update enabled, updates pause for manual review if `publisher` or signer key changed, `permissions` widened, `triggers` were added, trusted UI code added, or `kinds`/`facets` changed incompatibly.
- Updates from an **unsigned** build to a **signed** build prompt a one-time signer review (expected when moving from a hand-packed zip to the signed repository).
- Once a release is signed by key K1 and `publisher` is `"V's Extentions"`, subsequent releases signed with the **same** K1 and unchanged `publisher` and unchanged `permissions` auto-update seamlessly.

## 9. Signing packages with Ed25519

`caye package pack --key <keyfile>` produces `signature.json` inside the zip:
- `publisher` (from `manifest.json`)
- `key` (base64 Ed25519 public key)
- `signature` over canonical `{ id, publisher, version, digest }` using the package's SHA-256 content digest.

`caye package pack --key` accepts four key file formats:
1. Hex-encoded 32-byte seed (recommended — a 64-char hex string in `release.hex`)
2. Hex-encoded 64-byte private key
3. Base64-encoded 32-byte seed or 64-byte key
4. Raw binary 32-byte seed or 64-byte private key file

Generate the 32-byte hex seed once:

```bash
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > /mnt/c/Users/v/.caye-keys/release.hex
chmod 600 /mnt/c/Users/v/.caye-keys/release.hex   # best-effort (DrvFS permissions are advisory)
```

Rules:
- Store the key **outside the repo and outside any plugin folder** (`C:\Users\v\.caye-keys\release.hex`). Even though `pack` ignores unknown files, a key inside `assets/` or `sources/` could be bundled, and a key in the repo could be committed by mistake. Keep `.gitignore` blocking `*.hex`, `*.pem`, `keys/`.
- Use **one shared release key** across all `V's Extentions` plugins so administrators learn one signer identity.
- Keep an offline backup of `release.hex`. If lost, every user gets a `signerChanged` manual review prompt on their next update.

## 10. Publishing a multi-plugin repository

### `index.json` schema

Published at the default branch root, fetched via raw GitHub HTTPS:

```json
{
  "publisher": "V's Extentions",
  "releases": [
    {
      "pluginId": "v.khinsiderplugin",
      "name": "KHInsider Soundtracks",
      "version": "0.2.2",
      "url": "https://github.com/RukiV/caye-plugins/releases/download/v.khinsiderplugin-0.2.2/v.khinsiderplugin-0.2.2.caye.zip",
      "digest": "sha256:...",
      "publisher": "V's Extentions",
      "sdk": "^1.0.0",
      "description": "Search, stream and download video game soundtracks in MP3 and FLAC from downloads.khinsider.com.",
      "notes": "Initial release by V's Extentions.",
      "tags": ["music", "soundtracks", "vgm"],
      "capabilities": ["metadata", "source", "tool"],
      "icon": "https://raw.githubusercontent.com/RukiV/caye-plugins/main/icons/v.khinsiderplugin.svg"
    }
  ]
}
```

Rules:
- Top-level `"publisher"` must **never** change after the repository is created. If a later fetch returns a different `publisher` (or Caye gets an HTTP error fetching the listing), Caye marks the repository **`stale`** until it matches again. Keep `manifest.json` `publisher` equal to top-level `index.json` `publisher` so package identity matches the repository identity.
- `publisher` is a display name (spaces and apostrophes are accepted by `caye package pack` and `share`), but treat it as immutable once published.
- `releases` contains **only the latest version** of each `pluginId` (keyed/deduped by `pluginId` — replace existing entry with same `pluginId`, preserve entries for other plugins in sorted/consistent order). Older versions remain downloadable on GitHub Releases but are not listed in `index.json`.
- `digest` and `url` come from `caye package share --file <zip> --url <release-asset-url>` output. Verified on this project: `share`'s `digest` (`"sha256:..."`) equals both `pack`'s `Digest` line and the **raw `.zip` file SHA-256** (`hashlib.sha256(zip_bytes).hexdigest()`), because `pack` produces a deterministic archive. `release.py` still takes `digest` from `share` (single source of truth) and cross-checks it against the zip file SHA-256 and `pack`'s `Digest` line, plus `share.signature === "valid"`.
- Signed zip contents (`pack --key`): `['LICENSE', 'backend.js', 'manifest.json', 'signature.json']`. `signature.json` has `publisher`, `key` (base64 32-byte public key, 44 chars), and `signature` (base64 64-byte signature, 88 chars). `share` prints pure JSON on stdout (`json.loads(stdout)` works) whereas `pack` and `test` print human-readable lines (parse `"Digest:"` / check `"PASS"` and `rc == 0`).

### `caye package share`

`caye package share --file <zip> --url <https-url>` prints JSON metadata and **does not upload files**:

```bash
python3 scripts/caye_cli.py --timeout=60 package share \
  --file "$PWD/dist/v.khinsiderplugin-0.2.2.caye.zip" \
  --url 'https://github.com/RukiV/caye-plugins/releases/download/v.khinsiderplugin-0.2.2/v.khinsiderplugin-0.2.2.caye.zip'
```

Output `downloadUrl` echoes `--url`, so pass the **exact final GitHub Release asset URL** (not a local path or temporary URL). Pass `--notes` or `manifest.releaseNotes` so `share` includes release notes (release notes also read from `manifest.releaseNotes` — set both consistently via `release.py`).

### Release pipeline (`scripts/release.py`)

Run from repo root in WSL (so `git` and `gh` are on PATH and authenticated as `RukiV`; `release.py` calls `caye.exe` through `scripts/caye_cli.py` which handles Windows execution):

```bash
# Dry run: test, signed pack into dist/, share, write index.json locally — no git or GitHub changes
python3 scripts/release.py --plugin khinsider --dry-run

# Real release: bumps nothing automatically — version comes from manifest.json (bump it first!)
python3 scripts/release.py --plugin khinsider
```

What `release.py` does:
1. Reads `<dir>/manifest.json`; validates `publisher == "V's Extentions"`, checks `version` is valid semver and (for non-dry-run existing tags) not already released with different bytes.
2. Runs `package test --limit 10s` (fails fast if `typed-contract` fails).
3. Ensures `<pluginDir>/.caye-state.json` is `{}` or absent.
4. Packs signed zip into `dist/<pluginId>-<version>.caye.zip` using `--key C:\Users\v\.caye-keys\release.hex` (auto-creates key if missing and prints its public path + backup reminder).
5. Runs `package share` with final release URL to obtain authoritative `digest` and metadata, verifies `signature.json` inside zip, and updates `index.json` (preserving top-level `publisher` and other plugins' entries).
6. With `--dry-run`: copies zip to workspace root (`v.khinsiderplugin-0.2.2.caye.zip`) and stops before touching git or GitHub.
7. Otherwise:
   - Initializes git repo if needed (`git init -b main`), sets repo-local `core.fileMode false` (Windows DrvFS marks every file executable `777` — without this every commit shows mode changes) and `credential.helper` `!gh auth git-credential` (uses WSL `gh` auth over HTTPS without changing global git config), adds `origin` if missing, and creates the GitHub repo (`gh repo create RukiV/caye-plugins --public`) if it does not exist yet.
   - Stages explicit allow-listed paths only (`index.json`, `.gitignore`, `README.md`, `docs`, `icons`, `scripts`, `tests`, `<pluginDir>/manifest.json`, `<pluginDir>/backend.js`, `<pluginDir>/LICENSE`, `<pluginDir>/assets`) and hard-blocks local notes, `.caye-state.json`, `*.hex`, `*.zip`, and `dist/` from being staged — never `git add .` on a folder with secrets or local scratch files.
   - Commits if there are changes and pushes `main` to `origin` before creating the tag so the tag points at committed source.
   - Creates tag `<pluginId>-<version>` and GitHub Release with `gh release create <tag> dist/<asset> --repo RukiV/caye-plugins --title "<name> <version>" --notes "<releaseNotes>"` (refuses to overwrite an existing tag with a different digest).
   - Re-verifies published `index.json` (`publisher`, `version`, `url`, `digest`) and downloads the release asset to confirm its SHA-256 and `signature.json`.

### Adding future plugins to this repo

1. Create `<name>/` with `manifest.json` (`id` lowercase dot-separated, unique, not starting with `caye.`, `publisher: "V's Extentions"`, `sdk: "^1.0.0"`, MIT `LICENSE`), `backend.js`.
2. Add `icons/<newPluginId>.svg`, tests under `tests/`, and a `PLUGINS` entry in `scripts/release.py` (`dir`, `tags`, `capabilities`).
3. Release with `python3 scripts/release.py --plugin <name>` — it uses the same `release.hex` signer, adds (not replaces) the entry in `index.json`, and tags `<newPluginId>-<version>`.

## 11. Gotchas checklist

- `package invoke --live-http` **downloads handle bodies locally** to report `size` — a single FLAC `source.resolve` invoke can download 20+ MB and take several seconds. Don't loop it over albums; use `tests/khinsider.test.js --live` (HEAD-based handles) for bulk stream tests.
- Windows DrvFS (`/mnt/d/...`) reports `0777` permissions on all files → always set `git config core.fileMode false` in repos on `/mnt/*` and review `git diff --stat` before committing.
- WSL `gh` auth is not visible to Windows Python (`gh` isn't installed on Windows PATH) → run `git`/`gh` from WSL and only `caye.exe` from Windows Python (via `scripts/caye_cli.py`).
- `caye.cache.get` throws on missing keys → always wrap in `try/catch` or helpers.
- `context.config` vs `context.shared` → shared `connectionGroup` settings can arrive under either key depending on caller; always check `context.config?.k || context.shared?.k`.
- FLAC `Content-Type` is often `application/octet-stream` → never pick container from MIME.
- Never include `%` double-decoded strings inconsistently in `nativeId` — preserve the exact string from page hrefs (`%2520`) and compare with `sameTrackId`.
- `.gitignore` does not untrack already-tracked files — before first commit, verify `git status --porcelain` contains no keys, `.caye-state.json`, `PLAN.md`, zips, or `~` directory entries.
