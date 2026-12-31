# VGMdb Internals (`v.vgmdbplugin`)

## Scope and providers

- Plugin ID: `v.vgmdbplugin`, publisher `V's Extentions`, permissions `["http:*", "cache"]`.
- Catalog provider `v.vgmdbplugin:catalog` (`connectionScopes: ["server"]`): `catalog.spec`, `catalog.find`, `catalog.read`, `catalog.browse`. Metadata only — no audio source or download provider.
- Tools provider `v.vgmdbplugin:tools`: `action.run` for `v.vgmdbplugin:check` and `v.vgmdbplugin:login`. Both actions have `target: "none"` and no input fields.

## HTTP, Cloudflare challenge, and login

- Requests go through `caye.http({ url, headers, timeoutMs })` with only `Accept` and `Accept-Language` headers (no custom `User-Agent` and no `Cookie` header). Sending a custom User-Agent or forged cookies increases Cloudflare challenge failures.
- Caye handles session cookies automatically for `vgmdb.net` when the user logs in via the `challenge` flow.
- Challenge detection checks `cf-mitigated` header, `Just a moment...` title/body markers, and `challenges.cloudflare.com` / Cloudflare turnstile markup. Any challenge response throws:
  ```js
  throw { code: "challenge", url: <page url>, message: "..." }
  ```
  Caye catches `code: "challenge"` and opens an interactive browser at `url` so the user can solve the challenge or log in, then retries the call with the resulting session.
- `v.vgmdbplugin:login` throws `{ code: "challenge", url: "https://vgmdb.net/login", ... }` directly to trigger that interactive login window.
- `v.vgmdbplugin:check` fetches `https://vgmdb.net/` uncached and returns `{ kind: "text", text: "VGMdb reachable." }` (or propagates `challenge` / `rate-limited` / `unavailable`).
- Error mapping:
  - HTTP 429 → `{ code: "rate-limited", message, retry_after }` (`retry_after` is an integer from `Retry-After`, default 60).
  - HTTP 404 → `catalog.read` returns `{ state: "missing", ref, name: "", fields: {} }`; `catalog.find` and `catalog.browse` return `{ items: [], nextCursor: "", state: "complete" }`.
  - Other 5xx or network failures → `{ code: "unavailable", message }`.
- Politeness: normal uncached page fetches are spaced at least 3000 ms apart using `caye.sleep(ms)` (`MIN_FETCH_GAP_MS`). Cover and artist-avatar enrichment passes `gapMs: 1000` (`COVER_GAP_MS`) and `timeoutMs: 10000` (`COVER_TIMEOUT_MS`) so bounded parallel waves don't serialize behind the 3s gap.

## Caching

- Uses `caye.cache.get({ key })` and `caye.cache.set({ key, value: { kind: "text", text }, ttlSeconds })`.
- Keys:
  - Page cache: `vgmdb:page:<url>` for album/artist pages — TTL `21600` s (6 hours).
  - Search/browse: `vgmdb:page:<url>` for `/search` and `/db/*.php` list pages — TTL `1800` s (30 minutes).
- Pages whose HTML contains `album-nsfw` (adult album placeholder interstitial) are **not** cached.

## HTML structure and selectors

### Album pages (`https://vgmdb.net/album/<id>`)

- Validated with `looksLikeAlbumPage` (checks `#album_infobit_large`, `#tracklist`, `#collapse_credits`, or album `og:` meta plus `finalUrl` album path).
- Title: `<h1>` with `<span class="albumtitle" lang="en">` (falls back to `og:title` or `<title>` minus ` - VGMdb`). `pickLangText` picks `lang="en"` text and ignores hidden Japanese spans so names never become `English / 日本語`.
- Cover: `<div id="coverart" style="background-image: url('https://medium-media.vgm.io/albums/...')">` (`#coverart` sits inside `#leftcolumn`, before `#rightfloat`). Fallbacks: `og:image` meta or `<img>` inside `#coverart`. URLs on `*-media.vgm.io` (e.g. `medium-media.vgm.io`, `thumb-media.vgm.io`) are rewritten to `https://media.vgm.io/...`. Skip `album-nocover` and any non-`https://` or non-`vgm.io` URLs. Emitted as `artwork: [{ role: "cover", mediaType, url }]` (and `mediaType` is `image/jpeg` or `image/png` matching the extension).
- Info rows: `#album_infobit_large` (or `#rightfloat`) `<tr>` cells — `cells[0]` label (`Catalog Number`, `Release Date`, `Publish Format`, `Media Format`, `Classification`, `Publisher` or `Published by` / `Organizations`, `Platforms represented`), `cells[1]` value. Menu popup markup (`<!-- child menu --> ... vbmenu_popup ... <!-- / child menu -->`, `<script>` tags, `display:none` spans) is stripped before extracting text so `Catalog Number` is `SSCX-10037` and not polluted by `Other Printings` popup tables.
- Credits: `<tr class="maincred">` rows from `#collapse_credits` and `#rightfloat` (deduped by `id|role`). Role comes from the `title` attribute on the left cell's `span.artistname` (fallback `lang="en"` text), artist name from `span.artistname[lang="en"]` inside `<a href="/artist/<id>">`.
  - `staff`: `{ id: "a<id>-<n>", name, role }` (cap 500), enriched with `imageUrl` on album `read` (see Staff & relation artist pictures below).
  - `relations`: primary artists (composers preferred, then performers) as `{ kind: "album_artist", position, target: { ref: { providerId: "v.vgmdbplugin:catalog", type: "artist", nativeId }, kindId: "caye.music:artist", name, ids: { vgmdbid } } }` (cap 12). Artist `Ref`s do not carry `scope`. `target.artworkUrl` is filled on album `read` when an artist photo exists.
