"""Local-first, two-device room transport. No external relay or audio persistence."""
import asyncio
import hmac
import io
import json
import secrets
import time
from dataclasses import dataclass, field
from anyio import CancelScope
from pathlib import Path

import qrcode
import qrcode.image.svg
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

router = APIRouter()
ROOM_TTL = 12 * 60 * 60
MAX_ROOMS = 64
MAX_FRAME = 65536
MAX_CONTROL = 65536

@dataclass
class Room:
    host_token: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    guest_token: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    sockets: dict = field(default_factory=dict)
    ready: bool = False
    active: bool = False
    settings: dict = field(default_factory=dict)
    captions: list = field(default_factory=list)
    touched: float = field(default_factory=time.monotonic)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def snapshot(self):
        return {"type": "state", "hostConnected": "host" in self.sockets,
                "guestConnected": "guest" in self.sockets, "guestReady": self.ready,
                "active": self.active, "settings": self.settings, "captions": self.captions}

rooms: dict[str, Room] = {}

@router.get("/dual")
async def dual_page():
    return FileResponse(Path(__file__).parent / "static" / "dual.html",
                        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})

@router.post("/api/dual/rooms")
async def create_room():
    now = time.monotonic()
    for key, room in list(rooms.items()):
        if not room.sockets and now - room.touched > ROOM_TTL:
            rooms.pop(key, None)
    if len(rooms) >= MAX_ROOMS:
        raise HTTPException(503, "Too many rooms; close an unused room.")
    key = secrets.token_urlsafe(12)
    room = rooms[key] = Room()
    return {"room": key, "hostToken": room.host_token, "guestToken": room.guest_token}

class QRRequest(BaseModel):
    url: str = Field(max_length=1024)

@router.post("/api/dual/qr")
async def make_qr(body: QRRequest):
    # Render locally, never send invitation credentials to a third party.
    qr = qrcode.make(body.url, image_factory=qrcode.image.svg.SvgPathImage)
    buf = io.BytesIO()
    qr.save(buf)
    return Response(buf.getvalue(), media_type="image/svg+xml",
                    headers={"Cache-Control": "no-store"})

async def send(socket, data):
    if not socket:
        return
    try:
        if isinstance(data, bytes):
            await asyncio.wait_for(socket.send_bytes(data), 2)
        else:
            await asyncio.wait_for(socket.send_json(data), 2)
    except (RuntimeError, WebSocketDisconnect, OSError, asyncio.TimeoutError):
        pass

async def broadcast(room, data):
    await asyncio.gather(*(send(s, data) for s in list(room.sockets.values())))

@router.websocket("/ws/dual/{room_id}")
async def dual_socket(ws: WebSocket, room_id: str):
    # Protect browser-origin requests; tokens are sent in the first frame,
    # not in the URL or access logs.
    origin = ws.headers.get("origin")
    host = ws.headers.get("host")
    if origin and origin not in (f"http://{host}", f"https://{host}"):
        await ws.close(code=1008)
        return
    room = rooms.get(room_id)
    if not room:
        await ws.close(code=1008)
        return
    await ws.accept()
    role = None
    try:
        raw = await asyncio.wait_for(ws.receive_text(), 5)
        if len(raw) > 1024:
            await ws.close(code=1008)
            return
        auth = json.loads(raw)
        if not isinstance(auth, dict):
            await ws.close(code=1008)
            return
        role = auth.get("role")
        token = auth.get("token")
        expected = room.host_token if role == "host" else room.guest_token if role == "guest" else None
        if not expected or not isinstance(token, str) or not hmac.compare_digest(token, expected):
            role = None
            await ws.close(code=1008)
            return
        async with room.lock:
            if rooms.get(room_id) is not room or role in room.sockets:
                await ws.close(code=1008)
                return
            room.sockets[role] = ws
            room.touched = time.monotonic()
            await broadcast(room, room.snapshot())
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            async with room.lock:
                if room.sockets.get(role) is not ws:
                    break
                room.touched = time.monotonic()
                if msg.get("bytes") is not None:
                    data = msg["bytes"]
                    if room.active and room.ready and 0 < len(data) <= MAX_FRAME and len(data) % 2 == 0:
                        await send(room.sockets.get("guest" if role == "host" else "host"), data)
                    continue
                raw = msg.get("text") or ""
                if len(raw) > MAX_CONTROL:
                    continue
                try:
                    event = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                kind = event.get("type")
                if role == "guest":
                    if kind == "ready":
                        room.ready = event.get("value") is True
                        if not room.ready:
                            room.active = False
                        await broadcast(room, room.snapshot())
                    continue
                if kind == "settings" and isinstance(event.get("settings"), dict):
                    data = event["settings"]
                    prev_detected = room.settings.get("detected")
                    room.settings = {k: str(data[k])[:160] for k in ("staff", "guest", "mode", "model", "voice", "output", "detected") if k in data}
                    if prev_detected and "detected" not in data and room.settings.get("guest") == "auto":
                        room.settings["detected"] = prev_detected
                    await broadcast(room, room.snapshot())
                elif kind == "start":
                    room.active = room.ready and "guest" in room.sockets
                    if room.active:
                        room.captions.clear()
                    await broadcast(room, room.snapshot())
                elif kind == "stop":
                    room.active = False
                    await broadcast(room, room.snapshot())
                elif kind == "detected":
                    room.settings["detected"] = str(event.get("language", ""))[:80]
                    await broadcast(room, room.snapshot())
                elif kind == "clearCaptions":
                    room.captions.clear()
                    await broadcast(room, room.snapshot())
                elif kind == "caption" and (room.active or "guest" in room.sockets):
                    item = event.get("item")
                    if not isinstance(item, dict) or item.get("role") not in ("host", "guest"):
                        continue
                    clean = {
                        "id": str(item.get("id", ""))[:80],
                        "role": item["role"],
                        "input": str(item.get("input", ""))[:4000],
                        "output": str(item.get("output", ""))[:4000],
                        "timestamp": int(item["timestamp"]) if isinstance(item.get("timestamp"), (int, float)) else int(time.time() * 1000),
                        "status": str(item.get("status", "completed"))[:24],
                    }
                    if not clean["id"]:
                        continue
                    for index, old in enumerate(room.captions):
                        if old["id"] == clean["id"]:
                            room.captions[index] = clean
                            break
                    else:
                        room.captions.append(clean)
                        room.captions = room.captions[-50:]
                    await send(room.sockets.get("guest"), {"type": "caption", "item": clean})
                elif kind == "flush" and room.active:
                    await send(room.sockets.get("guest"), {"type": "flush"})
                elif kind == "close":
                    room.active = room.ready = False
                    await broadcast(room, {"type": "closed"})
                    guest = room.sockets.pop("guest", None)
                    if guest:
                        try:
                            await guest.close(code=1000)
                        except RuntimeError:
                            pass
                    rooms.pop(room_id, None)
                    break
    except (WebSocketDisconnect, asyncio.TimeoutError, ValueError, RuntimeError):
        pass
    finally:
        if role:
            # TestClient and server shutdown may cancel the connection task.
            # Release the role and stop the room even during cancellation.
            with CancelScope(shield=True):
                async with room.lock:
                    if room.sockets.get(role) is ws:
                        room.sockets.pop(role, None)
                        room.active = False
                        if role == "guest":
                            room.ready = False
                        room.touched = time.monotonic()
                        await broadcast(room, room.snapshot())
