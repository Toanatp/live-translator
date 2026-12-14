"""SQLite persistence and REST API for Live Translator conversation history."""

from __future__ import annotations

import os
import sqlite3
import threading
import time
import unicodedata
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

DEFAULT_TITLE = "Hội thoại mới"
DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "conversations.db"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _fold_search(text: str) -> str:
    """Case- and Vietnamese-diacritic-insensitive normalization for search."""
    s = unicodedata.normalize("NFD", (text or "").lower())
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return s.replace("đ", "d")


def _extract_snippet(text: str, folded_q: str, max_len: int = 96) -> str:
    cleaned = " ".join((text or "").strip().split())
    if len(cleaned) <= max_len:
        return cleaned
    idx = _fold_search(cleaned).find(folded_q)
    if idx < 0:
        return cleaned[:max_len].rstrip() + "…"
    start = max(0, idx - 28)
    end = min(len(cleaned), start + max_len)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(cleaned) else ""
    return prefix + cleaned[start:end].strip() + suffix


def _auto_title_from_text(text: str, max_len: int = 44) -> str:
    cleaned = " ".join((text or "").strip().split())
    if not cleaned:
        return DEFAULT_TITLE
    if len(cleaned) <= max_len:
        return cleaned
    cut = cleaned[:max_len].rsplit(" ", 1)[0].strip()
    return (cut or cleaned[:max_len]).rstrip(".,;:!?") + "…"


