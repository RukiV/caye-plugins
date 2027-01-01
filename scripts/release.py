#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from caye_cli import run_caye

ROOT = SCRIPT_DIR.parent

PUBLISHER = "V's Extentions"
REPO_OWNER = "RukiV"
REPO_NAME = "caye-plugins"
REPO_SLUG = REPO_OWNER + "/" + REPO_NAME
REPO_URL = "https://github.com/" + REPO_SLUG
DEFAULT_BRANCH = "main"
RAW_INDEX_URL = "https://raw.githubusercontent.com/" + REPO_SLUG + "/" + DEFAULT_BRANCH + "/index.json"
RAW_ICON_BASE = "https://raw.githubusercontent.com/" + REPO_SLUG + "/" + DEFAULT_BRANCH + "/icons/"
ICON_EXTS = (".png", ".svg", ".ico")

def find_icon(plugin_id):
    for ext in ICON_EXTS:
        rel = "icons/%s%s" % (plugin_id, ext)
        if (ROOT / rel).exists():
            return rel, ext
    return "icons/%s.svg" % plugin_id, ".svg"

PLUGINS = {
    "khinsider": {
        "dir": "khinsider",
        "expectedId": "v.khinsiderplugin",
        "tags": ["music", "soundtracks", "vgm"],
        "capabilities": ["metadata", "source", "tool"],
    },
    "vgmdb": {
        "dir": "vgmdb",
        "expectedId": "v.vgmdbplugin",
        "tags": ["music", "soundtracks", "vgm", "metadata"],
        "capabilities": ["metadata", "tool"],
    },
    "rutracker": {
        "dir": "rutracker",
        "expectedId": "v.rutrackerplugin",
        "tags": ["torrents", "music", "movies", "downloads"],
        "capabilities": ["downloads", "tool"],
    },
    "readcomics": {
        "dir": "readcomicsonline",
        "expectedId": "v.readcomicsonlineplugin",
        "tags": ["comics", "reader", "manga"],
        "capabilities": ["metadata", "source", "tool"],
    },
}

DEFAULT_KEY_WSL = "/mnt/c/Users/v/.caye-keys/release.hex"
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
FORBIDDEN_STAGED_RE = re.compile(
    r"(?:^|/)(?:\.caye-state\.json|PLAN\.md|find-input\.json|AGENTS\.md)$"
    r"|(?:\.hex|\.pem|\.key|\.pyc|\.zip)$"
    r"|(?:^|/)(?:__pycache__|dist|keys|~)(?:/|$)"
)


