"""Run with: python -m unittest discover tests"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ohara
import scrape_catalog


class FakeBlob:
    """In-memory Blob store. `status` forces every read to that HTTP status."""

    def __init__(self, files=None, status=None):
        self.files, self.status, self.reads = dict(files or {}), status, 0

    def get(self, url, **_):
        self.reads += 1
        path = url.split("blob.test/")[1]
        resp = ohara.requests.Response()
        resp.status_code = self.status or (200 if path in self.files else 404)
        resp._content = json.dumps(self.files.get(path)).encode()
        return resp

    def put(self, path, obj):
        self.files[path] = json.loads(json.dumps(obj))


class Base:
    mod = None

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        out = contextlib.redirect_stdout(io.StringIO())
        out.__enter__()
        self.addCleanup(out.__exit__, None, None, None)

    def use_blob(self, blob):
        for target, name, value in [
            (self.mod, "BLOB_TOKEN", "x"),
            (self.mod, "_blob_base_url", "https://blob.test"),
            (self.mod, "cloud_upload_json", blob.put),
            (self.mod.requests, "get", blob.get),
            (self.mod.time, "sleep", lambda _: None),
        ]:
            p = mock.patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        return blob

    # ── cloud index safety ──
    def test_failed_read_never_overwrites_cloud_files(self):
        files = {"data/index.json": {"novels": [{"slug": "old", "title": "Old"}]},
                 "data/old/meta.json": {"slug": "old", "title": "Old", "chapters": [{"num": 1, "title": "a"}]}}
        for status in (403, 500, 503):
            blob = self.use_blob(FakeBlob(files, status))
            self.mod.cloud_upsert_index("new", "New", 5)
            self.assertIsNone(self.mod.cloud_upsert_novel_meta("old", "Old", [(2, "b")]))
            self.assertFalse(self.mod.cloud_delete_novel("old"))
            self.assertEqual(blob.files, files)

    def test_failed_read_is_retried_then_raised(self):
        blob = self.use_blob(FakeBlob(status=503))
        with self.assertRaises(self.mod.CloudReadError):
            self.mod.cloud_download_json("data/index.json")
        self.assertEqual(blob.reads, 3)

    def test_missing_index_is_created_and_existing_is_merged(self):
        blob = self.use_blob(FakeBlob())
        self.mod.cloud_upsert_index("a", "A", 1)
        self.mod.cloud_upsert_index("b", "B", 2)
        self.assertEqual([n["slug"] for n in blob.files["data/index.json"]["novels"]], ["a", "b"])

    def test_update_survives_unreadable_cloud(self):
        self.use_blob(FakeBlob(status=503))
        with mock.patch.object(self.mod, "scrape_novel") as scrape:
            self.mod.update_all_local_novels(cloud=True, cloud_only=True)
        scrape.assert_not_called()

    # ── chapter counts ──
    def test_retry_updates_index_count_and_keeps_title(self):
        self.mod.upsert_novel_meta("s", "The Real Title", [(1, "one"), (3, "three")])
        self.mod.upsert_site_index("s", "The Real Title", 2)
        self.mod.log_failed_chapter("s", 2, "http://x/2", "err")
        with mock.patch.object(self.mod, "scrape_chapter", lambda t: (t[0], "two", "Text.", True)):
            self.mod.retry_failed_chapters()
        with open("docs/data/index.json") as f:
            entry = json.load(f)["novels"][0]
        self.assertEqual((entry["title"], entry["totalChapters"]), ("The Real Title", 3))
        with open("docs/data/s/meta.json") as f:
            self.assertEqual(json.load(f)["title"], "The Real Title")

    # ── text cleanup ──
    def test_cleanup_keeps_story_text(self):
        for line in ['The webnovel ended.', '"Visit me.com"', "He opened Ama.com again."]:
            self.assertEqual(self.mod.clean_text(line), line)
        self.assertEqual(self.mod._nf_clean_text("“Run!”"), "“Run!”")

    def test_cleanup_drops_site_notices(self):
        for line in ["Read at freewebnovel.com", "Visit webnovel.com for more", "www.example.com",
                     "https://example.com/novel"]:
            self.assertEqual(self.mod.clean_text(line), "")


class OharaTests(Base, unittest.TestCase):
    mod = ohara

    def test_update_chapternames_syncs_to_cloud(self):
        blob = self.use_blob(FakeBlob())
        ohara.upsert_novel_meta("s", "S", [(1, "old")])
        info = {"total": 1, "cover": "http://c", "title": "S", "tags": ["Action"]}
        with mock.patch.object(ohara, "get_novel_page_info", return_value=info), \
             mock.patch.object(ohara, "fwn_get_chapter_list", return_value=[(1, "new")]):
            self.assertTrue(ohara.scrape_novel("https://freewebnovel.com/novel/s",
                                               cloud=True, update_chapternames=True))
        meta = blob.files["data/s/meta.json"]
        self.assertEqual(meta["chapters"], [{"num": 1, "title": "new"}])
        self.assertEqual((meta["cover"], meta["tags"]), ("http://c", ["Action"]))


class ScrapeCatalogTests(Base, unittest.TestCase):
    mod = scrape_catalog


if __name__ == "__main__":
    unittest.main()