class HistoryStore:
    """Thread-safe SQLite store for customer translation conversations."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        raw = db_path or os.environ.get("LIVE_TRANSLATOR_DB_PATH") or DEFAULT_DB_PATH
        self.db_path = Path(raw)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS conversations (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'conversation',
                    source_lang TEXT NOT NULL DEFAULT 'vi',
                    target_lang TEXT NOT NULL DEFAULT 'en',
                    pinned INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL,
                    turn_id TEXT NOT NULL,
                    speaker TEXT NOT NULL DEFAULT 'unknown',
                    speaker_manual INTEGER NOT NULL DEFAULT 0,
                    original_text TEXT NOT NULL DEFAULT '',
                    translated_text TEXT NOT NULL DEFAULT '',
                    source_lang TEXT NOT NULL DEFAULT '',
                    target_lang TEXT NOT NULL DEFAULT '',
                    timestamp INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'completed',
                    seq INTEGER NOT NULL DEFAULT 0,
                    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_conversations_order
                    ON conversations (pinned DESC, updated_at DESC);

                CREATE INDEX IF NOT EXISTS idx_messages_conv_seq
                    ON messages (conversation_id, seq ASC, timestamp ASC);
                """
            )

    @staticmethod
    def _conv_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "mode": row["mode"],
            "sourceLang": row["source_lang"],
            "targetLang": row["target_lang"],
            "pinned": bool(row["pinned"]),
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "messageCount": row["message_count"] if "message_count" in row.keys() else 0,
            "preview": row["preview"] if "preview" in row.keys() else "",
        }

    @staticmethod
    def _msg_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "conversationId": row["conversation_id"],
            "turnId": row["turn_id"],
            "speaker": row["speaker"],
            "speakerManual": bool(row["speaker_manual"]),
            "originalText": row["original_text"],
            "translatedText": row["translated_text"],
            "sourceLanguage": row["source_lang"],
            "targetLanguage": row["target_lang"],
            "timestamp": row["timestamp"],
            "status": row["status"],
            "isFinal": row["status"] == "completed",
            "seq": row["seq"],
        }

    def list_conversations(self, query: str = "", limit: int = 100) -> list[dict[str, Any]]:
        q = (query or "").strip()
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    c.*,
                    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                    COALESCE(
                        (SELECT CASE WHEN m.translated_text != '' THEN m.translated_text ELSE m.original_text END
                         FROM messages m WHERE m.conversation_id = c.id
                         ORDER BY m.seq DESC, m.timestamp DESC LIMIT 1),
                        ''
                    ) AS preview
                FROM conversations c
                ORDER BY c.pinned DESC, c.updated_at DESC
                LIMIT ?
                """,
                (500 if q else limit,),
            ).fetchall()

            if not q:
                return [self._conv_row_to_dict(r) for r in rows]

            folded_q = _fold_search(q)
            conv_ids = [r["id"] for r in rows]
            msg_map: dict[str, list[sqlite3.Row]] = {cid: [] for cid in conv_ids}
            if conv_ids:
                placeholders = ",".join("?" for _ in conv_ids)
                msg_rows = conn.execute(
                    f"""
                    SELECT id, conversation_id, original_text, translated_text, speaker, timestamp
                    FROM messages
                    WHERE conversation_id IN ({placeholders})
                    ORDER BY seq DESC, timestamp DESC
                    """,
                    conv_ids,
                ).fetchall()
                for m in msg_rows:
                    msg_map[m["conversation_id"]].append(m)

            results: list[dict[str, Any]] = []
            for r in rows:
                item = self._conv_row_to_dict(r)
                title_hit = folded_q in _fold_search(item["title"])
                matched_snippet = ""
                matched_msg_id = None
                for m in msg_map.get(item["id"], []):
                    orig = m["original_text"] or ""
                    trans = m["translated_text"] or ""
                    if folded_q in _fold_search(trans):
                        matched_snippet = _extract_snippet(trans, folded_q)
                        matched_msg_id = m["id"]
                        break
                    if folded_q in _fold_search(orig):
                        matched_snippet = _extract_snippet(orig, folded_q)
                        matched_msg_id = m["id"]
                        break

                if title_hit or matched_msg_id:
                    item["matchedSnippet"] = matched_snippet
                    item["matchedMessageId"] = matched_msg_id
                    results.append(item)
                    if len(results) >= limit:
                        break
            return results

    def create_conversation(
        self,
        title: str | None = None,
        mode: str = "conversation",
        source_lang: str = "vi",
        target_lang: str = "en",
        pinned: bool = False,
    ) -> dict[str, Any]:
        conv_id = "conv-" + uuid.uuid4().hex[:12]
        now = _now_ms()
        clean_title = (title or "").strip() or DEFAULT_TITLE
        clean_mode = "simul" if mode == "simul" else "conversation"
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO conversations (id, title, mode, source_lang, target_lang, pinned, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (conv_id, clean_title, clean_mode, source_lang, target_lang, int(pinned), now, now),
            )
            row = conn.execute(
                "SELECT *, 0 AS message_count, '' AS preview FROM conversations WHERE id = ?",
                (conv_id,),
            ).fetchone()
            return self._conv_row_to_dict(row)

    def get_conversation(self, conv_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                """
                SELECT c.*,
                       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                       '' AS preview
                FROM conversations c WHERE c.id = ?
                """,
                (conv_id,),
            ).fetchone()
            if not row:
                return None
            msgs = conn.execute(
                """
                SELECT * FROM messages
                WHERE conversation_id = ?
                ORDER BY seq ASC, timestamp ASC
                """,
                (conv_id,),
            ).fetchall()
            conv = self._conv_row_to_dict(row)
            conv["messages"] = [self._msg_row_to_dict(m) for m in msgs]
            return conv

    def update_conversation(
        self,
        conv_id: str,
        *,
        title: str | None = None,
        pinned: bool | None = None,
        mode: str | None = None,
        source_lang: str | None = None,
        target_lang: str | None = None,
    ) -> dict[str, Any] | None:
        fields: list[str] = []
        values: list[Any] = []
        if title is not None:
            clean = title.strip()
            if not clean:
                raise ValueError("Title cannot be empty")
            fields.append("title = ?")
            values.append(clean[:120])
        if pinned is not None:
            fields.append("pinned = ?")
            values.append(int(bool(pinned)))
        if mode is not None:
            fields.append("mode = ?")
            values.append("simul" if mode == "simul" else "conversation")
        if source_lang is not None:
            fields.append("source_lang = ?")
            values.append(source_lang[:20])
        if target_lang is not None:
            fields.append("target_lang = ?")
            values.append(target_lang[:20])

        if not fields:
            return self.get_conversation(conv_id)

        fields.append("updated_at = ?")
        values.append(_now_ms())
        values.append(conv_id)

        with self._lock, self._connect() as conn:
            cur = conn.execute(
                f"UPDATE conversations SET {', '.join(fields)} WHERE id = ?",
                values,
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                """
                SELECT c.*,
                       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                       '' AS preview
                FROM conversations c WHERE c.id = ?
                """,
                (conv_id,),
            ).fetchone()
            return self._conv_row_to_dict(row)

    def delete_conversation(self, conv_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,))
            return cur.rowcount > 0

    def upsert_message(
        self,
        conv_id: str,
        msg_id: str,
        *,
        turn_id: str,
        speaker: str = "unknown",
        speaker_manual: bool = False,
        original_text: str = "",
        translated_text: str = "",
        source_lang: str = "",
        target_lang: str = "",
        timestamp: int | None = None,
        status: str = "completed",
    ) -> dict[str, Any] | None:
        now = _now_ms()
        ts = timestamp if timestamp is not None else now
        clean_speaker = speaker if speaker in {"staff", "guest", "unknown"} else "unknown"
        with self._lock, self._connect() as conn:
            conv = conn.execute(
                "SELECT id, title FROM conversations WHERE id = ?",
                (conv_id,),
            ).fetchone()
            if not conv:
                return None

            existing = conn.execute(
                "SELECT seq FROM messages WHERE id = ? AND conversation_id = ?",
                (msg_id, conv_id),
            ).fetchone()
            if existing:
                seq = existing["seq"]
                conn.execute(
                    """
                    UPDATE messages
                    SET speaker = ?, speaker_manual = ?, original_text = ?, translated_text = ?,
                        source_lang = ?, target_lang = ?, timestamp = ?, status = ?
                    WHERE id = ? AND conversation_id = ?
                    """,
                    (
                        clean_speaker,
                        int(bool(speaker_manual)),
                        original_text,
                        translated_text,
                        source_lang,
                        target_lang,
                        ts,
                        status,
                        msg_id,
                        conv_id,
                    ),
                )
            else:
                max_seq = conn.execute(
                    "SELECT COALESCE(MAX(seq), 0) FROM messages WHERE conversation_id = ?",
                    (conv_id,),
                ).fetchone()[0]
                seq = max_seq + 1
                conn.execute(
                    """
                    INSERT INTO messages (
                        id, conversation_id, turn_id, speaker, speaker_manual,
                        original_text, translated_text, source_lang, target_lang,
                        timestamp, status, seq
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        msg_id,
                        conv_id,
                        turn_id,
                        clean_speaker,
                        int(bool(speaker_manual)),
                        original_text,
                        translated_text,
                        source_lang,
                        target_lang,
                        ts,
                        status,
                        seq,
                    ),
                )

            # Auto-name default conversations from the first meaningful utterance
            new_title = conv["title"]
            if conv["title"] == DEFAULT_TITLE:
                candidate = (
                    original_text
                    if clean_speaker == "staff"
                    else (translated_text or original_text)
                )
                if candidate and len(candidate.strip()) >= 2:
                    new_title = _auto_title_from_text(candidate)

            conn.execute(
                "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
                (new_title, now, conv_id),
            )
            row = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
            out = self._msg_row_to_dict(row)
            out["conversationTitle"] = new_title
            return out

    def export_txt(self, conv_id: str) -> tuple[str, str] | None:
        conv = self.get_conversation(conv_id)
        if not conv:
            return None
        lines = [
            f"Live Translator — {conv['title']}",
            f"Chế độ: {'Simul' if conv['mode'] == 'simul' else 'Hội thoại 2 chiều'} | {conv['sourceLang'].upper()} ⇄ {conv['targetLang'].upper()}",
            "-" * 56,
            "",
        ]
        for m in conv.get("messages", []):
            t = time.strftime("%H:%M:%S", time.localtime(m["timestamp"] / 1000))
            role = (
                "Nhân viên"
                if m["speaker"] == "staff"
                else ("Khách hàng" if m["speaker"] == "guest" else "Chưa rõ vai trò")
            )
            lines.append(f"[{t}] {role}")
            if m["speaker"] == "staff":
                if m["originalText"]:
                    lines.append(f"  Gốc:  {m['originalText']}")
                if m["translatedText"]:
                    lines.append(f"  Dịch: {m['translatedText']}")
            else:
                if m["translatedText"]:
                    lines.append(f"  Dịch: {m['translatedText']}")
                if m["originalText"]:
                    lines.append(f"  Gốc:  {m['originalText']}")
            lines.append("")
        return conv["title"], "\n".join(lines)


