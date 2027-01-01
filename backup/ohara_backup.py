#!/usr/bin/env python3
"""Keep a private copy of Ohara's accounts and reading progress on this Mac,
and send a second copy to an Oracle server over SSH.

Firebase stays the live system. This only reads from it.

  python3 ohara_backup.py run       copy now
  python3 ohara_backup.py status    what is stored, and when it last ran
  python3 ohara_backup.py install   run every 15 minutes (macOS launchd)

Everything lives in ~/Ohara-data (readable only by you), never in the repo,
because the repo is public:
  config.json           settings, see backup/README.md
  service-account.json  Firebase key
  ohara.db              accounts, reading progress, ratings (SQLite)
  hash-config.json      Firebase's password-hash settings, kept on this Mac only

Passwords: Firebase never gives out the real password, only a salted hash, and
that hash is what is stored. Uses only the Python standard library and openssl.
"""
import base64
import contextlib
import datetime
import hashlib
import json
import os
import plistlib
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

HOME = os.path.expanduser(os.environ.get("OHARA_DATA", "~/Ohara-data"))
DB = os.path.join(HOME, "ohara.db")
LABEL = "xyz.imbex.ohara-backup"
KEEP_DAYS = 14
# Firebase sends this instead of the hash when the key may not read hashes.
REDACTED = base64.b64encode(b"REDACTED").decode()

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts(
  uid TEXT PRIMARY KEY, email TEXT, name TEXT, providers TEXT,
  password_hash TEXT, password_salt TEXT, disabled INTEGER,
  created_at INTEGER, last_login_at INTEGER, last_seen_at INTEGER);
CREATE TABLE IF NOT EXISTS progress(
  uid TEXT, novel TEXT, chapter REAL, title TEXT, read_at INTEGER,
  PRIMARY KEY(uid, novel));
CREATE TABLE IF NOT EXISTS ratings(
  uid TEXT, novel TEXT, stars INTEGER, PRIMARY KEY(uid, novel));
CREATE TABLE IF NOT EXISTS runs(at INTEGER, mac TEXT, oracle TEXT);
"""


# ── Firebase ──────────────────────────────────────────────────
def _b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def request_json(url, token=None, data=None):
    req = urllib.request.Request(url, data=data)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        # The body explains the failure; it holds no credentials.
        detail = e.read(600).decode("utf-8", "replace")
        raise RuntimeError(f"HTTP {e.code} from {urllib.parse.urlsplit(url).netloc}: {detail}") from None


def access_token(key_path):
    with open(key_path) as f:
        key = json.load(f)
    now = int(time.time())
    claims = {"iss": key["client_email"], "aud": key["token_uri"],
              "scope": "https://www.googleapis.com/auth/cloud-platform",
              "iat": now, "exp": now + 3600}
    body = ".".join(_b64(json.dumps(p).encode())
                    for p in ({"alg": "RS256", "typ": "JWT"}, claims))
    with tempfile.NamedTemporaryFile("w") as pem:  # created 0600
        pem.write(key["private_key"])
        pem.flush()
        sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", pem.name],
                             input=body.encode(), stdout=subprocess.PIPE, check=True).stdout
    form = urllib.parse.urlencode({
        "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
        "assertion": f"{body}.{_b64(sig)}"}).encode()
    return request_json(key["token_uri"], data=form)["access_token"], key["project_id"]


def pages(url, token, field):
    """Yield items from every page. Any failed page raises, so a partial
    download is never mistaken for the whole list."""
    page = ""
    while True:
        res = request_json(url + (f"&{page}" if page else ""), token)
        yield from res.get(field, [])
        nxt = res.get("nextPageToken")
        if not nxt:
            return
        name = "nextPageToken" if "accounts:batchGet" in url else "pageToken"
        page = urllib.parse.urlencode({name: nxt})


def plain(value):
    """Firestore's typed JSON -> ordinary Python values."""
    kind, v = next(iter(value.items()))
    if kind == "mapValue":
        return {k: plain(x) for k, x in v.get("fields", {}).items()}
    if kind == "arrayValue":
        return [plain(x) for x in v.get("values", [])]
    if kind == "integerValue":
        return int(v)
    return v


