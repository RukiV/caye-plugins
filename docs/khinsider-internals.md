# KHInsider Internals and Search Engineering

This document records how `khinsider/backend.js` talks to KHInsider, how track stream URLs are extracted, and why search and download ranking behave the way they do. Every rule here came from live testing and specific failure modes.

## 1. Hosts and endpoints

| Host | Role | Used by |
| --- | --- | --- |
| `https://downloads.khinsider.com` (`DEFAULT_BASE`, configurable via `siteUrl`) | Primary HTML pages: search, album pages, track subpages | `catalog.find` (primary), `catalog.browse` (fallback), `catalog.read`, `source.search` (primary), `source.list`, `resolveTrackStreams` |
| `https://nu.vgmtreasurechest.com` (also other `*.vgmtreasurechest.com` hosts) | Audio CDN (`/soundtracks/<slug>/<hash>/<file>`) and cover art | `source.resolve` (`mode: "handle"`), `acquisition` direct `uri`, `headContentLength` |
| `https://khinsider.squid.wtf` (`MIRROR_BASE`) | Community mirror exposing a JSON API over a KHInsider database copy | `catalog.find` (fallback), `source.search` (fallback), `catalog.browse` (primary) |

CDN and mirror URLs are hard-coded where the site's own player/CDN points to them, while the HTML origin comes from `baseUrl(context)` (`context.config.siteUrl || context.shared.siteUrl || DEFAULT_BASE`).

## 2. Why CDN audio URLs cannot be constructed

An album `nativeId` is the slug (`legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd`). A track `nativeId` is extracted from `/game-soundtracks/album/<slug>/<filePart>` links in the `#songlist` table:

```
legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd/01%2520-%2520Title%2520Theme.mp3
```

Notice two things:

1. It is a **track subpage path**, not an audio file URL. Fetching it returns HTML.
2. It is **double-encoded** (`%2520` for space). The CDN audio file URL has single encoding (`%20`) **and an unpredictable hash directory** (`zspwpjbg`) that does not appear anywhere in `nativeId`:

```
https://nu.vgmtreasurechest.com/soundtracks/legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd/zspwpjbg/01%20-%20Title%20Theme.mp3
```

Therefore audio URLs come from one of two sources:

1. **Unpacked player playlist on the album page** (`parsePlayerTracks`) — fast: one album page fetch yields direct MP3 URLs for every track. Used for album metadata and bulk scoring (`tracks[i].mp3Url`).
2. **Track subpage `<p class="song-format">` links** (`parseTrackPageStreams`) — slower (1 page per track, cached 6h), but lists **both MP3 and FLAC** links with size labels explicitly and is used by `resolveTrackStreams` for precise downloads and stream handles.

For a known `mp3Url`, a candidate FLAC URL is also formed on the CDN by replacing `.mp3` with `.flac` and verified by HTTP `HEAD` (`batchCheckFlac`). Never assume `.flac` exists on CDN without the HEAD check.

## 3. Unpacking the player playlist without `eval`

Goja does not allow `eval` or `new Function`, and `backend.js` never executes site JavaScript. KHInsider embeds its player config inside a Dean Edwards packer block:

```js
eval(function(p,a,c,k,e,d){ ... }('<packed>', 62, <count>, '<dict0>|<dict1>|...'.split('|'), 0, {}))
```

`parsePlayerTracks(html)` unpacks it purely with strings and `JSON.parse`:

1. **Regex match** (no dynamic regex flags):
   ```js
   /eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('((?:[^'\\]|\\.)*)',(\d+),(\d+),'((?:[^'\\]|\\.)*)'\.split\('\|'\)\s*,\s*0,\s*\{\}\)\)/
   ```
   - `m[1]` — packed payload string (contains `\xNN` escapes)
   - `m[2]` — radix `a` (typically `62`)
   - `m[3]` — dictionary count `c`
   - `m[4]` — pipe-separated dictionary words
2. **String unescaping**: `unescapeJsString` handles `\n`, `\r`, `\t`, `\xNN`, `\uNNNN`, and generic backslash escapes (`\|`, `\'`, `\\`). This runs **only on literal characters**, never on code.
3. **Dictionary build**: for `i` in `0..count-1`, compute `key = packerKey(i, base)` (the base-`base` representation of `i` using alphanumeric digits `0-9a-zA-Z`). `dict[key] = parts[i]` when `parts[i]` is non-empty.
4. **Token substitution**: `code = unescapeJsString(m[1]).replace(/\b[0-9A-Za-z]+\b/g, w => dict[w] || w)`.
5. **Bracket-matched array extraction**: find `tracks=` then the next `[`. Scan forward tracking `depth` (`[`/`]`), current `quote` (`'` or `"`), and backslash `esc` so brackets inside strings do not affect depth. Stop when depth returns to `0`.
6. **Safe JSON parse**: `stripJsonTrailingCommas` removes `,` immediately before `]` or `}` (outside strings), then `JSON.parse` parses the slice. If anything is malformed, return `[]` rather than throwing.
7. **Filter**: keep only rows whose `file` is a string containing `vgmtreasurechest.com/`.

Unpacked player track row shape (measured on live fixture):

```json
{
  "track": 1,
  "name": "Title Theme",
  "length": "2:50",
  "songid": "1137109",
  "file": "nu.vgmtreasurechest.com/soundtracks/legend-of-zelda-the-ocarina-of-time-zelda-collectible-cd/zspwpjbg/01%20-%20Title%20Theme.mp3"
}
```

`file` has no scheme; `parseAlbumMeta` prefixes `https://` and validates `vgmtreasurechest.com/`.

## 4. Parsing HTML pages