- Fields on album `Item`:
  - `caye.music:albumArtist`, `caye.music:catalognumber`, `caye.music:edition` (Publish Format), `caye.music:year`, `caye.music:released` (`YYYY-MM-DDT00:00:00Z` when exact day known, plus `caye:all-day: true`), `caye.music:label` (publisher/organization), `caye.music:releaseType` (Classification), `caye.music:tags` (classification + platforms), `caye.music:runtime` (sum of track durations).
- Track list: first visible `<span class="tl" id="tl...">` block (`display:none` alternate-language tabs are ignored; `vbmenu_popup` edit menus and trailing `<span class="time">` disc/album totals outside `<tr>` are excluded). Track rows are `<tr class="rolebit">` with numeric first cell (`01` or `1.02`), title in `cells[1]`, duration in `.time` in last cell.
  - Track `nativeId` is `<albumId>:<disc>:<position>` (position is per-disc sequence index, so duplicate `01` labels or non-contiguous numbering stay unique).
  - Track fields: `caye:number` (track number), `caye.music:disc`, `caye.music:runtime` (seconds), optional `caye.music:discTitle` from disc header suffix (e.g. `Disc 2: Special Bonus` → `Special Bonus`).
  - `catalog.read` includes `children` only when `details` includes `"children"`, otherwise sets `childCount` (and omits `children`).
- `catalog.read` for `track` (`nativeId` `<albumId>:<disc>:<pos>`) reads the parent album and returns the matching track item with `summary` = album title, `caye.music:artist` from album artist, and album `artwork`.

### Search and browse cover art (`catalog.find` / `catalog.browse`)

- VGMdb search (`/search`), recent (`/db/recent.php`), and A–Z (`/db/albums.php`) HTML contains **no** album cover URLs (only inline badge icons such as `album-reprint.gif` and `new.gif`), and `media.vgm.io` cover paths include an unguessable hash folder and timestamp filename.
- Therefore Caye search cards (which read `item.artwork` from `find`/`browse` and do not lazily call `read` for covers) get covers via `enrichCovers`:
  - Enriches **all** items in the returned page slice (up to `limit` items lacking `artwork`) in waves of `COVER_WAVE_SIZE = 4` concurrent `fetchPage` calls to `/album/<id>` (`cache: true`, TTL 6 hours, `gapMs: 1000`, `timeoutMs: 8000`, no retry loop).
  - Soft wall-clock budget: `COVER_ENRICH_BUDGET_MS = 15000` ms — before starting each wave after the first, if elapsed time has reached 15s, remaining waves are skipped so slow pages never time out search. Because album pages are cached for 6 hours, a repeat search serves already-fetched covers from cache instantly and only fetches the remaining uncached items.
  - Sets `item.artwork = [{ role: "cover", mediaType, url }]` when `coverFromPage` finds a valid cover. Per-item errors (503, challenge, timeout, NSFW interstitial, no cover) are caught and ignored — search/browse never fails or loses rows because a cover prefetch failed.
  - Because the album HTML is cached under the same `vgmdb:page:<url>` key used by `catalog.read`, opening the album afterwards makes zero extra album-page network calls.
  - Exact-title searches that redirect straight to `/album/<id>` already have `artwork` from `buildAlbumItemFromPage` and also get `staff`/`relations` artist images.

### Staff & relation artist pictures (Credits tab)

