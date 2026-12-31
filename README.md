# V's Extentions

## Available plugins

| Plugin | ID | Description | Source |
| --- | --- | --- | --- |
| **KHInsider Soundtracks** | `v.khinsiderplugin` | Search, stream and download video game soundtracks in MP3 and FLAC from downloads.khinsider.com | [`khinsider/`](khinsider/) |
| **VGMdb** | `v.vgmdbplugin` | Search and browse video game album, track, and artist metadata with covers from vgmdb.net | [`vgmdb/`](vgmdb/) |
| **Read Comics Online** | `v.readcomicsonlineplugin` | Search and read DC/Marvel comics page-by-page from readcomicsonline.ru in Caye's manga reader | [`readcomicsonline/`](readcomicsonline/) |

## Install in Caye (recommended: repository install)

Installing from the repository gives you automatic update checks (Caye checks enabled repositories at startup and every 6 hours).

1. In Caye, open **Plugins → Repositories → Add repository**.
2. Set **Address** to:
   ```
   RukiV/caye-plugins
   ```
   (or the full URL `https://github.com/RukiV/caye-plugins`). Leave **Name** blank to use the default, and save.
3. Make sure the repository is **enabled** (`Use RukiV/caye-plugins` toggle is on).
4. Go to **Browse repositories**, find **KHInsider Soundtracks** or **VGMdb**, and click **Install**.
5. Review and approve the requested permissions (KHInsider: `http:*`, `cache`, `library.read`; VGMdb: `http:*`, `cache`).

New versions will appear under **Plugins → Installed** (`Update`). If an update only changes code and keeps permissions and signer the same, you can enable **Automatic updates** for the plugin.

### Alternative: manual `.zip` install

Download `v.khinsiderplugin-<version>.caye.zip` from the repository's [GitHub Releases](https://github.com/RukiV/caye-plugins/releases), then in Caye choose **Plugins → Install a package from a .zip file or an HTTPS link** and drop the file in (or paste its HTTPS link).

> **Upgrading from an old development link or local zip?**
> - Go to **Plugins → Development** and click **Revoke** on any old KHInsider development link. Caye switches back to the installed version and keeps build logs. (The link stays listed as `Revoked` history — Caye has no delete-link button.)
> - The first update from an unsigned zip to this signed repository may ask you once to approve the release signing key. Approve it once; future updates signed by the same key won't ask again.

## KHInsider Soundtracks features

- **Catalog browsing and search**
  - Search albums by title (with `year` and `sort` filters).
  - Browse feeds: **recent** (newly added), **soundtracks**, and **gamerips**.
  - Open any album for full metadata (year, platforms, publisher, developer, catalog number, release type, cover art, runtime) and its track list with track numbers, discs, and durations.
- **Audio streaming**
  - Streams tracks directly from KHInsider's CDN in Caye's music player.
  - Choose preferred format (`MP3` or `FLAC`); tracks without a FLAC file on the CDN automatically fall back to MP3.
- **Downloads** (library or free-text search)
  - Download an album or track straight from your library (links to KHInsider automatically).
  - Plain-text track search (e.g. `"Title Theme Ocarina of Time"` or `"Great Fairy Fountain"`) finds matching track names across albums with exact-phrase search and smart ranking, and sanitizes file/folder names for Windows.
  - FLAC downloads are verified with CDN HEAD checks and cached, falling back to MP3 when no FLAC exists.
- **Tools**
  - **Check KHInsider connection** health action.

### Settings (shared across catalog, source, and downloads)

| Setting | Default | Meaning |
| --- | --- | --- |
| `siteUrl` | `https://downloads.khinsider.com` | Base HTML site URL (leave default unless using an alternate domain/mirror) |
| `format` | `mp3` | Preferred audio format for playback and downloads (`mp3` or `flac`) |

### Permissions explained

- `http:*` — fetch HTML pages from KHInsider and stream/download audio and covers from `*.vgmtreasurechest.com` CDN hosts and the `khinsider.squid.wtf` mirror API.
- `cache` — cache album pages, track stream URLs, and FLAC availability briefly to reduce load and avoid KHInsider rate limits (429s).
- `library.read` — read library item info (`getItem`) when you start a download from a library album or track so it can match the exact KHInsider source. Plain-text search works even if you deny this.