All parsing uses regex helpers (`extractCells`, `findCell`, `stripToLines`, `decodeEntities`, `cleanText`). `caye.html.parse` is **never** used (sandbox parsers choke on KHInsider's malformed HTML with stray `</td>` and unescaped `&`).

### 4.1 Search rows (`parseSearchRows(html, finalUrl, base)`)

- **Redirect handling first**: KHInsider 302-redirects an exact album title search straight to `/game-soundtracks/album/<slug>`. `getPage` returns `finalUrl` (`res.url`); if `slugFromUrl(finalUrl)` yields a non-slash slug, parse that page with `parseAlbumMeta` and return a single-row result `{ rows: [{ slug, name, type, year }], total: 1 }`.
- Otherwise match `<table class="... albumList ...">...</table>`.
- Total count from `Found ([\d,]+) (?:matching albums?|albums matching song names?)` (commas stripped).
- Iterate `<tr>` elements (skip rows with `<th>`). Within `extractCells`, find the first cell with an album link (`findAlbumLink` → `/game-soundtracks/album/<slug>`), and **deduplicate by `slug` in a `seen` map**.
  - Why dedupe matters: on `type=song`, album links appear twice in each `<tr>`, and scanning `<a>` tags instead of `<tr>` rows double-counts albums.
- Extract `year` from a cell matching `^(?:19|20)\d{2}$` and `type` from `gamerip|soundtrack|single|arrangement|remix|compilation|inspired by...`.

### 4.2 Album pages (`parseAlbumMeta(html, slug, base)`)

Returns:

```js
{
  slug, title, year, fileCount, platforms, albumType, catalogNumber,
  developer, publisher, dateAdded, uploader, totalFilesize,
  description, summary, cover,
  tracks: [{
    nativeId, name, number, duration, durationSeconds, disc, songId, mp3Url, mp3Size
  }]
}
```

How fields are extracted:

- **Title**: first `<h2>`.
- **Metadata block**: text between `<h2>` and `id="songlist"` flattened by `stripToLines`, then matched by label prefixes:
  - `Year:\s*((?:19|20)\d{2})`, `Platforms:`, `Album type:`, `Developed by:`, `Published by:`, `Number of Files:\s*([\d,]+)`, `Catalog Number`, `Date Added`, `Uploaded by`, `Total Filesize`.
- **Cover**: `.albumImage` container `<a href>` or `<img src>` (fallback `<meta property="og:image">`), resolved against `base`, with `/thumbs/` replaced by `/` for full-resolution art.
- **Description**: between `<h2>Description</h2>` and next `<h2>` or `#songlist`, line-joined with `\n\n`.
- **Player playlist lookup**: `parsePlayerTracks` rows indexed by `songid`. Per `#songlist` `<tr>`:
  - Skip rows containing `songlist_header`.
  - Single-cell `Disc <n>` / `Disk <n>` rows advance `currentDisc`.
  - Track link from cell with class `album-track-title` (fallback: any `<a>` href matching `/game-soundtracks/album/<slug>/<file>`), deduped by `nativeId`.
  - `songid` from `songid="(\d+)"` attribute → match unpacked `playlist` entry (`bySongId[sid]`, falling back to positional `playlist[tracks.length]`).
  - `number` and `disc` from `album-track-number` cell (`1` or `1-01` style; supports disc-prefixed `1-1` when disc ≤ 20 and separator `-`), fallback `pl.track` or row index.
  - `duration` from `album-track-duration` cell (`M:SS` or `H:MM:SS`), fallback `pl.length`; `durationSeconds` via `parseDurationSeconds`.
  - `mp3Url` from `pl.file` (`https://` prefix + `cleanHttpUrl` + host check).
  - `mp3Size` from `album-track-size` cell via `parseSizeBytes`.
  - `name` prefers `pl.name` (clean player title) over link label, then decoded filename.

`mp3Size` is an **approximation**: `parseSizeBytes` reads `"4.88 MB"` and multiplies by `1048576` (binary MiB on a decimal-rounded label). Track subpage `<p class="song-format">` sizes come from the same label format; when a size is missing, `acquisition.resolve` uses exact `Content-Length` from HEAD. Consequently `find` `size` and `resolve` `size` can differ by ~0.2% — never assert strict equality between them.

### 4.3 Track subpages (`parseTrackPageStreams(html, base)`)

- Title from `Song name: <b>...</b>`.
- Each `<p class="song-format">...</p>`: first `<a href>` resolved and cleaned; accepted only if host contains `vgmtreasurechest.com/` and path ends in `.mp3` or `.flac` (sets `out.mp3` or `out.flac` once, so first link of each format wins). Size parsed from stripped text of the `<p>` block.
- Fallback for MP3: `<audio src="...mp3">` if `<p class="song-format">` lacked an MP3 link.

### 4.4 ID comparison helpers

- `trackNativeId(refOrNativeId)` extracts `<slug>/<file>` from a full album-track URL or returns the nativeId without leading `/`.
- `albumSlug(id)` takes the part before the first `/`.
- `trackPageUrl(base, nativeId)` = `base + "/game-soundtracks/album/" + nativeId` with literal spaces replaced by `%20` (`%2520` sequences preserved).
- `sameTrackId(a, b)` compares `safeDecode` (up to 2 rounds of `decodeURIComponent`) of both strings so `%2520`, `%20`, and literal spaces all match.

## 5. HTTP transport, headers, caching, and errors

### 5.1 Headers

```js
HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Sec-Fetch-Dest": "document",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};
CDN_HEADERS = { "User-Agent": HEADERS["User-Agent"] };
```

- HTML pages on `downloads.khinsider.com` **require `HEADERS`**. Without `Sec-Fetch-Dest: document` and Chrome UA, KHInsider can answer `403`/`503` or a JS challenge page.
- `mode: "handle"` audio requests in `source.resolve` pass **no `headers`** — the CDN serves audio directly and extra browser navigation headers are unnecessary. `headContentLength` uses `CDN_HEADERS` on HEAD only.
- KHInsider currently serves `200` with these headers, so no interactive Cloudflare challenge flow is used.

### 5.2 `isChallenge(res, body)`

Checks `cf-mitigated` response header or body markers (`Just a moment...`, Cloudflare challenge scripts, DDoS-Guard markers). When detected, `getPage` treats it as transient **`unavailable`** (retrying once) — **never** throws `code: "challenge"`. In headless/server contexts a challenge prompt blocks background flows; `unavailable` lets Caye or the mirror fallback handle it cleanly.

### 5.3 `getPage(url, opts)` decision flow

Defaults: `timeoutMs = 11000`, `retries = 1` (so at most 2 attempts unless `retries: 0`).

1. Check `page:<url>` in `caye.cache`. If hit and `{body, finalUrl}` present, return it immediately (zero HTTP).
2. Loop `attempt = 0..retries`:
   - `await caye.http({ url, headers: HEADERS, timeoutMs })` inside `try/catch`.
   - Network throw: if `attempt < retries`, `pauseMs(1200)` and continue; otherwise throw `{ code: "unavailable", message: "KHInsider request failed." }`.
   - Break loop immediately (no retry) on status **429**, **404**, or **2xx**.
   - On **403**, **503**, or `isChallenge`: if `attempt < retries`, `pauseMs(1200 * (attempt + 1))` and continue; else fall through to error mapping.
3. Map status:
   - `429` → throw `{ code: "rate-limited", message: "KHInsider rate limit reached.", retry_after: parseInt(res.headers["retry-after"] || "60", 10) || 60 }`. `retry_after` is **integer seconds** (Caye's `ProviderError` contract).
   - `404` → throw `{ code: "not-found" }`.
   - Anything else non-2xx (403/503/challenge/5xx) → throw `{ code: "unavailable" }`.
4. On 2xx: cache `{ body: res.body, finalUrl: res.url || url }` under `page:<url>` with `CACHE_TTL = 900` (15 min) and return it.

`getJson` applies the same shape to `caye.http` JSON responses (parses `res.body` JSON, validates status).

### 5.4 Cache namespaces and TTLs

All `caye.cache` values use the `Value` envelope `{ kind: "text", text: JSON.stringify(value) }`. `cacheSetJson` skips writing when `text.length > 600000` (and `cacheGetJson` swallows `not_found`/parse errors, returning `null`).

| Key pattern | Content | TTL | Constant |
| --- | --- | --- | --- |
| `page:<url>` | `{ body, finalUrl }` HTML page | 900 s (15 min) | `CACHE_TTL` |
| `streams:<baseUrl>:<trackNativeId>` | `{ mp3: {url, size}, flac: {url, size} }` track subpage streams | 21600 s (6 h) | `STREAM_TTL` |
| `flacok:<flacCdnUrl>` | `{ ok, size }` FLAC HEAD availability | 86400 s (24 h) | literal `86400` |
| `optid:<optionId>` | `{ fmt, nativeId }` long optionId mapping | 604800 s (7 days, max allowed TTL) | literal `604800` |

`fetchAlbumMeta(context, slug)` caches its `parseAlbumMeta` result (so repeated `catalog.read` on an album's tracks within 15 minutes costs zero HTTP requests).

### 5.5 Mirror JSON API (`khinsider.squid.wtf`)

Endpoints used:

- `GET /api/search?q=<encodeURIComponent(q)>&sort=<name|year>&album_year=<year>` → album objects `{ title, url (or albumId/id), year, albumType, ... }`. Mapped by `squidAlbumItem` via `squidSlug` (slug from `url || albumId || id`), `year` → `caye.music:year`, `mapReleaseType(albumType)` → `caye.music:releaseType`, `equivalents: [sourceRefFor("album", slug)]`.
- `GET /api/browse?section=top100_newly_added|browse_all&page=<n>` → array or `{ items/results/... }` album objects.

**Primary vs fallback direction differs by method** (intentional — do not swap without testing):

| Method | Primary | Fallback |
| --- | --- | --- |
| `catalog.find` | HTML `/search?...&type=album` (`searchAlbumRows`, `retries: 0`, timeout 12s) | Mirror `GET /api/search` (runs on any HTML error, including 429 `rate-limited`) |
| `source.search` | HTML `/search?...&type=album` | Mirror `GET /api/search` |
| `catalog.browse` | Mirror `/api/browse` (`recent` → `top100_newly_added`; `soundtracks`/`gamerips` → `browse_all` filtered client-side by `albumType` via `mapReleaseType`) | HTML `/search?search=&type=album&page=N` |

`browse` `state` is `"complete"` for `recent` and `"partial"` for other feeds (since client-side type filtering on `browse_all` pages doesn't guarantee full coverage).

## 6. KHInsider search semantics (what the site actually does)

### 6.1 `type=album` (`/search?search=<q>&type=album`)

- **Strict AND-like matching on album titles**: `"zelda ocarina"` only matches album titles containing both words.
- Supports `sort=name` or `sort=year` and `album_year=<year>` (`FILTERS = ["year", "sort"]`).
- Returns **all matching rows on page 1 and ignores `page=`**.
  - Plugin pagination is **local offset slicing**: `searchAlbumRows` fetches page 1 (cached 15 min), parses/dedupes all rows, and slices `rows.slice(offset, offset + limit)` where `offset = parseInt(Query.cursor || "0", 10)`. `nextCursor = offset + limit < total ? String(offset + limit) : ""`.
- `sort` and `year` filters come from `Query.filters` (`Record<string, string[]>` → `firstFilter`).
- Exact album title searches 302 to the album page (`parseSearchRows` handles `finalUrl`).

### 6.2 `type=song` (`/search?search=<q>&type=song`)

This is the most misunderstood endpoint on KHInsider:

| Query form | What KHInsider does | Verdict |
| --- | --- | --- |
| Unquoted multi-word (`search=Title+Theme+Ocarina`) | **OR-matches words** on song titles (`Title` OR `Theme` OR `Ocarina`) and truncates to **2000 albums alphabetically** | Unusable for multi-word track search — popular words like "Theme" bury everything |
| Single pair of quotes around **entire phrase** (`search="Title Theme Ocarina"`) | **Exact phrase substring search** on track names, returns **full untruncated** list of albums containing a matching track | **Use this** — implemented as `'"' + phrase + '"'` |
| Quotes plus extra unquoted words (`search="Title Theme" Ocarina`) | Falls back to **OR** behavior and floods results with thousands of albums | Never do this — put context in local scoring, not in extra unquoted query words |

Important consequences:

1. `type=song` returns **album rows**, not track rows. To get tracks, you must open candidate album pages and score their track lists locally.
2. Because `type=song` is already an exact phrase filter on track names, any query longer than the actual song title (e.g. user typed `"Title Theme Ocarina of Time"` when the track is named `"Title Theme"`) would return **zero albums** if sent verbatim.
   - Solution: `songPhraseCandidates` generates up to 3 phrase candidates (full phrase + shorter fragments), each quoted independently (`'"' + p + '"'`) in up to 3 parallel searches, then **local scoring** merges candidates and uses album context + full-query `trackMatchScore` to rank the right tracks.

## 7. Scoring functions (exact formulas)

`normMatch(s)` lowercases, strips diacritics (`normalize("NFD").replace(/[\u0300-\u036f]/g, "")`), replaces non-alphanumeric runs with single spaces, and trims.

### 7.1 `phraseTrackScore(trackNorm, phraseRaw)`

**`trackNorm` must already be `normMatch(track.name)`** — passing raw mixed-case text breaks `trackNorm === qn` exact matching.

Let `qn = normMatch(phraseRaw)`:
- Empty `trackNorm` or `qn` → `0`
- `trackNorm === qn` → `1`
- `qn.length >= 3 && trackNorm.indexOf(qn) !== -1` → `0.95`
- `trackNorm.length >= 3 && qn.indexOf(trackNorm) !== -1` → `0.85`
- Otherwise content-token Dice overlap:
  - Remove `STOP_TOKENS = { of, the, a, an, in, on, to, for, and }` from both token lists → `uq`, `uc`.
  - Count tokens in `uq` that appear in `uc` (exact, or prefix match when token length ≥ 4) → `shared`.
  - Score = `2 * shared / (uq.length + uc.length)` (or `0` if denominator `0`).

Note: `"great fairy wars"` vs `"great fairy fountain"` shares `great`, `fairy` out of `3+3` non-stopword tokens → `4/6 ≈ 0.667`. That is why `0.6` is only a **per-album recall gate**, never a final selection threshold.

### 7.2 `matchScore(candidateNorm, queryRaw)`

Also expects `candidateNorm` normalized (`normMatch`):
- `candidateNorm === qn` → `1`.
- Count `qTokens` (all words of `qn`) that appear in `cTokens` (exact, or `cToken.indexOf(qt) !== -1` when `qt.length >= 4`). `score = hit / qTokens.length`.
- If `candidateNorm.indexOf(qn) !== -1`, `score = min(1, score + 0.2)`.
- If `candidateNorm` equals `qn` after stripping `the|of|a|in`, `score = max(score, 0.95)`.

### 7.3 `trackMatchScore(trackNorm, queryRaw)`

`trackNorm` is normalized track name; `base = matchScore(trackNorm, queryRaw)`, `qn = normMatch(queryRaw)`:
- If `qn` contains `trackNorm` (`trackNorm.length >= 3`): `base = max(base, trackNorm === qn ? 1 : 0.88)`. (Handles track `"Title Theme"` inside query `"Title Theme Ocarina of Time"` → `0.88`.)
- Token recall/precision hybrid over **all** `trackNorm` tokens (not stopword-filtered): for each track token count hit if some query token equals it or (`ct.length >= 4` and contains `ct`). `base = max(base, 0.65 * (hit/cTokens.length) + 0.35 * (hit/qTokens.length))`.

### 7.4 `albCtxScore(an, ctxText)`

```js
0.5 * matchScore(an, ctxText) + 0.5 * phraseTrackScore(an, ctxText)
```
where `an = normMatch(albumName)`. Blends bag-of-words album overlap with phrase/tier matching so album names that partially overlap context boost candidate ranking without dominating track phrase match.

### 7.5 `songPhraseCandidates(text)` (max 3 phrases)

1. `cleaned` = `cleanFormatWords` (removes standalone `mp3`/`flac` tokens) → `cleanMusicTitle` (strips bracketed format tags like `[MP3]`, normalizes `&` etc., **converts ASCII `" - "` to a space** via `.replace(/\s+-\s+/g, " ")`) → strip outer double quotes and trailing parenthesized tags `(Album Version)`, `(Original Mix)`, `(Radio Edit)`, `(Single Mix)`.
2. Phrase 0 (`push(cleaned)`): full cleaned text (length 2..150 required).
3. Dash tail (`push(dashParts[last])` with index 1): splits `cleaned` on `/\s+[-–—]\s+/`. Because `cleanMusicTitle` already removed ASCII `" - "`, this mainly triggers on en-dash `–` / em-dash `—` (e.g. `"Album – Song Name"` → tail `"Song Name"`).
4. Fallback word n-grams on `cleaned` split by spaces:
   - `≥ 4` words → `first 3 words`, then `first 2 words`.
   - `3` words → `last 2 words` (only if `words[0]` not in `STOP_TOKENS`) then `first 2 words`.
   - Each `push` dedupes by `normMatch` against already-pushed phrases and requires `2 <= candidate.length <= 150`.
5. Result capped at 3 phrases.

Examples:
- `songPhraseCandidates("Song of Time")` → `["Song of Time", "of time", "Song of"]`.
- `songPhraseCandidates("Title Theme Ocarina of Time mp3")` → `["Title Theme Ocarina of Time", "Title Theme Ocarina", "Title Theme"]` — phrase 2 `"Title Theme"` rescues the real track when phrase 0 is over-specified!
- `songPhraseCandidates("Artist – Song Name")` → `["Artist Song Name", "Song Name", "Artist Song"]`.

## 8. Download routing (`acquisitionFind`)

Inputs: `query` may contain `itemId` (library item id) and `text` (free text), plus `limit` (optional; `0`/absent means branch default). Connection `format` preference and the word `flac` in `text` select preferred format.

### 8.1 Resolving `itemId` via `library.read`

`resolveTargetInfo(context, itemId)` calls `getLibraryItem(itemId)`:
- `caye.request("getItem", { path: { itemId } })` (canonical RPC shape), fallback `caye.request("getItem", { itemId })` for host variants.
- Unwraps `raw.item` if nested; catches all errors (permission denied, item missing) and returns `null` gracefully — never throws `permission_denied` to Caye's download UI.
- Extracts `title` from `item.name || item.title` (fallback `:title` field), `kindId` from `item.kindId || item.kind`, and KHInsider `nativeId`/`type` via `khiNativeFromItem` (checks `item.links[].ref`, `item.refs`, `item.providerRefs`, `item.ref` for any ref whose `providerId` starts with `"v.khinsiderplugin"`).
- Fields reader `fieldEntries` supports `fields` as either a **map** (`{ key: Value }` or `{ key: primitive }` via `valueText`/`valueNumber`) or an **array** of `{ field, value }` (hosts differ!).
- If `item.parentId` exists, fetches parent via `getLibraryItem(parentId)` to get `albumTitle` and `albumNativeId` (parent ref with no `/`).

### 8.2 Exact `acquisitionFind` setup and branches

Setup at the top of `acquisitionFind(context, query)`:
- `text = query.text ? String(query.text).trim() : ""`.
- `limit = (query.limit && query.limit > 0) ? Math.min(Math.floor(query.limit), 200) : 0` (`0` means "use per-branch default", not "return zero items").
- `wantFlac = preferredFormat(context) === "flac" || /\bflac\b/i.test(text)` — explicitly writing `"flac"` in search text selects FLAC too! `fmtWant = wantFlac ? "flac" : "mp3"`.
- `info = await resolveTargetInfo(context, query.itemId)`; `nativeTarget = info.nativeId`; `isTrackTarget = info.type === "track" || info.kindId === TRACK_KIND || (nativeTarget && nativeTarget.indexOf("/") !== -1)`.

Branches run **in this exact priority order** (first match that returns exits `acquisitionFind`):

1. **Known track native ref** (`nativeTarget && isTrackTarget` and `tid = trackNativeId(nativeTarget)` non-empty):
   - `tOpts = await singleTrackOptions(context, tid, query, fmtWant, limit)`.
   - `singleTrackOptions` uses `resolveTrackStreams` (6h cache), tries formats in order `["flac","mp3"]` when `fmtWant === "flac"` else `["mp3","flac"]` filtered by `streams[fmt]` existence, `maxOut = limit > 0 ? min(limit, 2) : 2`.
   - Each option: `folder: ""` (so `files[0].path` is just the filename, no album folder), `name = sanitizeFileName(title + " [" + fmt.toUpperCase() + "]")`, `confirmed: true`, `best: i === 0`, `group: albumSlug(cleanId)`.
   - If `tOpts.length` → `{ items: tOpts, state: "complete" }`.
2. **Orphan track with known parent album** (`isTrackTarget && !nativeTarget && info.albumNativeId`):
   - Fetch parent `pMeta = fetchAlbumMeta(context, info.albumNativeId)` (catch → `null`).
   - If `pMeta.tracks.length`, `scoredP = scoreTracksInAlbum(pMeta, info.title || text)` (inside `scoreTracksInAlbum` uses `scoreTracksByPhrase`-style scoring with `info.title`).
   - If `scoredP.length`: `optsP = tracksToDirectOptions(context, tracks, pMeta, fmtWant, scoredP.length, query, false, scoredP[0].score >= 0.85)` → return `{ items: optsP.slice(0, limit || 10), state: optsP.length ? "complete" : "partial" }` (returns immediately even if `optsP` ended up empty).
3. **Known album native ref** (`nativeTarget && !isTrackTarget && nativeTarget.indexOf("/") === -1`):
   - Fetch `meta`, `cap = limit || Math.min(meta.tracks.length || 1, 200)`.
   - `tracksToDirectOptions(context, meta.tracks, meta, fmtWant, cap, query, true, true)` — full cohesive album (`isBatch: true`, **`confirmed: true`** because it is a direct album ref from library!).
   - Return `{ items: opts.slice(0, 200), state: opts.length ? "complete" : "partial" }`.
4. **Track target still unresolved** (`isTrackTarget` true — either native ref had no `tOpts`, or track had neither nativeId nor orphan hit):
   - `trackNeedle = cleanFormatWords(info.title || text || "")`, `capT = limit || 20`.
   - If `info.albumTitle`:
     - `ap = searchAlbumRows(context, cleanMusicTitle(info.albumTitle), {}, "album")` (catch → empty rows).
     - `candAlbums = rankAlbumRows(ap.rows || [], info.albumTitle).slice(0, 3)` — top 3 candidate albums by `rankAlbumRows`.
     - Fetch all 3 metas in parallel (`Promise.all`, ≤ 3 concurrent).
     - `psc = scoreTracksByPhrase(pm, trackNeedle)`; per album `confirmed = psc[0].score >= 0.85 && matchScore(normMatch(pm.title), info.albumTitle) >= 0.6` (both track phrase and album title must match for `confirmed: true`).
     - Materialize each candidate group with `tracksToDirectOptions(..., isBatch: false, confirmed: hit.confirmed)` into `results` until `capT` options collected. If `results.length` → `{ items: results.slice(0, capT), state: "complete" }`.
   - Fallback: `fbHits = findTextTrackHits(context, trackNeedle, info.albumTitle || "", fmtWant, query, capT)` → `{ items: fbHits.slice(0, capT), state: "complete" }` (`confirmed: false` inside).
5. **Plain-text path** (not a track target, no album native ref):
   - `cleanText = cleanFormatWords(text || info.title || "")`, `searchText = cleanMusicTitle(cleanText)`; if `!searchText` return `{ items: [], state: "complete" }`.
   - `parsed = searchAlbumRows(context, searchText, {}, "album")` (note filters `{}` — text search itself carries context), `albums = rankAlbumRows(parsed.rows || [], searchText)`.
   - `topAlbumScore = albums.length ? albCtxScore(normMatch(albums[0].name), searchText) : 0`.
   - **Cohesive album branch only when `topAlbumScore >= 0.75`**: loop `ai` from `0` to `Math.min(albums.length, 5) - 1` **sequentially** (politeness — max 1 album fetch at a time), fetch `am`, build `tracksToDirectOptions(context, am.tracks, am, fmtWant, limit || Math.min(am.tracks.length, 200), query, true, false)` — note **`confirmed: false` and `isBatch: true`** for plain-text album options. Return `{ items: resultsA.slice(0, 200), state: "complete" }` on first non-empty `resultsA`.
     - History lesson: `0.75` replaced an older `matchScore >= 0.6` check that routed `"Song of Time"` to an unrelated FNF album.
   - **Track fallback**: `songOpts = findTextTrackHits(context, cleanText, "", fmtWant, query, limit || 20)` → `{ items: songOpts.slice(0, limit || 20), state: "complete" }`.

## 9. `findTextTrackHits` pipeline (track text search)

Given `textNeedle` (e.g. `"Title Theme Ocarina of Time"`), `albumHint` (optional), `fmtWant` (`"mp3"` or `"flac"`), `capT` (limit):

1. **Phrases**: `phrases = songPhraseCandidates(textNeedle)` (1–3 strings).
2. **Quoted `type=song` searches**: fire all (≤ 3) in parallel via `Promise.all`:
   `searchAlbumRows(context, '"' + phrase + '"', {}, "song")` (catch failures → `[]`).
3. **Candidate album scoring** (`map` keyed by `slug`):
   - For phrase index `pi` (`pIdx`), bonus `pBonus = pi === 0 ? 0.6 : pi === 1 ? 0.25 : 0.15`.
   - `leftover` = `fullNorm` with `normMatch(phrase)` removed (`0.8` context weighting):
     - If `leftover` non-empty: `sBase = 0.8 * albCtxScore(an, leftover) + 0.2 * matchScore(an, textNeedle)`.
     - Else: `sBase = matchScore(an, textNeedle)`.
   - If `albumHint` given: `sBase = max(sBase, albCtxScore(an, albumHint))`.
   - Candidate `score = sBase + pBonus`.
   - Dedupe by `slug`, keeping highest `score` (tie `< 0.001` → lower `pIdx`).
4. **Pool ordering and candidate selection**:
   - Sort `pool` by `score` desc (epsilon `0.001`), then `pIdx` asc, then original row index `rIdx` asc.
   - `minScore = (pool[0].pIdx === 0 && pool[0].score >= 0.55) ? 0.5 : 0.25`.
   - `cands = pool.filter(c => c.score >= minScore).slice(0, 6)`. If empty and `pool.length > 0`, fallback `pool.slice(0, 4)`. If still empty, return `[]`.
5. **Polite album metadata fetching**:
   - Up to 6 candidate albums fetched in **waves of 3** (`for w = 0; w < cands.length; w += 3`), `pauseMs(200)` between waves. Each uses `fetchAlbumMetaTimed(context, slug, 9000)` (`getPage` `retries: 0`, timeout 9000 — cached albums resolve instantly from `page:` cache).
   - Failed slots (`meta === null`): retry at most **first 2** failures sequentially with `pauseMs(700)` and `fetchAlbumMetaTimed(..., 6000)`. Never hammer KHInsider on 429s.
6. **Per-album track gating (`scoreTracksByPhrase(meta, phrase)`)**:
   - Skip tracks without `mp3Url`.
   - **Skip tracks with `mp3Size > 0 && mp3Size < 120000`** (drops 10–80 KB sound-effect blips whose names match words like `"Warp"` or `"Get"`).
   - Score = `phraseTrackScore(normMatch(track.name), phrase)`; keep score `>= 0.6`; sort by score desc then track `number` asc; return top **4** per album.
7. **Combined global hit score and sort**:
   - For each surviving track: `tFull = trackMatchScore(normMatch(track.name), textNeedle)` (full original query, so album/context words in the query reward tracks from matching albums), `score = 0.75 * phraseScore + 0.25 * tFull`, plus candidate album context `aScore = cand.score` kept for tie-breaking.
   - Sort `allHits` by `score` desc (epsilon `0.001`), then `aScore` desc, then `track.number` asc.
8. **Global precision filter and diversity caps**:
   - `topScore = allHits[0].score`.
   - Global cutoff: `hit.score >= Math.max(0.72, topScore - 0.15)`.
     - With `"Title Theme Ocarina of Time"`, real `"Title Theme"` tracks score `0.75*0.95 + 0.25*0.88 ≈ 0.9325` on top candidates, while `"Great Fairy Wars"` partial overlap scores well below `0.72` and is cut.
   - Dedupe by `track.nativeId` (`seenId`) and require `track.mp3Url`.
   - **Title diversity cap**: `titleCap = max(1, min(capT, 4))`; at most `titleCap` tracks with the same `normMatch(track.name)` across different album arrangements. This yields e.g. 4 distinct album recordings of `"Great Fairy Fountain"` (including OoT, OoT 3D, arrangement albums) instead of 20 tracks all from one box set.
   - Stop after `capT` hits.
9. **Option materialization and order restoration**:
   - Group `filtered` by album slug; call `tracksToDirectOptions` per album (`confirmed: false` for text queries!).
   - Restore **exact global ranked order** with per-album queues (`queues[slug].opts[queues[slug].idx++]` for each `filtered` entry), then `.slice(0, Math.min(capT, 200))`.
   - Why queues instead of flattening album groups? Flattening would group 3 tracks from Album A before the #2 global hit in Album B, hiding the best match.

## 10. Stream resolution and downloads

### 10.1 `source` provider streaming flow

**Input shapes (exact — they differ by method):**
- `source.search(context, query)`: `{ q/text, limit, year }`.
- `source.read(context, ref)`, `source.list(context, ref)`, `source.find(context, ref)`: **direct `Ref`** at top level (`input.nativeId`, `input.type`, `input.providerId`). `providerId` is not checked against `SOURCE_PROVIDER` (so catalog refs from `equivalents` work transparently).
- `source.resolve(context, input)`: **`{ ref: { nativeId, type, ... }, sourceId }`** — nativeId comes from `input.ref.nativeId`, format hint from `input.sourceId` string (not `input.choices`).

Steps:
1. `source.search`: searches albums (`type=album` HTML primary → mirror `/api/search` fallback) and returns `{ items: [{ ref: sourceRefFor("album", slug), name, year? }], nextCursor: "", state: "complete" }`.
2. `source.read`:
   - `{}` (empty `nativeId`) → `{ ref: sourceRefFor(ref.type === "track" ? "track" : "album", "unknown"), name: "Unknown" }` (preserves `providerId` if passed) with no network call.
   - Track ref → fetches track page (`getPage`) for clean name, returns `{ ref, name }`. Album ref → fetches album meta, returns `{ ref, name: album.title }`.
3. `source.list`:
   - `choices = { quality: orderedFormats(context) }` (`[{ id: "mp3", label: "MP3" }, { id: "flac", label: "FLAC" }]` in preferred order).
   - `{}` → `{ installments: [], choices }`.
   - Track `nativeId` (contains `/`) → `[{ number: 1, name: rec.name, ref: sourceRefFor("track", cleanId) }]` (note `number: 1` for single-track list).
   - Album slug → track installments `{ number: <track.number>, name, ref: sourceRefFor("track", t.nativeId) }` (or empty list on fetch failure).
4. `source.find`:
   - Non-track (`ref` missing, and neither `nativeId` containing `/` nor `ref.type === "track"`) → `{ items: [], state: "missing" }`.
   - Track ref → `cleanId = trackNativeId(rawId)` (if no `/` → `missing`) → `resolveTrackStreams` (track subpage `<p class="song-format">`, cached 6h) → `Source` skeletons via `sourceSkeleton(format, expiresAt)` for `orderedFormats(context)` filtered by formats present in `streams`:
     - `id: format` (`"mp3"` or `"flac"`), `container: format`, `choices: { quality: format }` (string format id!)
     - **No `handle` field** at `find` stage
     - `capabilities: ["audio"]`, `origin: "http"`, `expiresAt: futureIso(15)` (**15 minutes** from now — `futureIso` takes minutes; skeletons are meant to be resolved promptly)
     - `tracks: [{ id: "audio", kind: "audio", language: "und", codec: format, label: "MP3"|"FLAC" }]`, `ranges: []`
     - Return `{ items, state: items.length ? "complete" : "missing" }`.
5. `source.resolve`:
   - `rawId = input.ref && input.ref.nativeId`. If empty (`{}` probe):
     - Opens `baseUrl(context) + "/"` with `mode: "handle"` (`timeoutMs: 15000`) and returns a valid `Source` (`id: String(input.sourceId || preferredFormat(context))`, `container: probeFormat`, `choices: { quality: probeFormat }`, `handle`). This succeeds under `package test`'s handle stubs. Never run `{}` `source.resolve` against live network in tests — the homepage HEAD can return 403.
   - Track flow: `cleanId = trackNativeId(rawId)` (must contain `/` else throw `not-found`).
   - `reqId = String(input.sourceId || "")`; `wantFormat = (reqId === "flac" || reqId.indexOf("flac") !== -1) ? "flac" : (reqId === "mp3" ? "mp3" : preferredFormat(context))`.
   - `chosen = streams[wantFormat] || streams.mp3 || streams.flac` — **if FLAC isn't present on that track, it gracefully falls back to MP3** and reports actual format (`unavailable` if `streams` empty).
   - Opens handle: `res = await caye.http({ url: chosen.url, mode: "handle", timeoutMs: 30000 })` (no custom headers). Throws `{ code: "unavailable" }` if `res.handle` missing.
   - `actualFormat = /\.flac(?:\?|$)/i.test(chosen.url) ? "flac" : "mp3"` (never trusts `Content-Type` — FLAC is often `application/octet-stream`).
   - `expiresAt` (`exp`): starts as `res.handle.expiresAt`; if unparseable or `<= Date.now() + 1000` → `futureIso(30)` (now + 30 min); else if `> Date.now() + 23h` → capped to `now + 23h` ISO string. Otherwise kept verbatim from `handle.expiresAt`. This guarantees `> now` and `<= handle.expiresAt`.
   - Returns `Source`:
     - `id: String(input.sourceId || wantFormat)` — echoes `source.find`'s `Source.id` (tests assert `res.id === s.id`).
     - `handle: res.handle`, `container: actualFormat`, `choices: { quality: actualFormat }`, `tracks[0].codec = actualFormat` (`label` `"FLAC"`/`"MP3"`).
     - `size`: `Math.round(size)` only when `size = (res.handle.size > 0 ? res.handle.size : (chosen.size || 0))` is `> 0` and finite.

### 10.2 `optionId` encoding and 200-character ceiling

Caye's download manager passes `optionId` back to `acquisition.resolve` and expects `resolve` to echo it as `id`. Keep `optionId` ≤ 200 chars:

- `optionIdFor(fmt, trackId)` builds `plain = fmt + ":" + trackId` (e.g. `"mp3:legend-of-zelda-.../01%2520-...mp3"`).
- If `plain.length <= 200` → return `plain`.
- Otherwise compute `id = "kh" + shortHash(plain) + shortHash(plain.slice(7))` (two FNV-style 32-bit hashes in base36/hex — short deterministic token) and persist `await cacheSetJson("optid:" + id, { fmt, nativeId: trackId }, 604800)` (7 days).
- `parseOptionId(id)`:
  - If `id` starts with `"mp3:"` or `"flac:"` → slice prefix directly.
  - Else read `optid:` cache entry and return `{ fmt, nativeId }`. If missing (expired cache / cold process) throw `{ code: "not-found", message: "Unknown KHInsider download option." }` so Caye can re-run `acquisition.find` rather than downloading a wrong URL.

### 10.3 `tracksToDirectOptions` and FLAC probing

`tracksToDirectOptions(context, tracks, meta, fmtWant, cap, query, isBatch, confirmed)`:
- Takes up to `cap` tracks.
- If `fmtWant === "flac"`, runs `batchCheckFlac(candidateFlacUrls)`:
  - Caps input at **80 URLs** per call.
  - Processes in **batches of 5 concurrent HEAD requests** (`headContentLength` uses `method: "HEAD"`, `CDN_HEADERS`, `timeoutMs: 6000`).
  - Each result cached in `flacok:<url>` (`{ ok, size }`) for 24h, so repeat searches/downloads don't re-probe.
  - Only uses `flac` when `ok` is true (2xx status); otherwise falls back to `mp3` for that track.
- Option fields via `buildDirectOption` (in `tracksToDirectOptions`):
  - `id`: `await optionIdFor(chosenFmt, track.nativeId)`
  - `name`: `sanitizeFileName((meta && meta.title ? meta.title + " - " : "") + t.name + " [" + chosenFmt.toUpperCase() + "]")` — album title prefix + track name + `[MP3]`/`[FLAC]`. `sanitizeFileName` turns Windows-forbidden `:` in album titles like `"The Legend of Zelda: ..."` into `_`, which is expected.
  - `kind: "direct"`, `uri: chosenUrl` (`cleanHttpUrl`-validated)
  - `files: [{ id: "0", name: fileName, path: albumFolder ? albumFolder + "/" + fileName : fileName, itemIds }]` plus `files[0].size` when size known (`fileName = fileNameFromUrl(chosenUrl, t.name, chosenFmt)`).
    - `folder` = `albumFolder = safePathPart(meta ? meta.title : albumSlug(...))` in `tracksToDirectOptions`, `""` in `singleTrackOptions`, `safePathPart(albumSlug(cleanId))` in `acquisitionResolve`.
    - `itemIds` = `!isBatch && query && query.itemId ? [query.itemId] : []` (album batch options leave `itemIds: []`; single-track/orphan options attach `query.itemId`).
  - `size` on `opt` and `files[0].size` set **together** only when `size > 0 && isFinite(size)`, both `Math.round(size)`. Both omitted otherwise.
  - `facts: []`, `availability: "available"`, `eligible: true`, `reasons: []`
  - `confirmed: Boolean(confirmed)` (from caller — true on direct library ref/album paths and high-score orphan matches, false on plain-text search).
  - `best: j === 0` in `tracksToDirectOptions` (only the **first track** of each batch gets `best: true` so Caye highlights one primary match rather than marking 20 tracks `best`). In `singleTrackOptions`, `best: i === 0` (preferred format only).
  - `group: meta ? meta.slug : albumSlug(trackId)` (`albumSlug(cleanId)` in `singleTrackOptions`/`resolve`), `pageUrl: trackPageUrl(baseUrl, track.nativeId)`.
- `sanitizeFileName` / `safePathPart` strip Windows-invalid characters `\/:*?"<>|` and control characters, collapse whitespace, trim trailing dots/spaces, avoid reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`), and cap segment length so deep album/track names never exceed path limits.

### 10.4 `acquisitionResolve`

- Empty `optionId` (`{}` contract probe): returns a harmless placeholder `DownloadOption` (`id: "mp3:unknown"`, `uri: baseUrl + "/"`, `confirmed: false`) without making network requests so `typed-contract` passes offline/stubbed.
- Parses `optionId` via `parseOptionId`; unknown/expired → throw `{ code: "not-found" }`.
- Re-reads fresh streams via `resolveTrackStreams(context, cleanId)` (6h cache or fresh track page — never serves a stale signed/CDN link older than 6h), `chosen = streams[fmtWant] || streams.mp3 || streams.flac`.
- `actualFmt` from URL extension. `size` from `chosen.size` or `headContentLength(chosen.url)` if label missing.
- `id` echoes `input.optionId` verbatim when `input.optionId.length <= 200` (else `optionIdFor(actualFmt, cleanId)`), `confirmed: true`, `best: true`, fresh `uri` and `files`.

## 11. Known operational limitations

1. **Third-party mirror dependency (`khinsider.squid.wtf`)**: it is a community-run mirror, not official KHInsider infrastructure. It can be slow, rate-limited, or down. `find`/`source.search` treat it strictly as fallback; `browse` treats it as primary and falls back to HTML. Live tests verify mirror-down fallback by forcing mirror requests to throw.
2. **Track `nativeId` vs CDN URL mismatch**: `nativeId` keeps `%2520` from track subpage hrefs. Never compare track IDs with `===` on raw strings when one might be decoded — always use `sameTrackId`.
3. **Approximate sizes**: size labels like `"4.88 MB"` multiplied by `1048576` differ slightly from actual byte counts and can differ between `find` and `resolve` (~0.2%). Expect small variance.
4. **Search precision trade-offs**: exact-phrase `type=song` is substring-based on track names. A generic title like `"Battle"` matches hundreds of albums; `songPhraseCandidates` + album context + global `>= max(0.72, topScore - 0.15)` filter keeps results relevant, and `titleCap` keeps album diversity, but super-generic single-word track names inherently have multiple valid matches.
5. **CLI `package invoke` buffers handles**: when testing `source.resolve` via `caye.exe package invoke --live-http`, the CLI downloads the handle response locally to report byte size (a 10 MB FLAC takes seconds; do not loop it over whole albums). The real Caye media server streams handles without buffering. `tests/khinsider.test.js --live` avoids downloading full audio by doing `curl -I` HEAD probes for mocked handles.
6. **Unofficial client / copyright**: KHInsider hosts user-contributed video game music. This plugin is an unofficial client, intended for personal use with respect to KHInsider's terms of service and rights holders.
