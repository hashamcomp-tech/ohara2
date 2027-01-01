"""Run with: python -m unittest discover tests"""
import contextlib
import io
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backup"))
import ohara_backup as b

ACCOUNT = {"localId": "u1", "email": "a@b.test", "passwordHash": "HASH", "salt": "SALT",
           "providerUserInfo": [{"providerId": "password"}], "createdAt": "1000", "lastLoginAt": "2000"}


def doc(chapter, ts):
    return {"progress": {"nov": {"chapter": chapter, "title": "T", "timestamp": ts}}, "ratings": {"nov": 4}}


class BackupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        home = os.path.join(self.tmp, "data")
        for name, value in (("HOME", home), ("DB", os.path.join(home, "ohara.db"))):
            p = mock.patch.object(b, name, value)
            p.start()
            self.addCleanup(p.stop)

    def run_with(self, accounts, docs, cfg=None):
        out = io.StringIO()
        with mock.patch.object(b, "fetch", return_value=(accounts, docs, {"signerKey": "K"})), \
             mock.patch.object(b, "load_config", return_value=cfg or {}), \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return b.cmd_run()

    def query(self, sql, path=None):
        with contextlib.closing(sqlite3.connect(path or b.DB)) as con:
            return con.execute(sql).fetchall()

    def test_stores_privately(self):
        self.assertEqual(self.run_with([ACCOUNT], {"u1": doc(7, 50)}), 0)
        self.assertEqual(self.query("SELECT email, password_hash FROM accounts"), [("a@b.test", "HASH")])
        self.assertEqual(self.query("SELECT chapter FROM progress"), [(7,)])
        self.assertEqual(stat.S_IMODE(os.stat(b.HOME).st_mode), 0o700)
        for f in (b.DB, os.path.join(b.HOME, "hash-config.json")):
            self.assertEqual(stat.S_IMODE(os.stat(f).st_mode), 0o600)

    def test_empty_redacted_and_older_data_do_not_erase(self):
        self.run_with([ACCOUNT], {"u1": doc(7, 50)})
        self.run_with([{**ACCOUNT, "passwordHash": b.REDACTED}], {"u1": doc(3, 10)})
        self.run_with([], {})
        self.assertEqual(self.query("SELECT password_hash FROM accounts"), [("HASH",)])
        self.assertEqual(self.query("SELECT chapter FROM progress"), [(7,)])

    def test_failure_is_recorded(self):
        with mock.patch.object(b, "fetch", side_effect=RuntimeError("boom")), \
             mock.patch.object(b, "load_config", return_value={"oracle": {"host": "h"}}), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(b.cmd_run(), 1)
        self.assertEqual(self.query("SELECT mac, oracle FROM runs"), [("failed: boom", "skipped")])

    def test_pages_and_firestore_values(self):
        replies = [{"users": [1], "nextPageToken": "x"}, {"users": [2]}]
        with mock.patch.object(b, "request_json", side_effect=replies) as r:
            self.assertEqual(list(b.pages("https://h/accounts:batchGet?maxResults=1", "t", "users")), [1, 2])
        self.assertIn("nextPageToken=x", r.call_args[0][0])
        self.assertEqual(b.plain({"mapValue": {"fields": {"a": {"integerValue": "5"}, "b": {"doubleValue": 1.5}}}}),
                         {"a": 5, "b": 1.5})

    def test_oracle_copy_runs_the_real_remote_script(self):
        # A fake ssh that runs the remote command in a local folder.
        bin_dir, server = os.path.join(self.tmp, "bin"), os.path.join(self.tmp, "server")
        os.makedirs(bin_dir)
        os.makedirs(os.path.join(server, "ohara-data"))
        for d in range(1, 21):
            open(os.path.join(server, "ohara-data", f"ohara-2020-01-{d:02}.db"), "w").close()
        ssh = os.path.join(bin_dir, "ssh")
        with open(ssh, "w") as f:
            f.write(f'#!/bin/sh\ncd "{server}"\nfor c; do :; done\nexec sh -c "$c"\n')
        os.chmod(ssh, 0o755)
        with mock.patch.dict(os.environ, {"PATH": bin_dir + ":" + os.environ["PATH"]}):
            code = self.run_with([ACCOUNT], {"u1": doc(7, 50)}, {"oracle": {"host": "me@srv"}})
        self.assertEqual(code, 0)
        folder = os.path.join(server, "ohara-data")
        latest = os.path.join(folder, "latest.db")
        self.assertEqual(self.query("SELECT email FROM accounts", latest), [("a@b.test",)])
        self.assertEqual(stat.S_IMODE(os.stat(latest).st_mode), 0o600)
        self.assertEqual(len([f for f in os.listdir(folder) if f.startswith("ohara-")]), b.KEEP_DAYS)
        with open(latest, "rb") as f:
            self.assertNotIn(b"signerKey", f.read())

    def test_token_signature_is_valid(self):
        key, pub = os.path.join(self.tmp, "k.pem"), os.path.join(self.tmp, "p.pem")
        subprocess.run(["openssl", "genrsa", "-out", key, "2048"], check=True, capture_output=True)
        subprocess.run(["openssl", "rsa", "-in", key, "-pubout", "-out", pub], check=True, capture_output=True)
        sa = os.path.join(self.tmp, "sa.json")
        with open(key) as k, open(sa, "w") as f:
            json.dump({"client_email": "x@y", "token_uri": "https://t/", "project_id": "p", "private_key": k.read()}, f)
        with mock.patch.object(b, "request_json", return_value={"access_token": "T"}) as r:
            self.assertEqual(b.access_token(sa), ("T", "p"))
        jwt = b.urllib.parse.parse_qs(r.call_args[1]["data"].decode())["assertion"][0]
        body, sig = jwt.rsplit(".", 1)
        sig_path = os.path.join(self.tmp, "sig")
        with open(sig_path, "wb") as f:
            f.write(b.base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)))
        subprocess.run(["openssl", "dgst", "-sha256", "-verify", pub, "-signature", sig_path],
                       input=body.encode(), check=True, capture_output=True)


if __name__ == "__main__":
    unittest.main()
