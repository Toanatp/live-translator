/**
 * Local-first two-device room transport (100% parity with app/dual_room.py).
 */

import crypto from "node:crypto";
import path from "node:path";
import express from "express";
import QRCode from "qrcode";
import { WebSocket } from "ws";

const ROOM_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ROOMS = 64;
const MAX_FRAME = 65536;
const MAX_CONTROL = 65536;

function tokenUrlSafe(bytes = 24) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class Room {
  constructor() {
    this.hostToken = tokenUrlSafe(32);
    this.guestToken = tokenUrlSafe(32);
    this.sockets = new Map(); // "host" | "guest" -> WebSocket
    this.ready = false;
    this.active = false;
    this.settings = {};
    this.captions = [];
    this.touched = Date.now();
  }

  snapshot() {
    return {
      type: "state",
      hostConnected: this.sockets.has("host"),
      guestConnected: this.sockets.has("guest"),
      guestReady: this.ready,
      active: this.active,
      settings: this.settings,
      captions: this.captions,
    };
  }
}

export function createDualRoomSystem(staticDir) {
  const rooms = new Map();
  const router = express.Router();

  function safeSend(ws, data) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
        ws.send(data);
      } else {
        ws.send(JSON.stringify(data));
      }
    } catch {
      // ignore broken socket
    }
  }

  function broadcast(room, data) {
    for (const ws of room.sockets.values()) {
      safeSend(ws, data);
    }
  }

  router.get("/dual", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.sendFile(path.join(staticDir, "dual.html"));
  });

  router.post("/api/dual/rooms", (_req, res) => {
    const now = Date.now();
    for (const [key, room] of rooms.entries()) {
      if (room.sockets.size === 0 && now - room.touched > ROOM_TTL_MS) {
        rooms.delete(key);
      }
    }
    if (rooms.size >= MAX_ROOMS) {
      return res.status(503).json({ detail: "Too many rooms; close an unused room." });
    }
    const key = tokenUrlSafe(12);
    const room = new Room();
    rooms.set(key, room);
    return res.json({
      room: key,
      hostToken: room.hostToken,
      guestToken: room.guestToken,
    });
  });

  router.post("/api/dual/qr", async (req, res) => {
    const url = req.body && typeof req.body.url === "string" ? req.body.url.slice(0, 1024) : "";
    if (!url) {
      return res.status(422).json({ detail: "url is required" });
    }
    try {
      const svg = await QRCode.toString(url, {
        type: "svg",
        margin: 1,
        errorCorrectionLevel: "M",
      });
      res.setHeader("Content-Type", "image/svg+xml");
      res.setHeader("Cache-Control", "no-store");
      return res.send(svg);
    } catch {
      return res.status(500).json({ detail: "Could not render QR code" });
    }
  });

  function handleDualWebSocket(ws, roomId) {
    const room = rooms.get(roomId);
    if (!room) {
      ws.close(1008);
      return;
    }

    let role = null;
    let authed = false;

    const authTimer = setTimeout(() => {
      if (!authed) ws.close(1008);
    }, 5000);

    ws.on("message", (rawData, isBinary) => {
      if (!authed) {
        clearTimeout(authTimer);
        if (isBinary) {
          ws.close(1008);
          return;
        }
        const text = rawData.toString("utf8");
        if (text.length > 1024) {
          ws.close(1008);
          return;
        }
        let auth;
        try {
          auth = JSON.parse(text);
        } catch {
          ws.close(1008);
          return;
        }
        if (!auth || typeof auth !== "object") {
          ws.close(1008);
          return;
        }
        const r = auth.role;
        const token = auth.token;
        const expected =
          r === "host" ? room.hostToken : r === "guest" ? room.guestToken : null;
        if (!expected || !timingSafeEqualStr(token, expected)) {
          ws.close(1008);
          return;
        }
        if (rooms.get(roomId) !== room || room.sockets.has(r)) {
          ws.close(1008);
          return;
        }
        role = r;
        authed = true;
        room.sockets.set(role, ws);
        room.touched = Date.now();
        broadcast(room, room.snapshot());
        return;
      }

      if (room.sockets.get(role) !== ws) return;
      room.touched = Date.now();

      if (isBinary) {
        const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
        if (room.active && room.ready && buf.length > 0 && buf.length <= MAX_FRAME && buf.length % 2 === 0) {
          const peer = room.sockets.get(role === "host" ? "guest" : "host");
          safeSend(peer, buf);
        }
        return;
      }

      const text = rawData.toString("utf8");
      if (text.length > MAX_CONTROL) return;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      const kind = event.type;

      if (role === "guest") {
        if (kind === "ready") {
          room.ready = event.value === true;
          if (!room.ready) room.active = false;
          broadcast(room, room.snapshot());
        }
        return;
      }

      if (kind === "settings" && event.settings && typeof event.settings === "object") {
        const data = event.settings;
        const prevDetected = room.settings.detected;
        const next = {};
        for (const k of ["staff", "guest", "mode", "model", "voice", "output", "detected"]) {
          if (k in data && data[k] !== undefined && data[k] !== null) {
            next[k] = String(data[k]).slice(0, 160);
          }
        }
        if (prevDetected && !("detected" in data) && next.guest === "auto") {
          next.detected = prevDetected;
        }
        room.settings = next;
        broadcast(room, room.snapshot());
      } else if (kind === "start") {
        room.active = room.ready && room.sockets.has("guest");
        if (room.active) room.captions = [];
        broadcast(room, room.snapshot());
      } else if (kind === "stop") {
        room.active = false;
        broadcast(room, room.snapshot());
      } else if (kind === "detected") {
        room.settings.detected = String(event.language || "").slice(0, 80);
        broadcast(room, room.snapshot());
      } else if (kind === "clearCaptions") {
        room.captions = [];
        broadcast(room, room.snapshot());
      } else if (kind === "caption" && (room.active || room.sockets.has("guest"))) {
        const item = event.item;
        if (!item || typeof item !== "object" || !["host", "guest"].includes(item.role)) {
          return;
        }
        const clean = {
          id: String(item.id || "").slice(0, 80),
          role: item.role,
          input: String(item.input || "").slice(0, 4000),
          output: String(item.output || "").slice(0, 4000),
          timestamp: typeof item.timestamp === "number" ? Math.trunc(item.timestamp) : Date.now(),
          status: String(item.status || "completed").slice(0, 24),
        };
        if (!clean.id) return;
        const idx = room.captions.findIndex((c) => c.id === clean.id);
        if (idx >= 0) {
          room.captions[idx] = clean;
        } else {
          room.captions.push(clean);
          if (room.captions.length > 50) room.captions = room.captions.slice(-50);
        }
        safeSend(room.sockets.get("guest"), { type: "caption", item: clean });
      } else if (kind === "flush" && room.active) {
        safeSend(room.sockets.get("guest"), { type: "flush" });
      } else if (kind === "close") {
        room.active = false;
        room.ready = false;
        broadcast(room, { type: "closed" });
        const guest = room.sockets.get("guest");
        room.sockets.delete("guest");
        if (guest) {
          try {
            guest.close(1000);
          } catch {
            // ignore
          }
        }
        rooms.delete(roomId);
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (role && room.sockets.get(role) === ws) {
        room.sockets.delete(role);
        room.active = false;
        if (role === "guest") room.ready = false;
        room.touched = Date.now();
        broadcast(room, room.snapshot());
      }
    });
  }

  return { router, handleDualWebSocket };
}