store = HistoryStore()
router = APIRouter(prefix="/api/conversations", tags=["conversations"])


class CreateConversationBody(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    mode: str = Field(default="conversation", max_length=20)
    sourceLang: str = Field(default="vi", max_length=20)
    targetLang: str = Field(default="en", max_length=20)


class UpdateConversationBody(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    pinned: bool | None = None
    mode: str | None = Field(default=None, max_length=20)
    sourceLang: str | None = Field(default=None, max_length=20)
    targetLang: str | None = Field(default=None, max_length=20)


class UpsertMessageBody(BaseModel):
    turnId: str = Field(min_length=1, max_length=80)
    speaker: str = Field(default="unknown", max_length=20)
    speakerManual: bool = False
    originalText: str = Field(default="", max_length=10000)
    translatedText: str = Field(default="", max_length=10000)
    sourceLanguage: str = Field(default="", max_length=20)
    targetLanguage: str = Field(default="", max_length=20)
    timestamp: int | None = None
    status: str = Field(default="completed", max_length=20)


@router.get("")
async def api_list_conversations(q: str = Query(default="", max_length=120)):
    return {"conversations": store.list_conversations(query=q)}


@router.post("")
async def api_create_conversation(body: CreateConversationBody):
    conv = store.create_conversation(
        title=body.title,
        mode=body.mode,
        source_lang=body.sourceLang,
        target_lang=body.targetLang,
    )
    return conv


@router.get("/{conv_id}")
async def api_get_conversation(conv_id: str):
    conv = store.get_conversation(conv_id)
    if not conv:
        raise HTTPException(404, "Conversation not found")
    return conv


@router.patch("/{conv_id}")
async def api_update_conversation(conv_id: str, body: UpdateConversationBody):
    try:
        conv = store.update_conversation(
            conv_id,
            title=body.title,
            pinned=body.pinned,
            mode=body.mode,
            source_lang=body.sourceLang,
            target_lang=body.targetLang,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    if not conv:
        raise HTTPException(404, "Conversation not found")
    return conv


@router.delete("/{conv_id}")
async def api_delete_conversation(conv_id: str):
    if not store.delete_conversation(conv_id):
        raise HTTPException(404, "Conversation not found")
    return {"deleted": True, "id": conv_id}


@router.put("/{conv_id}/messages/{msg_id}")
async def api_upsert_message(conv_id: str, msg_id: str, body: UpsertMessageBody):
    msg = store.upsert_message(
        conv_id,
        msg_id,
        turn_id=body.turnId,
        speaker=body.speaker,
        speaker_manual=body.speakerManual,
        original_text=body.originalText,
        translated_text=body.translatedText,
        source_lang=body.sourceLanguage,
        target_lang=body.targetLanguage,
        timestamp=body.timestamp,
        status=body.status,
    )
    if not msg:
        raise HTTPException(404, "Conversation not found")
    return msg


@router.get("/{conv_id}/export")
async def api_export_conversation(conv_id: str):
    exported = store.export_txt(conv_id)
    if not exported:
        raise HTTPException(404, "Conversation not found")
    _, content = exported
    return PlainTextResponse(
        content=content,
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{conv_id}.txt"'},
    )
