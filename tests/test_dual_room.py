"""Room transport regression tests; no live Gemini requests."""
import os
import unittest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

os.environ.setdefault("GOOGLE_API_KEY", "test-only")
from app.main import app
from app.dual_room import rooms

class DualRoomTests(unittest.TestCase):
    def setUp(self):
        rooms.clear()
        self.client = TestClient(app)
        self.client.__enter__()
        self.info = self.client.post("/api/dual/rooms").json()
        self.path = "/ws/dual/" + self.info["room"]

    def tearDown(self):
        self.client.__exit__(None,None,None)
        rooms.clear()

    def authenticate(self, ws, role):
        ws.send_json({"role":role, "token":self.info[role+"Token"]})
        return ws.receive_json()

    def test_live_ready_and_pcm_forwarding(self):
        import asyncio
        import threading
        from contextlib import asynccontextmanager
        from unittest.mock import AsyncMock, patch
        from app.main import client as gemini_client
        forwarded = threading.Event()
        session = AsyncMock()
        async def receive():
            await asyncio.Future()
            yield
        async def send_realtime_input(**kwargs):
            if "audio" in kwargs:
                forwarded.set()
        session.receive = receive
        session.send_realtime_input = send_realtime_input
        @asynccontextmanager
        async def connect(**kwargs):
            yield session
        with patch.object(gemini_client.aio.live,"connect",connect):
            with self.client.websocket_connect("/ws/dual-host/test?source=vi&target=en&dual_ready=true") as ws:
                ws.send_json({"model":"gemini-3.1-flash-live-preview","glossary":[]})
                self.assertTrue(ws.receive_json()["dualReady"])
                ws.send_bytes(bytes(512))
                self.assertTrue(forwarded.wait(5))

    def test_routes_and_local_qr(self):
        self.assertEqual(self.client.get("/").status_code,200)
        self.assertEqual(self.client.get("/dual").status_code,200)
        response = self.client.post("/api/dual/qr",json={"url":"https://localhost/dual#guest=example"})
        self.assertEqual(response.status_code,200)
        self.assertIn(b"<svg",response.content)
        self.assertNotIn(b"example",response.content)

    def test_invalid_token_and_cross_origin(self):
        with self.client.websocket_connect(self.path) as ws:
            ws.send_json({"role":"host","token":self.info["guestToken"]})
            with self.assertRaises(WebSocketDisconnect) as err:
                ws.receive_json()
            self.assertEqual(err.exception.code,1008)
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect(self.path,headers={"origin":"https://untrusted.example"}):
                pass

    def test_two_clients_permissions_audio_captions_and_reconnect(self):
        with self.client.websocket_connect(self.path) as host:
            self.assertFalse(self.authenticate(host,"host")["guestConnected"])
            with self.client.websocket_connect(self.path) as guest:
                self.assertTrue(self.authenticate(guest,"guest")["hostConnected"])
                self.assertTrue(host.receive_json()["guestConnected"])
                # Guest attempts a prohibited start and settings update.
                guest.send_json({"type":"start"})
                guest.send_json({"type":"settings","settings":{"guest":"ja"}})
                guest.send_json({"type":"ready","value":True})
                self.assertFalse(host.receive_json()["active"])
                self.assertFalse(guest.receive_json()["active"])
                host.send_json({"type":"settings","settings":{"guest":"en","staff":"vi","model":"demo"}})
                self.assertEqual(host.receive_json()["settings"]["guest"],"en")
                self.assertEqual(guest.receive_json()["settings"]["guest"],"en")
                # Reject a duplicate Guest connection.
                with self.client.websocket_connect(self.path) as other:
                    other.send_json({"role":"guest","token":self.info["guestToken"]})
                    with self.assertRaises(WebSocketDisconnect):
                        other.receive_json()
                # Audio is ignored before start. Valid frames relay in both directions.
                guest.send_bytes(b"\x01\x00")
                host.send_json({"type":"start"})
                self.assertTrue(host.receive_json()["active"])
                self.assertTrue(guest.receive_json()["active"])
                guest.send_bytes(b"\x02\x00")
                self.assertEqual(host.receive_bytes(),b"\x02\x00")
                host.send_bytes(b"\x03\x00")
                self.assertEqual(guest.receive_bytes(),b"\x03\x00")
                guest.send_json({"type":"stop"})
                guest.send_json({"type":"caption","item":{"role":"guest","id":"bad","output":"forged"}})
                host.send_json({"type":"caption","item":{"role":"host","id":"1","input":"Xin chào","output":"Hello"}})
                self.assertEqual(guest.receive_json()["item"]["output"],"Hello")
                host.send_json({"type":"detected","language":"en"})
                self.assertEqual(host.receive_json()["settings"]["detected"],"en")
                self.assertEqual(guest.receive_json()["settings"]["detected"],"en")
                host.send_json({"type":"stop"})
                self.assertFalse(host.receive_json()["active"])
                self.assertFalse(guest.receive_json()["active"])
            self.assertFalse(host.receive_json()["guestConnected"])
            with self.client.websocket_connect(self.path) as guest:
                snapshot=self.authenticate(guest,"guest")
                self.assertFalse(snapshot["active"])
                self.assertEqual(snapshot["captions"][0]["output"],"Hello")
                host.receive_json()
                guest.send_json({"type":"ready","value":True})
                host.receive_json();guest.receive_json()
                host.send_json({"type":"close"})
                self.assertEqual(host.receive_json()["type"],"closed")
                self.assertEqual(guest.receive_json()["type"],"closed")
        self.assertNotIn(self.info["room"],rooms)

if __name__ == "__main__":
    unittest.main()
