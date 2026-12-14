"""Unit tests for SQLite conversation history store and REST endpoints."""

import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("GOOGLE_API_KEY", "test-key")

from fastapi.testclient import TestClient

from app import history_db
from app.history_db import DEFAULT_TITLE, HistoryStore
from app.main import app


class TestHistoryStore(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test_conversations.db"
        self.store = HistoryStore(self.db_path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_create_upsert_autotitle_pin_rename_search_export_delete(self):
        c1 = self.store.create_conversation(mode="conversation", source_lang="vi", target_lang="en")
        self.assertEqual(c1["title"], DEFAULT_TITLE)
        self.assertFalse(c1["pinned"])

        # Upserting first meaningful message auto-titles the conversation
        saved = self.store.upsert_message(
            c1["id"],
            "m-1",
            turn_id="t-1",
            speaker="staff",
            original_text="Xin chào, tôi có thể kiểm tra màn hình MacBook giúp bạn không?",
            translated_text="Hello, may I inspect your MacBook screen for you?",
            source_lang="vi",
            target_lang="en",
            status="completed",
        )
        self.assertIsNotNone(saved)
        self.assertNotEqual(saved["conversationTitle"], DEFAULT_TITLE)
        self.assertIn("Xin chào", saved["conversationTitle"])

        # Second upsert with same msg_id updates in place without duplicating
        self.store.upsert_message(
            c1["id"],
            "m-1",
            turn_id="t-1",
            speaker="staff",
            original_text="Xin chào, tôi có thể kiểm tra màn hình MacBook giúp bạn không?",
            translated_text="Hello, can I inspect your MacBook screen?",
            source_lang="vi",
            target_lang="en",
            status="completed",
        )
        loaded = self.store.get_conversation(c1["id"])
        self.assertEqual(len(loaded["messages"]), 1)
        self.assertEqual(loaded["messages"][0]["translatedText"], "Hello, can I inspect your MacBook screen?")

        # Create second conversation and pin the first one -> pinned appears first
        c2 = self.store.create_conversation(title="Khách thay pin iPhone 15", mode="conversation")
        self.store.update_conversation(c1["id"], pinned=True, title="Khách sửa MacBook Pro")

        listed = self.store.list_conversations()
        self.assertEqual([c["id"] for c in listed], [c1["id"], c2["id"]])
        self.assertTrue(listed[0]["pinned"])
        self.assertEqual(listed[0]["title"], "Khách sửa MacBook Pro")

        # Search matches both title and message content (including Vietnamese without diacritics)
        found_by_msg = self.store.list_conversations(query="inspect your MacBook")
        self.assertEqual([c["id"] for c in found_by_msg], [c1["id"]])
        self.assertEqual(found_by_msg[0]["matchedMessageId"], "m-1")
        self.assertIn("inspect your MacBook", found_by_msg[0]["matchedSnippet"])

        found_vi_no_accents = self.store.list_conversations(query="man hinh")
        self.assertEqual([c["id"] for c in found_vi_no_accents], [c1["id"]])

        found_by_title = self.store.list_conversations(query="iPhone 15")
        self.assertEqual([c["id"] for c in found_by_title], [c2["id"]])

        # Export TXT contains both original & translated lines
        exported = self.store.export_txt(c1["id"])
        self.assertIsNotNone(exported)
        _, content = exported
        self.assertIn("Khách sửa MacBook Pro", content)
        self.assertIn("Hello, can I inspect your MacBook screen?", content)

        # Delete removes conversation and cascades messages
        self.assertTrue(self.store.delete_conversation(c1["id"]))
        self.assertIsNone(self.store.get_conversation(c1["id"]))
        self.assertFalse(self.store.delete_conversation(c1["id"]))


class TestHistoryAPI(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._orig_store = history_db.store
        history_db.store = HistoryStore(Path(self._tmp.name) / "api_test.db")
        self.client = TestClient(app)

    def tearDown(self):
        history_db.store = self._orig_store
        self._tmp.cleanup()

    def test_rest_crud_lifecycle(self):
        resp = self.client.post(
            "/api/conversations",
            json={"mode": "conversation", "sourceLang": "vi", "targetLang": "en"},
        )
        self.assertEqual(resp.status_code, 200)
        conv = resp.json()
        cid = conv["id"]

        put_resp = self.client.put(
            f"/api/conversations/{cid}/messages/turn-1",
            json={
                "turnId": "turn-1",
                "speaker": "guest",
                "originalText": "My screen is black",
                "translatedText": "Màn hình của tôi tối đen",
                "sourceLanguage": "en",
                "targetLanguage": "vi",
                "status": "completed",
            },
        )
        self.assertEqual(put_resp.status_code, 200)
        self.assertEqual(put_resp.json()["conversationTitle"], "Màn hình của tôi tối đen")

        patch_resp = self.client.patch(
            f"/api/conversations/{cid}",
            json={"pinned": True, "title": "Khách sửa màn hình đen"},
        )
        self.assertEqual(patch_resp.status_code, 200)
        self.assertTrue(patch_resp.json()["pinned"])

        list_resp = self.client.get("/api/conversations")
        self.assertEqual(list_resp.status_code, 200)
        self.assertEqual(len(list_resp.json()["conversations"]), 1)

        export_resp = self.client.get(f"/api/conversations/{cid}/export")
        self.assertEqual(export_resp.status_code, 200)
        self.assertIn("My screen is black", export_resp.text)

        del_resp = self.client.delete(f"/api/conversations/{cid}")
        self.assertEqual(del_resp.status_code, 200)
        self.assertEqual(self.client.get(f"/api/conversations/{cid}").status_code, 404)


if __name__ == "__main__":
    unittest.main()