def fetch(cfg):
    token, project = access_token(os.path.expanduser(
        cfg.get("service_account", os.path.join(HOME, "service-account.json"))))
    accounts = list(pages(
        f"https://identitytoolkit.googleapis.com/v1/projects/{project}/accounts:batchGet?maxResults=500",
        token, "users"))
    db = urllib.parse.quote(cfg.get("database", "default"), safe="()")
    docs = {}
    for doc in pages(f"https://firestore.googleapis.com/v1/projects/{project}"
                     f"/databases/{db}/documents/users?pageSize=300", token, "documents"):
        docs[doc["name"].rsplit("/", 1)[1]] = {k: plain(v) for k, v in doc.get("fields", {}).items()}
    try:
        conf = request_json(f"https://identitytoolkit.googleapis.com/admin/v2/projects/{project}/config", token)
        hash_config = conf.get("signIn", {}).get("hashConfig")
    except RuntimeError as e:
        print("Warning: could not read the password-hash settings:", e, file=sys.stderr)
        hash_config = None
    return accounts, docs, hash_config


# ── Mac copy ──────────────────────────────────────────────────
@contextlib.contextmanager
def database():
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    os.chmod(HOME, 0o700)
    con = sqlite3.connect(DB)
    try:
        os.chmod(DB, 0o600)
        con.executescript(SCHEMA)
        with con:
            yield con
    finally:
        con.close()


def store(con, accounts, docs, now):
    """Add and update, never delete: an empty or broken answer from Firebase
    cannot wipe the copy. Rows gone from Firebase keep an old last_seen_at."""
    redacted = 0
    for a in accounts:
        pw, salt = a.get("passwordHash"), a.get("salt")
        if pw == REDACTED:
            pw = salt = None
            redacted += 1
        con.execute(
            """INSERT INTO accounts VALUES(?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(uid) DO UPDATE SET email=excluded.email, name=excluded.name,
                 providers=excluded.providers,
                 password_hash=COALESCE(excluded.password_hash, password_hash),
                 password_salt=COALESCE(excluded.password_salt, password_salt),
                 disabled=excluded.disabled, created_at=excluded.created_at,
                 last_login_at=excluded.last_login_at, last_seen_at=excluded.last_seen_at""",
            (a["localId"], a.get("email"), a.get("displayName"),
             ",".join(p.get("providerId", "") for p in a.get("providerUserInfo", [])),
             pw, salt, int(bool(a.get("disabled"))),
             int(a.get("createdAt") or 0), int(a.get("lastLoginAt") or 0), now))
    for uid, doc in docs.items():
        for novel, p in (doc.get("progress") or {}).items():
            if not isinstance(p, dict):
                continue
            con.execute(
                """INSERT INTO progress VALUES(?,?,?,?,?)
                   ON CONFLICT(uid, novel) DO UPDATE SET chapter=excluded.chapter,
                     title=excluded.title, read_at=excluded.read_at
                   WHERE excluded.read_at >= progress.read_at""",
                (uid, novel, p.get("chapter"), p.get("title"), int(p.get("timestamp") or 0)))
        for novel, stars in (doc.get("ratings") or {}).items():
            con.execute("INSERT OR REPLACE INTO ratings VALUES(?,?,?)", (uid, novel, stars))
    return redacted


def write_private(path, text):
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(path + ".tmp", path)


# ── Oracle copy ───────────────────────────────────────────────
def send_to_oracle(cfg):
    """Stream a consistent snapshot over SSH, check its checksum on the far
    side, then swap it in. Keeps one file per day for KEEP_DAYS days."""
    o = cfg["oracle"]
    folder = o.get("folder", "ohara-data")
    if not re.fullmatch(r"[\w./-]+", folder) or folder.startswith("-"):
        raise RuntimeError("oracle.folder may only contain letters, digits and . _ / -")
    with tempfile.TemporaryDirectory() as tmp:
        snap = os.path.join(tmp, "snap.db")
        src, dst = sqlite3.connect(DB), sqlite3.connect(snap)
        try:
            src.backup(dst)
        finally:
            src.close()
            dst.close()
        with open(snap, "rb") as f:
            data = f.read()
    digest = hashlib.sha256(data).hexdigest()
    name = f"ohara-{datetime.date.today().isoformat()}.db"
    remote = (
        f"set -e; umask 077; mkdir -p {folder}; chmod 700 {folder}; cd {folder}; "
        f"cat > incoming.tmp; echo '{digest}  incoming.tmp' | sha256sum -c - >/dev/null; "
        f"mv incoming.tmp {name}; ln -sfn {name} latest.db; "
        f"ls -1 ohara-????-??-??.db | sort -r | tail -n +{KEEP_DAYS + 1} | xargs -r rm -f --; "
        f"echo stored")
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20"]
    if o.get("key"):
        cmd += ["-i", os.path.expanduser(o["key"])]
    if o.get("port"):
        cmd += ["-p", str(int(o["port"]))]
    cmd += ["--", o["host"], "sh -c " + shlex.quote(remote)]
    res = subprocess.run(cmd, input=data, capture_output=True, timeout=180)
    if res.returncode or b"stored" not in res.stdout:
        raise RuntimeError("Oracle copy failed: " + res.stderr.decode("utf-8", "replace").strip()[-400:])