- Caye renders the **Staff** credits list from `item.staff` (`Credit.imageUrl` string URL) and relation artist cards from `relation.target.artworkUrl` (HTTPS URL). Artist item pages use `item.artwork` (`role: "cover"`).
- VGMdb album pages only link to `/artist/<id>` and do not embed artist avatars. Artist avatars live on artist pages as `<a id='thumb_<id>' class='highslide' href='https://media.vgm.io/artists/...'>` (full image; inner `<img>` is `thumb-media.vgm.io` with the same path). `artistImageFromPage` extracts only `https://media.vgm.io/artists/...` URLs (never album covers or placeholder icons).
- `enrichAlbumArtistImages` runs on `catalog.read` for albums and on exact-redirect `catalog.find` items (skipped on `readTrack` which doesn't use `staff`):
  - Collects up to `ARTIST_IMAGE_MAX = 16` unique artist IDs (relation `album_artist` IDs first, then `staff` artist IDs parsed from `a<artistId>-<n>` credit IDs).
  - Fetches `/artist/<id>` in waves of `ARTIST_IMAGE_WAVE = 4` with the same 6-hour HTML page cache, 1s `gapMs`, and 10s timeout.
  - Sets `credit.imageUrl` on every matching `staff` entry and `target.artworkUrl` on matching `album_artist` relation targets. Artists without a photo (or failed fetches) simply omit `imageUrl`/`artworkUrl`; album `read` still succeeds even if all avatar fetches fail with 503/challenge.

### Artist pages (`https://vgmdb.net/artist/<id>`)

- Title from `<h1>` `span.artistname[lang="en"]` (or `og:title` / `<title>`).
- Info rows mapped: `Type` → `caye.music:type`, `Country`/`Origin`/`Location` → `caye.music:country`, `Active`/`Years active` → `caye.music:activeYears`. `summary` includes Alias, Born, Active, Units, and VGMdb URL.
- `artwork`: set to `[{ role: "cover", mediaType, url }]` from `artistImageFromPage` when the artist has a photo (so Caye library artist picture refresh via `catalog.read` finds artist photos too).

## Endpoints

- Search: `GET https://vgmdb.net/search?q=<q>&type=album` (plus `&field=title` / `date` / `cn` for `sort` filters; `relevance` omits `field`).
  - Real search rows have 5 `<td>` cells: `[0]` `<span class="catalog ...">CAT</span>`, `[1]` icon/badges, `[2]` `<a class="albumtitle ..." href="...">`, `[3]` release date, `[4]` format. Parser keys on `<span class="...catalog...">` and prefers `<a class="albumtitle">` inside `#albumresults` so artist/org results on the same page are excluded.
  - Exact album title searches can 302-redirect directly to `/album/<id>`: `catalog.find` checks `finalUrl` and returns the parsed album item directly (no `_tracks` leaked).
  - Pagination is client-side offset over page 1 results (`limit` default 50, clamped 1–200; `cursor` is decimal offset string `"0"`, `"50"`, ...; `nextCursor` is next offset or `""`). `year` filter matches `caye.music:year`.
- Recently added feed (`recent`): `GET https://vgmdb.net/db/recent.php?do=view_albums` (`page` param omitted on page 1, `&page=N` thereafter). Row cells: `[0]` catalog + `<br>` + release date, `[1]` album link, `[2]` contributor. Rows without an album link or a valid 2-line catalog/date cell are skipped. Cursors are `<page>:<offset>` (plain `<offset>` also accepted); never drops rows when `limit` is smaller than page size. Returns `state: "complete"`.
- Alphabetical feed (`alphabetical`): `GET https://vgmdb.net/db/albums.php?ltr=<A-Z|%23>&field=title&perpage=100` (plus `&page=N` when `N > 1`; `#` is sent URL-encoded as `%23`). Cursors are `<letter>:<page>[:<offset>]` (default `A:1`, offset omitted when `0`); `nextCursor` stays on the same page as `<letter>:<page>:<offset>` until all rows on the page are consumed, then follows `<a rel="next">` in `div.pagenav` when present, else increments page while full pages return, else advances letter. Returns `state: "complete"`.

## Testing

- Offline Node `vm` harness: `node tests/vgmdb.test.js` (fixtures in `tests/fixtures/vgmdb-*.html`, mocked `caye.http`/`caye.cache`/`caye.sleep`, challenge/rate-limit/unavailable paths, NSFW non-caching, and contract shapes).
- Caye typed contract: `python3 scripts/caye_cli.py --timeout=90 package test --dir vgmdb --limit 10s --verbose`.
- Live verification (Cloudflare challenge, login window, real pages) is performed inside Caye because `vgmdb.net` returns Cloudflare challenge pages to non-browser clients.
