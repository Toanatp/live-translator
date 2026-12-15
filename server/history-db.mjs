/**
 * SQLite persistence and REST router for Live Translator conversation history.
 * Uses Node 22+'s built-in `node:sqlite` (zero native C++ rebuilds needed!).
 * 100% schema & API parity with app/history_db.py.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { getDbPath } from "./config-store.mjs";

export const DEFAULT_TITLE = "Hội thoại mới";

function foldSearch(text) {
  return (text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
}

function extractSnippet(text, foldedQ, maxLen = 96) {
  const cleaned = (text || "").trim().replace(/\s+/g, " ");
  if (cleaned.length <= maxLen) return cleaned;
  const idx = foldSearch(cleaned).indexOf(foldedQ);
  if (idx < 0) return cleaned.slice(0, maxLen).trimEnd() + "…";
  const start = Math.max(0, idx - 28);
  const end = Math.min(cleaned.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleaned.length ? "…" : "";
  return prefix + cleaned.slice(start, end).trim() + suffix;
}

function autoTitleFromText(text, maxLen = 44) {
  const cleaned = (text || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return DEFAULT_TITLE;
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = (lastSpace > 12 ? slice.slice(0, lastSpace) : slice).trim();
  return cut.replace(/[.,;:!?]+$/, "") + "…";
}

export class HistoryStore {
  constructor(dbPath = null) {
    this.dbPath = dbPath || getDbPath();
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this._initSchema();
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  _initSchema() {
    this.db.exec(`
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
    `);
  }

  static _convRow(row) {
    return {
      id: row.id,
      title: row.title,
      mode: row.mode,
      sourceLang: row.source_lang,
      targetLang: row.target_lang,
      pinned: Boolean(row.pinned),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      messageCount: Number(row.message_count ?? 0),
      preview: row.preview ?? "",
    };
  }

  static _msgRow(row) {
    return {
      id: row.id,
      conversationId: row.conversation_id,
      turnId: row.turn_id,
      speaker: row.speaker,
      speakerManual: Boolean(row.speaker_manual),
      originalText: row.original_text,
      translatedText: row.translated_text,
      sourceLanguage: row.source_lang,
      targetLanguage: row.target_lang,
      timestamp: Number(row.timestamp),
      status: row.status,
      isFinal: row.status === "completed",
      seq: Number(row.seq),
    };
  }

  listConversations(query = "", limit = 100) {
    const q = (query || "").trim();
    const rows = this.db
      .prepare(
        `SELECT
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
        LIMIT ?`
      )
      .all(q ? 500 : limit);

    if (!q) {
      return rows.map(HistoryStore._convRow);
    }

    const foldedQ = foldSearch(q);
    const convIds = rows.map((r) => r.id);
    const msgMap = new Map(convIds.map((cid) => [cid, []]));

    if (convIds.length) {
      const placeholders = convIds.map(() => "?").join(",");
      const msgRows = this.db
        .prepare(
          `SELECT id, conversation_id, original_text, translated_text, speaker, timestamp
           FROM messages
           WHERE conversation_id IN (${placeholders})
           ORDER BY seq DESC, timestamp DESC`
        )
        .all(...convIds);
      for (const m of msgRows) {
        const list = msgMap.get(m.conversation_id);
        if (list) list.push(m);
      }
    }

    const results = [];
    for (const r of rows) {
      const item = HistoryStore._convRow(r);
      const titleHit = foldSearch(item.title).includes(foldedQ);
      let matchedSnippet = "";
      let matchedMessageId = null;

      for (const m of msgMap.get(item.id) || []) {
        const orig = m.original_text || "";
        const trans = m.translated_text || "";
        if (foldSearch(trans).includes(foldedQ)) {
          matchedSnippet = extractSnippet(trans, foldedQ);
          matchedMessageId = m.id;
          break;
        }
        if (foldSearch(orig).includes(foldedQ)) {
          matchedSnippet = extractSnippet(orig, foldedQ);
          matchedMessageId = m.id;
          break;
        }
      }

      if (titleHit || matchedMessageId) {
        item.matchedSnippet = matchedSnippet;
        item.matchedMessageId = matchedMessageId;
        results.push(item);
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  createConversation({
    title = null,
    mode = "conversation",
    sourceLang = "vi",
    targetLang = "en",
    pinned = false,
  } = {}) {
    const convId = "conv-" + crypto.randomBytes(6).toString("hex");
    const now = Date.now();
    const cleanTitle = (title || "").trim() || DEFAULT_TITLE;
    const cleanMode = mode === "simul" ? "simul" : "conversation";
    this.db
      .prepare(
        `INSERT INTO conversations
          (id, title, mode, source_lang, target_lang, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(convId, cleanTitle, cleanMode, sourceLang, targetLang, pinned ? 1 : 0, now, now);

    const row = this.db
      .prepare("SELECT *, 0 AS message_count, '' AS preview FROM conversations WHERE id = ?")
      .get(convId);
    return HistoryStore._convRow(row);
  }

  getConversation(convId) {
    const row = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                '' AS preview
         FROM conversations c WHERE c.id = ?`
      )
      .get(convId);
    if (!row) return null;
    const msgs = this.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC, timestamp ASC"
      )
      .all(convId);
    const conv = HistoryStore._convRow(row);
    conv.messages = msgs.map(HistoryStore._msgRow);
    return conv;
  }

  updateConversation(convId, { title, pinned, mode, sourceLang, targetLang } = {}) {
    const fields = [];
    const values = [];
    if (title !== undefined && title !== null) {
      const clean = String(title).trim();
      if (!clean) throw new Error("Title cannot be empty");
      fields.push("title = ?");
      values.push(clean.slice(0, 120));
    }
    if (pinned !== undefined && pinned !== null) {
      fields.push("pinned = ?");
      values.push(pinned ? 1 : 0);
    }
    if (mode !== undefined && mode !== null) {
      fields.push("mode = ?");
      values.push(mode === "simul" ? "simul" : "conversation");
    }
    if (sourceLang !== undefined && sourceLang !== null) {
      fields.push("source_lang = ?");
      values.push(String(sourceLang).slice(0, 20));
    }
    if (targetLang !== undefined && targetLang !== null) {
      fields.push("target_lang = ?");
      values.push(String(targetLang).slice(0, 20));
    }

    if (!fields.length) return this.getConversation(convId);

    fields.push("updated_at = ?");
    values.push(Date.now());
    values.push(convId);

    const res = this.db
      .prepare(`UPDATE conversations SET ${fields.join(", ")} WHERE id = ?`)
      .run(...values);
    if (res.changes === 0) return null;

    const row = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                '' AS preview
         FROM conversations c WHERE c.id = ?`
      )
      .get(convId);
    return HistoryStore._convRow(row);
  }

  deleteConversation(convId) {
    const res = this.db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
    return res.changes > 0;
  }

  upsertMessage(
    convId,
    msgId,
    {
      turnId,
      speaker = "unknown",
      speakerManual = false,
      originalText = "",
      translatedText = "",
      sourceLanguage = "",
      targetLanguage = "",
      timestamp = null,
      status = "completed",
    } = {}
  ) {
    const conv = this.db
      .prepare("SELECT id, title FROM conversations WHERE id = ?")
      .get(convId);
    if (!conv) return null;

    const now = Date.now();
    const ts = timestamp !== null && timestamp !== undefined ? Number(timestamp) : now;
    const cleanSpeaker = ["staff", "guest", "unknown"].includes(speaker) ? speaker : "unknown";

    const existing = this.db
      .prepare("SELECT seq FROM messages WHERE id = ? AND conversation_id = ?")
      .get(msgId, convId);

    if (existing) {
      this.db
        .prepare(
          `UPDATE messages
           SET speaker = ?, speaker_manual = ?, original_text = ?, translated_text = ?,
               source_lang = ?, target_lang = ?, timestamp = ?, status = ?
           WHERE id = ? AND conversation_id = ?`
        )
        .run(
          cleanSpeaker,
          speakerManual ? 1 : 0,
          originalText,
          translatedText,
          sourceLanguage,
          targetLanguage,
          ts,
          status,
          msgId,
          convId
        );
    } else {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE conversation_id = ?")
        .get(convId);
      const seq = Number(maxRow.max_seq) + 1;
      this.db
        .prepare(
          `INSERT INTO messages (
            id, conversation_id, turn_id, speaker, speaker_manual,
            original_text, translated_text, source_lang, target_lang,
            timestamp, status, seq
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          msgId,
          convId,
          turnId || msgId,
          cleanSpeaker,
          speakerManual ? 1 : 0,
          originalText,
          translatedText,
          sourceLanguage,
          targetLanguage,
          ts,
          status,
          seq
        );
    }

    let newTitle = conv.title;
    if (conv.title === DEFAULT_TITLE) {
      const candidate =
        cleanSpeaker === "staff" ? originalText : translatedText || originalText;
      if (candidate && candidate.trim().length >= 2) {
        newTitle = autoTitleFromText(candidate);
      }
    }

    this.db
      .prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?")
      .run(newTitle, now, convId);

    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId);
    const out = HistoryStore._msgRow(row);
    out.conversationTitle = newTitle;
    return out;
  }

  exportTxt(convId) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const lines = [
      `Live Translator — ${conv.title}`,
      `Chế độ: ${conv.mode === "simul" ? "Simul" : "Hội thoại 2 chiều"} | ${conv.sourceLang.toUpperCase()} ⇄ ${conv.targetLang.toUpperCase()}`,
      "-".repeat(56),
      "",
    ];
    for (const m of conv.messages || []) {
      const d = new Date(m.timestamp);
      const t = d.toTimeString().slice(0, 8);
      const role =
        m.speaker === "staff"
          ? "Nhân viên"
          : m.speaker === "guest"
            ? "Khách hàng"
            : "Chưa rõ vai trò";
      lines.push(`[${t}] ${role}`);
      if (m.speaker === "staff") {
        if (m.originalText) lines.push(`  Gốc:  ${m.originalText}`);
        if (m.translatedText) lines.push(`  Dịch: ${m.translatedText}`);
      } else {
        if (m.translatedText) lines.push(`  Dịch: ${m.translatedText}`);
        if (m.originalText) lines.push(`  Gốc:  ${m.originalText}`);
      }
      lines.push("");
    }
    return { title: conv.title, content: lines.join("\n") };
  }
}

export function createHistoryRouter(store) {
  const router = express.Router();

  router.get("/", (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 120) : "";
    res.json({ conversations: store.listConversations(q) });
  });

  router.post("/", (req, res) => {
    const body = req.body || {};
    const conv = store.createConversation({
      title: typeof body.title === "string" ? body.title.slice(0, 120) : null,
      mode: typeof body.mode === "string" ? body.mode.slice(0, 20) : "conversation",
      sourceLang: typeof body.sourceLang === "string" ? body.sourceLang.slice(0, 20) : "vi",
      targetLang: typeof body.targetLang === "string" ? body.targetLang.slice(0, 20) : "en",
    });
    res.json(conv);
  });

  router.get("/:convId", (req, res) => {
    const conv = store.getConversation(req.params.convId);
    if (!conv) return res.status(404).json({ detail: "Conversation not found" });
    return res.json(conv);
  });

  router.patch("/:convId", (req, res) => {
    const body = req.body || {};
    try {
      const conv = store.updateConversation(req.params.convId, {
        title: body.title,
        pinned: body.pinned,
        mode: body.mode,
        sourceLang: body.sourceLang,
        targetLang: body.targetLang,
      });
      if (!conv) return res.status(404).json({ detail: "Conversation not found" });
      return res.json(conv);
    } catch (err) {
      return res.status(422).json({ detail: err.message });
    }
  });

  router.delete("/:convId", (req, res) => {
    if (!store.deleteConversation(req.params.convId)) {
      return res.status(404).json({ detail: "Conversation not found" });
    }
    return res.json({ deleted: true, id: req.params.convId });
  });

  router.put("/:convId/messages/:msgId", (req, res) => {
    const body = req.body || {};
    if (!body.turnId || typeof body.turnId !== "string") {
      return res.status(422).json({ detail: "turnId is required" });
    }
    const msg = store.upsertMessage(req.params.convId, req.params.msgId, {
      turnId: body.turnId.slice(0, 80),
      speaker: typeof body.speaker === "string" ? body.speaker.slice(0, 20) : "unknown",
      speakerManual: Boolean(body.speakerManual),
      originalText: typeof body.originalText === "string" ? body.originalText.slice(0, 10000) : "",
      translatedText:
        typeof body.translatedText === "string" ? body.translatedText.slice(0, 10000) : "",
      sourceLanguage:
        typeof body.sourceLanguage === "string" ? body.sourceLanguage.slice(0, 20) : "",
      targetLanguage:
        typeof body.targetLanguage === "string" ? body.targetLanguage.slice(0, 20) : "",
      timestamp: typeof body.timestamp === "number" ? body.timestamp : null,
      status: typeof body.status === "string" ? body.status.slice(0, 20) : "completed",
    });
    if (!msg) return res.status(404).json({ detail: "Conversation not found" });
    return res.json(msg);
  });

  router.get("/:convId/export", (req, res) => {
    const exported = store.exportTxt(req.params.convId);
    if (!exported) return res.status(404).json({ detail: "Conversation not found" });
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${req.params.convId}.txt"`);
    return res.send(exported.content);
  });

  return router;
}
