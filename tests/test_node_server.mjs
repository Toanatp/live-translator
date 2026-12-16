import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createLiveTranslatorServer } from "../server/server.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lt-node-test-"));
const dbPath = path.join(tmpDir, "test.db");

let srv;
let baseUrl;
let wsBase;

test.before(async () => {
  srv = createLiveTranslatorServer({ dbPath, authEnabled: false });
  const { port } = await srv.start(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("health, languages, glossary, and cached voice preview endpoints work", async () => {
  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.runtime, "node");

  const langs = await (await fetch(`${baseUrl}/api/languages`)).json();
  assert.equal(Object.keys(langs.voices).length, 30);
  assert.equal(langs.autoDetectCode, "auto");
  assert.ok("vi" in langs.languages);
  assert.ok("en" in langs.languages);

  const glossary = await (await fetch(`${baseUrl}/api/glossary/defaults`)).json();
  assert.ok(Array.isArray(glossary.pairs));

  const voiceResp = await fetch(`${baseUrl}/api/voice-preview/Puck`);
  assert.equal(voiceResp.status, 200);
  assert.equal(voiceResp.headers.get("content-type"), "audio/mpeg");
  const buf = Buffer.from(await voiceResp.arrayBuffer());
  assert.ok(buf.length > 10000);
});

test("conversations CRUD, auto-title, Vietnamese search, pin, and TXT export work", async () => {
  const created = await (
    await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "conversation", sourceLang: "vi", targetLang: "en" }),
    })
  ).json();
  assert.ok(created.id.startsWith("conv-"));

  const msg = await (
    await fetch(`${baseUrl}/api/conversations/${created.id}/messages/turn-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        turnId: "turn-1",
        speaker: "staff",
        originalText: "Xin chào, màn hình điện thoại bị vỡ ạ?",
        translatedText: "Hello, is your phone screen cracked?",
        sourceLanguage: "vi",
        targetLanguage: "en",
        status: "completed",
      }),
    })
  ).json();
  assert.ok(msg.conversationTitle.includes("Xin chào"));

  const pinned = await (
    await fetch(`${baseUrl}/api/conversations/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: true }),
    })
  ).json();
  assert.equal(pinned.pinned, true);

  // Diacritic-insensitive search ("man hinh")
  const search = await (
    await fetch(`${baseUrl}/api/conversations?q=${encodeURIComponent("man hinh")}`)
  ).json();
  assert.equal(search.conversations.length, 1);
  assert.equal(search.conversations[0].id, created.id);
  assert.equal(search.conversations[0].matchedMessageId, "turn-1");

  const txtResp = await fetch(`${baseUrl}/api/conversations/${created.id}/export`);
  assert.equal(txtResp.status, 200);
  const txt = await txtResp.text();
  assert.ok(txt.includes("Nhân viên"));
  assert.ok(txt.includes("Hello, is your phone screen cracked?"));

  const del = await (
    await fetch(`${baseUrl}/api/conversations/${created.id}`, { method: "DELETE" })
  ).json();
  assert.equal(del.deleted, true);
});

test("dual room creation, SVG QR, and host/guest WebSocket sync work", async () => {
  const room = await (
    await fetch(`${baseUrl}/api/dual/rooms`, { method: "POST" })
  ).json();
  assert.ok(room.room);
  assert.ok(room.hostToken);
  assert.ok(room.guestToken);

  const qrResp = await fetch(`${baseUrl}/api/dual/qr`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `http://localhost:8000/dual#room=${room.room}` }),
  });
  assert.equal(qrResp.status, 200);
  const svg = await qrResp.text();
  assert.ok(svg.includes("<svg"));

  const hostWs = new WebSocket(`${wsBase}/ws/dual/${room.room}`);
  const stateMsg = await new Promise((resolve, reject) => {
    hostWs.once("open", () => {
      hostWs.send(JSON.stringify({ role: "host", token: room.hostToken }));
    });
    hostWs.once("message", (data) => resolve(JSON.parse(data.toString("utf8"))));
    hostWs.once("error", reject);
  });
  assert.equal(stateMsg.type, "state");
  assert.equal(stateMsg.hostConnected, true);
  assert.equal(stateMsg.guestConnected, false);
  hostWs.close();
});