# ── Commands ──────────────────────────────────────────────────
def load_config():
    path = os.path.join(HOME, "config.json")
    if not os.path.exists(path):
        return {}
    with open(path) as f:
        return json.load(f)


def cmd_run():
    cfg, now = load_config(), int(time.time() * 1000)
    mac = oracle = "ok"
    try:
        accounts, docs, hash_config = fetch(cfg)
        with database() as con:
            redacted = store(con, accounts, docs, now)
        if hash_config:
            write_private(os.path.join(HOME, "hash-config.json"), json.dumps(hash_config, indent=2))
        print(f"Mac: {len(accounts)} accounts, {len(docs)} readers with saved progress")
        if redacted:
            print(f"Warning: this key may not read password hashes ({redacted} accounts)", file=sys.stderr)
    except Exception as e:
        mac = f"failed: {e}"
        print("Mac copy failed:", e, file=sys.stderr)
    if not cfg.get("oracle", {}).get("host"):
        oracle = "not set up"
    elif mac != "ok":
        oracle = "skipped"
    else:
        try:
            send_to_oracle(cfg)
        except Exception as e:
            oracle = f"failed: {e}"
            print(e, file=sys.stderr)
    print("Oracle:", oracle)
    with database() as con:
        con.execute("INSERT INTO runs VALUES(?,?,?)", (now, mac, oracle))
        con.execute("DELETE FROM runs WHERE at < ?", (now - 90 * 86400_000,))
    return 0 if mac == "ok" and oracle in ("ok", "not set up") else 1


def cmd_status():
    with database() as con:
        for table in ("accounts", "progress", "ratings"):
            print(f"{table}: {con.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]}")
        row = con.execute("SELECT at, mac, oracle FROM runs ORDER BY at DESC LIMIT 1").fetchone()
    if row:
        when = datetime.datetime.fromtimestamp(row[0] / 1000).strftime("%Y-%m-%d %H:%M")
        print(f"last run: {when}  Mac: {row[1]}  Oracle: {row[2]}")
    else:
        print("last run: never")
    return 0


def cmd_install():
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    os.chmod(HOME, 0o700)
    # Run from a private copy, so a git pull in the public repo cannot
    # silently change what runs with the Firebase key.
    script = os.path.join(HOME, "ohara_backup.py")
    if os.path.abspath(__file__) != script:
        shutil.copyfile(os.path.abspath(__file__), script)
    agents = os.path.expanduser("~/Library/LaunchAgents")
    os.makedirs(agents, exist_ok=True)
    plist = os.path.join(agents, LABEL + ".plist")
    log = os.path.join(HOME, "backup.log")
    with open(plist, "wb") as f:
        plistlib.dump({
            "Label": LABEL, "ProgramArguments": [sys.executable, script, "run"],
            "StartInterval": 900, "RunAtLoad": True, "Umask": 0o077,
            "StandardOutPath": log, "StandardErrorPath": log,
            "EnvironmentVariables": {"OHARA_DATA": HOME,
                                     "PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"},
        }, f)
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True)
    subprocess.run(["launchctl", "bootstrap", domain, plist], check=True)
    print("Installed. It runs every 15 minutes while the Mac is awake.")
    return 0


if __name__ == "__main__":
    commands = {"run": cmd_run, "status": cmd_status, "install": cmd_install}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    sys.exit(commands[sys.argv[1]]())