def run(cmd, cwd=None, check=True, timeout=180):
    p = subprocess.run(
        [str(c) for c in cmd],
        cwd=str(cwd) if cwd else str(ROOT),
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if check and p.returncode != 0:
        raise RuntimeError(
            "Command failed (%d): %s\nstdout:\n%s\nstderr:\n%s"
            % (p.returncode, " ".join(str(c) for c in cmd), p.stdout, p.stderr)
        )
    return p


def to_wsl_path(path_str):
    m = re.match(r"^([A-Za-z]):[\\/](.*)$", path_str)
    if m:
        return "/mnt/" + m.group(1).lower() + "/" + m.group(2).replace("\\", "/")
    return path_str


def sha256_zip(path):
    return "sha256:" + hashlib.sha256(Path(path).read_bytes()).hexdigest()


def ensure_signing_key(key_arg):
    wsl_path = to_wsl_path(key_arg)
    p = Path(wsl_path)
    created = False
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        seed = os.urandom(32).hex()
        p.write_text(seed, encoding="ascii")
        created = True
        print("Generated NEW shared Ed25519 key at %s" % wsl_path)
        print("IMPORTANT: Back up this file offline. Losing it forces signerChanged review on all users.")
    else:
        raw = p.read_text(encoding="ascii", errors="ignore").strip()
        if not (len(raw) in (64, 128) and re.fullmatch(r"[0-9a-fA-F]+", raw)):
            print("Note: key file is not plain hex (pack accepts hex/base64/raw formats); relying on caye pack.")
    return str(p), created


def load_index():
    idx_path = ROOT / "index.json"
    if idx_path.exists():
        data = json.loads(idx_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise RuntimeError("index.json is not a JSON object.")
        existing_pub = data.get("publisher")
        if existing_pub and existing_pub != PUBLISHER:
            raise RuntimeError(
                "index.json publisher is %r, refusing to change it to %r (would mark repo stale)."
                % (existing_pub, PUBLISHER)
            )
        if not isinstance(data.get("releases"), list):
            data["releases"] = []
    else:
        data = {"publisher": PUBLISHER, "releases": []}
    data["publisher"] = PUBLISHER
    return data


def write_index(data):
    data["releases"].sort(key=lambda r: r.get("pluginId", ""))
    (ROOT / "index.json").write_text(
        json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def update_index_entry(entry):
    data = load_index()
    plugin_id = entry["pluginId"]
    replaced = False
    new_releases = []
    for r in data["releases"]:
        if r.get("pluginId") == plugin_id:
            if not replaced:
                new_releases.append(entry)
                replaced = True
        else:
            new_releases.append(r)
    if not replaced:
        new_releases.append(entry)
    data["releases"] = new_releases
    write_index(data)
    return data


def caye_checked(args, timeout=120):
    res = run_caye(args, timeout=timeout)
    if res["rc"] != 0:
        raise RuntimeError(
            "caye %s failed (rc=%d):\n%s\n%s"
            % (" ".join(args[:3]), res["rc"], res["stdout"], res["stderr"])
        )
    return res


def git(*args, check=True):
    return run(["git"] + list(args), cwd=ROOT, check=check)


def gh(*args, check=True, timeout=180):
    return run(["gh"] + list(args), cwd=ROOT, check=check, timeout=timeout)


def safe_stage_files(rel_paths):
    allowed = []
    for rel in rel_paths:
        p = ROOT / rel
        if p.exists():
            allowed.append(rel)
    if not allowed:
        raise RuntimeError("Allowlisted files not found on disk — check staging allowlist.")
    git("add", "--", *allowed)

    staged_raw = git("diff", "--cached", "--name-only", "-z").stdout
    staged = [s for s in staged_raw.split("\0") if s]
    bad = [s for s in staged if FORBIDDEN_STAGED_RE.search(s)]
    for b in bad:
        git("rm", "--cached", "-f", "--", b, check=False)
        print("Unstaged forbidden local/secret file: %s" % b)

    tracked = [s for s in git("ls-files").stdout.splitlines() if s]
    bad_tracked = [s for s in tracked if FORBIDDEN_STAGED_RE.search(s)]
    if bad_tracked:
        raise RuntimeError("Refusing to release with forbidden files tracked in git: %s" % bad_tracked)
    return allowed


def ensure_git_repo():
    if not shutil.which("git") or not shutil.which("gh"):
        raise RuntimeError("Both git and gh must be on PATH (run release.py from WSL).")
    gh("auth", "status")

    if not (ROOT / ".git").exists():
        git("init", "-b", DEFAULT_BRANCH)
    else:
        cur = git("symbolic-ref", "--short", "HEAD", check=False).stdout.strip()
        if not cur:
            git("checkout", "-B", DEFAULT_BRANCH)
        elif cur != DEFAULT_BRANCH:
            print("Note: git branch is %s (not %s)." % (cur, DEFAULT_BRANCH))

    git("config", "core.fileMode", "false")
    if not git("config", "user.name", check=False).stdout.strip():
        git("config", "user.name", REPO_OWNER)
    if not git("config", "user.email", check=False).stdout.strip():
        git("config", "user.email", REPO_OWNER + "@users.noreply.github.com")

    git("config", "credential.helper", "", check=False)
    git("config", "--add", "credential.helper", "!gh auth git-credential")

    origin_url = git("remote", "get-url", "origin", check=False).stdout.strip()
    expected_remote = REPO_URL + ".git"
    if not origin_url:
        git("remote", "add", "origin", expected_remote)
    elif REPO_SLUG.lower() not in origin_url.lower():
        raise RuntimeError(
            "Existing origin remote %s does not point to %s. Refusing to push there."
            % (origin_url, expected_remote)
        )
    ensure_remote_repo()


def ensure_remote_repo():
    view = gh("repo", "view", REPO_SLUG, "--json", "nameWithOwner", check=False)
    if view.returncode != 0:
        print("Creating public GitHub repository %s ..." % REPO_SLUG)
        gh("repo", "create", REPO_SLUG, "--public", "--description", "Caye extensions by V's Extentions")


def publish_github(tag, zip_path, asset_name, title, notes, version):
    ensure_remote_repo()

    local_digest = sha256_zip(zip_path)
    rel_view = gh("release", "view", tag, "--repo", REPO_SLUG, "--json", "tagName", check=False)
    if rel_view.returncode == 0:
        print("GitHub release %s already exists — verifying existing assets before updating." % tag)
        assets_json = gh("release", "view", tag, "--repo", REPO_SLUG, "--json", "assets").stdout
        assets = json.loads(assets_json).get("assets", [])
        asset_names = [a.get("name") for a in assets]
        if asset_name in asset_names:
            with tempfile.TemporaryDirectory() as td:
                gh("release", "download", tag, "--repo", REPO_SLUG, "--pattern", asset_name, "--dir", td)
                remote_file = Path(td) / asset_name
                remote_digest = sha256_zip(remote_file)
                if remote_digest != local_digest:
                    raise RuntimeError(
                        "Tag %s already exists with a different archive digest (%s != %s). Bump version in manifest.json — never overwrite a published version."
                        % (tag, remote_digest, local_digest)
                    )
                print("Existing release asset digest matches local build (%s)." % local_digest)
        else:
            gh("release", "upload", tag, str(zip_path), "--repo", REPO_SLUG)
            gh("release", "edit", tag, "--repo", REPO_SLUG, "--title", title, "--notes", notes)
    else:
        gh(
            "release",
            "create",
            tag,
            str(zip_path),
            "--repo",
            REPO_SLUG,
            "--title",
            title,
            "--notes",
            notes,
            "--target",
            DEFAULT_BRANCH,
        )

    rel_after = json.loads(
        gh("release", "view", tag, "--repo", REPO_SLUG, "--json", "url,assets,tagName").stdout
    )
    if asset_name not in [a.get("name") for a in rel_after.get("assets", [])]:
        raise RuntimeError("Release %s exists but asset %s was not found." % (tag, asset_name))
    return rel_after["url"]


def verify_published(entry, asset_url):
    print("Verifying published listing and downloadable signed asset...")
    api_url = "https://api.github.com/repos/%s/contents/index.json?ref=%s&t=%d" % (
        REPO_SLUG,
        DEFAULT_BRANCH,
        int(time.time()),
    )
    req = urllib.request.Request(api_url, headers={"Accept": "application/vnd.github.raw+json", "User-Agent": "caye-extentions-release"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        remote_index = json.loads(resp.read().decode("utf-8"))

    if remote_index.get("publisher") != PUBLISHER:
        raise RuntimeError("Published index.json publisher mismatch: %r" % remote_index.get("publisher"))
    remote_entries = [r for r in remote_index.get("releases", []) if r.get("pluginId") == entry["pluginId"]]
    if not remote_entries:
        raise RuntimeError("Published index.json does not contain pluginId %s" % entry["pluginId"])
    re_e = remote_entries[0]
    for k in ("version", "digest", "url", "publisher"):
        if re_e.get(k) != entry[k]:
            raise RuntimeError("Published index.json mismatch on %s: %r != %r" % (k, re_e.get(k), entry[k]))

    raw_ok = False
    for _ in range(4):
        try:
            rurl = RAW_INDEX_URL + "?cb=%d" % int(time.time() * 1000)
            req_r = urllib.request.Request(rurl, headers={"User-Agent": "caye-extentions-release"})
            with urllib.request.urlopen(req_r, timeout=20) as rresp:
                rdata = json.loads(rresp.read().decode("utf-8"))
            raw_entries = [r for r in rdata.get("releases", []) if r.get("pluginId") == entry["pluginId"]]
            if raw_entries and raw_entries[0].get("digest") == entry["digest"]:
                raw_ok = True
                break
        except Exception as e:
            print("Raw listing check retry (%s)" % e)
        time.sleep(4)
    if not raw_ok:
        print("Note: GitHub API shows the new index.json; raw.githubusercontent.com CDN cache may take a minute to refresh.")

    with urllib.request.urlopen(asset_url, timeout=60) as aresp:
        zip_bytes = aresp.read()
    dl_digest = "sha256:" + hashlib.sha256(zip_bytes).hexdigest()
    if dl_digest != entry["digest"]:
        raise RuntimeError("Downloaded release asset digest %s != listing digest %s" % (dl_digest, entry["digest"]))
    with tempfile.NamedTemporaryFile(suffix=".caye.zip", delete=False) as tf:
        tf.write(zip_bytes)
        tmp_name = tf.name
    try:
        with zipfile.ZipFile(tmp_name) as z:
            names = z.namelist()
            if "signature.json" not in names or "manifest.json" not in names:
                raise RuntimeError("Downloaded zip missing required files: %s" % names)
            sig = json.loads(z.read("signature.json").decode("utf-8"))
            if sig.get("publisher") != PUBLISHER:
                raise RuntimeError("Downloaded signature publisher mismatch.")
    finally:
        os.unlink(tmp_name)
    print("Verified asset download digest and signature.json (%d bytes)." % len(zip_bytes))


def main():
    ap = argparse.ArgumentParser(description="Test, sign, and publish a Caye plugin in this repository.")
    ap.add_argument("--plugin", default="khinsider", choices=sorted(PLUGINS.keys()))
    ap.add_argument("--dry-run", action="store_true", help="Build, sign, and update local index.json only (no git/GitHub).")
    ap.add_argument("--notes", default=None, help="Override release notes in index.json and GitHub Release.")
    ap.add_argument("--key", default=os.environ.get("CAYE_RELEASE_KEY", DEFAULT_KEY_WSL), help="Path to Ed25519 private key file.")
    args = ap.parse_args()

    cfg = PLUGINS[args.plugin]
    plugin_dir = ROOT / cfg["dir"]
    manifest_path = plugin_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    if manifest.get("publisher") != PUBLISHER:
        raise RuntimeError("manifest publisher must be %r (got %r)." % (PUBLISHER, manifest.get("publisher")))
    if cfg.get("expectedId") and manifest.get("id") != cfg["expectedId"]:
        raise RuntimeError("manifest id must be %r (got %r)." % (cfg["expectedId"], manifest.get("id")))
    version = str(manifest.get("version", ""))
    if not SEMVER_RE.match(version):
        raise RuntimeError("Invalid semver version in manifest: %r" % version)
    notes = (args.notes or manifest.get("releaseNotes") or "").strip()
    if not notes:
        raise RuntimeError("Release notes are empty — set releaseNotes in manifest.json or pass --notes.")

    state_file = plugin_dir / ".caye-state.json"
    if state_file.exists():
        content = state_file.read_text(encoding="utf-8").strip()
        if content not in ("", "{}"):
            raise RuntimeError("%s is not empty — clean it before packing." % state_file)

    plugin_id = manifest["id"]
    tag = "%s-%s" % (plugin_id, version)
    asset_name = "%s.caye.zip" % tag
    asset_url = "%s/releases/download/%s/%s" % (REPO_URL, tag, asset_name)

    print("== [1/6] Contract test: package test ==")
    test_res = run_caye(["package", "test", "--dir", str(plugin_dir), "--limit", "10s", "--verbose"], timeout=90)
    if test_res["rc"] != 0 or "PASS" not in test_res["stdout"]:
        raise RuntimeError("package test failed:\n%s\n%s" % (test_res["stdout"], test_res["stderr"]))
    print("typed-contract PASS")

    print("== [2/6] Signed pack ==")
    key_path, key_created = ensure_signing_key(args.key)
    dist_dir = ROOT / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    zip_path = dist_dir / asset_name
    if zip_path.exists():
        zip_path.unlink()
    pack_res = caye_checked(
        ["package", "pack", "--dir", str(plugin_dir), "--out", str(zip_path), "--key", key_path],
        timeout=120,
    )
    print(pack_res["stdout"].strip())
    if "Signature: valid" not in pack_res["stdout"]:
        raise RuntimeError("Pack did not report 'Signature: valid' — refusing unsigned release.")
    if not zip_path.exists():
        raise RuntimeError("Pack succeeded but zip not found: %s" % zip_path)
    m = re.search(r"Digest:\s*(sha256:[0-9a-f]{64})", pack_res["stdout"])
    pack_digest = m.group(1) if m else None
    local_digest = sha256_zip(zip_path)
    if pack_digest and pack_digest != local_digest:
        raise RuntimeError("pack Digest %s != raw zip sha256 %s" % (pack_digest, local_digest))

    with zipfile.ZipFile(str(zip_path)) as z:
        names = z.namelist()
        for req_f in ("manifest.json", "backend.js", "LICENSE", "signature.json"):
            if req_f not in names:
                raise RuntimeError("Packed zip missing %s" % req_f)
        sig = json.loads(z.read("signature.json").decode("utf-8"))
        if sig.get("publisher") != PUBLISHER or not sig.get("key") or not sig.get("signature"):
            raise RuntimeError("Invalid signature.json contents.")

    print("== [3/6] package share ==")
    share_res = caye_checked(["package", "share", "--file", str(zip_path), "--url", asset_url], timeout=90)
    info = json.loads(share_res["stdout"].strip())
    if info.get("signature") != "valid":
        raise RuntimeError("share reported signature=%r (expected 'valid')" % info.get("signature"))
    if info.get("digest") != local_digest:
        raise RuntimeError("share digest %s != zip sha256 %s" % (info.get("digest"), local_digest))
    if info.get("downloadUrl") != asset_url or info.get("publisher") != PUBLISHER or info.get("version") != version:
        raise RuntimeError("share metadata mismatch: %s" % json.dumps({k: info.get(k) for k in ("downloadUrl", "publisher", "version")}))

    icon_rel, icon_ext = find_icon(plugin_id)
    if not (ROOT / icon_rel).exists():
        raise RuntimeError("Missing listing icon for %s (looked for %s.*)" % (plugin_id, plugin_id))

    entry = {
        "pluginId": info["id"],
        "name": info["name"],
        "version": info["version"],
        "url": asset_url,
        "digest": info["digest"],
        "publisher": info["publisher"],
        "sdk": info["sdk"],
        "description": manifest.get("description", ""),
        "notes": notes,
        "tags": cfg["tags"],
        "capabilities": cfg["capabilities"],
        "icon": RAW_ICON_BASE + "%s%s" % (plugin_id, icon_ext),
    }

    print("== [4/6] Updating local index.json ==")
    update_index_entry(entry)
    local_copy = ROOT / asset_name
    shutil.copyfile(str(zip_path), str(local_copy))
    print("Local signed package: %s" % local_copy)
    print("Digest: %s" % entry["digest"])

    if args.dry_run:
        print("== DRY RUN complete: index.json updated locally; git and GitHub steps skipped. ==")
        if key_created:
            print("Reminder: back up signing key at %s" % key_path)
        return 0

    print("== [5/6] Git commit & push ==")
    ensure_git_repo()
    rel_plugin = cfg["dir"]
    rel_files = [
        ".gitignore",
        "README.md",
        "index.json",
        "icons",
        "docs",
        "scripts",
        "tests",
        rel_plugin + "/manifest.json",
        rel_plugin + "/backend.js",
        rel_plugin + "/LICENSE",
        rel_plugin + "/assets",
    ]
    safe_stage_files(rel_files)

    diff_rc = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=str(ROOT)).returncode
    if diff_rc == 0:
        print("No staged changes — nothing to commit.")
    else:
        commit_msg = "Release %s %s" % (plugin_id, version)
        if git("rev-parse", "--verify", "HEAD", check=False).returncode != 0:
            commit_msg = "Initial V's Extentions repository (%s %s)" % (plugin_id, version)
        git("commit", "-m", commit_msg)

    push_res = git("push", "-u", "origin", DEFAULT_BRANCH, check=False)
    if push_res.returncode != 0:
        raise RuntimeError("git push failed:\n%s\n%s" % (push_res.stdout, push_res.stderr))
    print("Pushed %s to %s." % (DEFAULT_BRANCH, REPO_SLUG))

    print("== [6/6] GitHub Release & remote verification ==")
    rel_url = publish_github(tag, zip_path, asset_name, "%s %s" % (manifest.get("name", plugin_id), version), notes, version)
    verify_published(entry, asset_url)

    print("\nPublished successfully!")
    print("Repository: %s" % REPO_URL)
    print("Release:    %s" % rel_url)
    print("Asset:      %s" % asset_url)
    print("Listing:    %s" % RAW_INDEX_URL)
    if key_created:
        print("IMPORTANT: New signing key created at %s — back it up offline!" % key_path)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("RELEASE FAILED: %s" % e, file=sys.stderr)
        sys.exit(1)
