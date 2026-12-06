import json
import tempfile
import unittest
from unittest.mock import patch, MagicMock
from pathlib import Path
from td_api_client import TDClient

STAMP="2026-10-26T12:00:00Z"
ITEM={"id":"a","text":"中文","sizeLevel":2,"baseWeight":0.5}
SNAP={"schemaVersion":1,"generatedAt":STAMP,"topics":[{"topicId":"ai-menu","name":"AI 菜單","items":[ITEM]}]}

class TestCache(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.path=Path(self.tmp.name)/"cache.json"
        self.default=Path(self.tmp.name)/"default.json"
        self.default.write_text(json.dumps(SNAP),encoding="utf-8")
        self.client=TDClient(self.path,self.default)
    def tearDown(self):
        self.client.close()
        self.tmp.cleanup()
    def test_public_http_request_without_token(self):
        self.client.base_url="https://example.invalid"
        response=MagicMock()
        response.status=200
        response.read.return_value=json.dumps(SNAP).encode("utf-8")
        with patch("td_api_client.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value=response
            self.assertEqual(self.client._request("/api/v1/snapshot"),SNAP)
            req=opener.return_value.open.call_args.args[0]
            self.assertIsNone(req.get_header("Authorization"))
            self.assertEqual(req.get_header("Accept"),"application/json")
    def test_startup_fallback_and_network(self):
        self.assertEqual(self.client.source,"default")
        self.client._request=lambda _: SNAP
        self.assertTrue(self.client.start_sync().result(timeout=2)["ok"])
        self.assertTrue(self.path.exists())
        self.assertEqual(self.client.get_topic("ai-menu")["items"],[ITEM])
    def test_failed_response_preserves_cache(self):
        self.client._request=lambda _: SNAP
        self.assertTrue(self.client.start_sync().result(timeout=2)["ok"])
        original=self.path.read_bytes()
        self.client._request=lambda _: {"schemaVersion":99}
        self.assertFalse(self.client.refresh_topic("ai-menu").result(timeout=2)["ok"])
        self.assertEqual(self.path.read_bytes(),original)
        self.assertEqual(self.client.source,"cache")
    def test_event_partial_refresh(self):
        self.client._request=lambda _: {"schemaVersion":1,"topicId":"ai-menu","generatedAt":"2026-10-27T12:00:00Z","items":[]}
        self.assertTrue(self.client.refresh_topic("ai-menu").result(timeout=2)["ok"])
        self.assertEqual(self.client.get_topic("ai-menu")["items"],[])
        self.assertEqual(self.client.get_snapshot()["generatedAt"],STAMP)
    def test_corrupt_cache_uses_default(self):
        self.path.write_text("{broken",encoding="utf-8")
        c=TDClient(self.path,self.default)
        try:
            self.assertEqual(c.source,"default")
        finally:
            c.close()
    def test_no_cache_or_default(self):
        c=TDClient(self.path)
        try:
            self.assertEqual(c.source,"unavailable")
            self.assertIsNone(c.get_topic("ai-menu"))
            c._request=lambda _: (_ for _ in ()).throw(OSError())
            self.assertFalse(c.start_sync().result(timeout=2)["ok"])
        finally:
            c.close()

if __name__=="__main__":
    unittest.main()