## Troubleshooting

- **Rate limited (429) / `rate-limited` error**: KHInsider limits bursts of page requests. Wait ~60 seconds; cached pages still work, and album search/browse fall back to the mirror API when possible.
- **Search works but an exact song returns few results**: wrap extra context into the natural song title phrase — quoted exact-phrase search runs on track titles and ranks album context locally. Try a shorter distinctive phrase of the song title.
- **Expected FLAC but got MP3**: that particular track may not have a FLAC on the CDN, or its FLAC HEAD check timed out. Preference `flac` is best-effort with automatic MP3 fallback.

## VGMdb features

- **Catalog search and browse**: search albums by title (with `sort` and `year` filters) and browse **Recently added albums** or **Albums A-Z**, with cover art on result cards as well as album pages.
- **Rich metadata**: album catalog number, release date, format, publisher, classification, credits with staff and artist photos, artist relations, cover art, track list (discs, track numbers, durations), and artist pages with artist photos.
- **Tools**: **Check VGMdb connection** health check and **Log in to VGMdb** (opens the interactive login flow for Cloudflare or session login). VGMdb is metadata-only and does not stream or download audio.

### VGMdb permissions and notes

- `http:*` — fetch HTML pages from `vgmdb.net` (Caye loads cover and artist image URLs from `media.vgm.io` itself).
- `cache` — cache album/artist pages and search results to reduce request rate (repeat searches and album opens reuse cached pages). Pages containing NSFW placeholder artwork are never cached.
- Normal page requests are spaced at least 3 seconds apart to respect VGMdb and Cloudflare limits. To show covers in search/feed lists and staff photos on album pages, Caye briefly fetches album/artist pages in parallel (4 at a time, 1-second spacing, results cached for 6 hours). Search and browse try to cover every result on the returned page, stopping further fetches after about 15 seconds if VGMdb responds slowly (remaining covers fill in from cache on later searches). The first search or album open for uncached entries can take a few extra seconds; subsequent views are served from cache.

## Read Comics Online features

- **Search and browse**: text search via `/advanced-search`, plus **Latest** and **Popular** feeds from `/comic-list`.
- **Comic pages**: title, cover, synopsis, genres, author, status, and the full chapter list (works with both the current Tailwind layout and the older MMRCMS markup).
- **In-app reading**: every chapter's pages are read from the server-rendered `data-src` image list (`/uploads/manga/.../chapters/...`) and opened in Caye's manga/page reader. This plugin is **read-only**; comic downloads are handled by the separate getcomics.org downloader plugin.
- **Cloudflare check**: if the site shows a "Just a moment" page, run the **Log in / pass check on Read Comics Online** action once, solve it in the opened window, and close it so the session cookie is saved.

### Read Comics Online permissions

- `http:*` — fetch search, comic, chapter, and page HTML and open page-image handles.
- `cache` — cache each chapter's ordered page list for 6 hours so opening and paging is fast and avoids repeat scraping.

## Documentation for developers

- [`docs/khinsider-internals.md`](docs/khinsider-internals.md) — KHInsider HTML/player/CDN structure, packer unpacking, encoding, mirror API, and exact search/ranking formulas.
- [`docs/vgmdb-internals.md`](docs/vgmdb-internals.md) — VGMdb HTML structure, selectors, endpoints, challenge handling, and caching rules.
- [`docs/caye-extension-playbook.md`](docs/caye-extension-playbook.md) — Caye Goja sandbox rules, provider contracts, CLI usage on Windows/WSL, testing, Ed25519 signing, and repository publishing.

### Running tests locally

```bash
# Fast offline unit + contract-shape tests (no network)
node tests/khinsider.test.js

# Live network integration tests (requires Node and curl, ~1 minute)
node tests/khinsider.test.js --live

# Caye's own typed-contract validator (requires caye.exe)
python3 scripts/caye_cli.py --timeout=60 package test --dir khinsider --limit 10s --verbose
```

## Disclaimer

This is an **unofficial** client plugin and is not affiliated with or endorsed by Caye or KHInsider. KHInsider content belongs to its respective copyright holders. Use this plugin for personal use in accordance with KHInsider's terms of service and applicable copyright law.

## License

MIT — see [`khinsider/LICENSE`](khinsider/LICENSE).
