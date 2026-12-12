"""Offline tests for dynamic 2-way Auto-detect guest language tracking (e.g. EN -> RU <-> VI)."""
import asyncio
import os
import unittest
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, patch

os.environ.setdefault("GOOGLE_API_KEY", "offline-test-key")

from fastapi.testclient import TestClient
from google.genai import types
from app.main import app, client
from app.translator_agent import (
    detect_script_language,
    looks_like_vietnamese,
    should_consider_guest_switch,
)


def _turn_messages(input_text: str, output_text: str = "Bản dịch", language_code: str | None = None):
    return [
        types.LiveServerMessage(
            server_content=types.LiveServerContent(
                input_transcription=types.Transcription(
                    text=input_text, finished=True, language_code=language_code,
                ),
            )
        ),
        types.LiveServerMessage(
            server_content=types.LiveServerContent(
                output_transcription=types.Transcription(text=output_text, finished=True),
                turn_complete=True,
            )
        ),
    ]


class AutoDetectUnitTest(unittest.TestCase):
    def test_vietnamese_with_tech_loanwords_and_unique_scripts(self):
        self.assertTrue(
            looks_like_vietnamese(
                "Dạ bên em có màn hình Soft OLED và Hard OLED cho iPhone 15 Pro Max ạ."
            )
        )
        self.assertEqual(
            detect_script_language("Dạ phí thay màn hình là 1 triệu 8 nhé."), "vi"
        )
        self.assertEqual(detect_script_language("안녕하세요 화면이 깨졌어요"), "ko")
        self.assertEqual(detect_script_language("画面が割れました"), "ja")
        self.assertEqual(detect_script_language("我的手机屏幕坏了"), "zh")
        self.assertEqual(detect_script_language("หน้าจอโทรศัพท์แตก"), "th")

    def test_short_filler_filter_preserves_established_guest_language(self):
        # Initial guest turn allows short greetings
        self.assertTrue(should_consider_guest_switch("Hello there", None))
        self.assertTrue(should_consider_guest_switch("안녕하세요", None))

        # Once Russian ('ru') is established, brief international fillers are ignored
        for filler in ["OK", "OK, thank you!", "Yes, please", "Thanks!", "Sorry"]:
            self.assertFalse(
                should_consider_guest_switch(filler, "ru"),
                f"Filler {filler!r} should not trigger language switch",
            )

        # Full sentence in another language triggers dynamic switch
        self.assertTrue(
            should_consider_guest_switch(
                "У меня экран начал мигать вчера после падения телефона", "en"
            )
        )
        self.assertTrue(
            should_consider_guest_switch(
                "Can you also check the battery health on this phone?", "ru"
            )
        )


class AutoDetectWebSocketTest(unittest.TestCase):
    def test_dynamic_english_to_russian_switch_and_lock_mode(self):
        captured_configs: list[types.LiveConnectConfig] = []
        scripted_msgs = (
            # Turn 1: Guest speaks English
            _turn_messages("Hello, can you check my phone screen? It flickers.")
            # Turn 2: Staff replies in Vietnamese with English loanwords
            + _turn_messages(
                "Dạ anh cho em kiểm tra màn hình Soft OLED nhé.",
                "Let me check the Soft OLED screen for you.",
            )
            # Turn 3: Guest switches to Russian mid-conversation
            + _turn_messages(
                "У меня экран начал мигать вчера после того как телефон упал."
            )
            # Turn 4: Guest says brief English filler ("OK, thank you!") -> stays Russian
            + _turn_messages("OK, thank you!", "Vâng cảm ơn")
        )

        session = AsyncMock()
        delivered = False

        async def receive():
            nonlocal delivered
            if not delivered:
                delivered = True
                for m in scripted_msgs:
                    yield m
            await asyncio.Future()

        session.receive = receive

        @asynccontextmanager
        async def connect(**kwargs):
            captured_configs.append(kwargs["config"])
            yield session

        async def fake_generate_content(*, contents, **kwargs):
            text = str(contents)
            code = "ru" if "экран" in text else "en"
            return types.GenerateContentResponse(
                candidates=[
                    types.Candidate(
                        content=types.Content(parts=[types.Part(text=code)]),
                        finish_reason="STOP",
                    )
                ]
            )

        with (
            patch.object(client.aio.live, "connect", connect),
            patch.object(client.aio.models, "generate_content", fake_generate_content),
        ):
            with TestClient(app).websocket_connect(
                "/ws/u/auto1?source=auto&target=vi&convo=true"
            ) as ws:
                ws.send_json({"glossary": []})
                detected_events = []
                turn_completes = 0
                while turn_completes < 4 or len(detected_events) < 2:
                    frame = ws.receive_json()
                    if "detectedGuestLang" in frame:
                        detected_events.append(frame["detectedGuestLang"])
                    if frame.get("turnComplete"):
                        turn_completes += 1

                # Verify dynamic Auto-detect prompt was used
                sys_prompt = captured_configs[0].system_instruction.parts[0].text
                self.assertIn("two-way interpreter between a Vietnamese (Tiếng Việt) speaker and a guest", sys_prompt)

                # Turn 1 detected English, Turn 3 switched to Russian, Turn 2 (VI) & Turn 4 ("OK, thank you!") did NOT flip it back!
                self.assertEqual(
                    [e["code"] for e in detected_events],
                    ["en", "ru"],
                )
                self.assertFalse(detected_events[-1]["locked"])

            # Verify locked mode pins strict Russian <-> Vietnamese instruction
            captured_configs.clear()
            with TestClient(app).websocket_connect(
                "/ws/u/auto2?source=auto&target=vi&convo=true"
            ) as ws_locked:
                ws_locked.send_json({"glossary": [], "lockedGuestLang": "ru"})
                first = ws_locked.receive_json()
                self.assertEqual(
                    first["detectedGuestLang"],
                    {"code": "ru", "name": "Russian (Русский)", "locked": True},
                )

    def test_slow_result_cannot_overwrite_a_newer_guest_turn(self):
        release_older = asyncio.Event()
        older_classified = asyncio.Event()
        session = AsyncMock()

        async def receive():
            for message in _turn_messages("Can you please check my phone screen?"):
                yield message
            for message in _turn_messages("У меня вчера сломался экран телефона.", language_code="ru-RU"):
                yield message
            await asyncio.sleep(0)
            yield _turn_messages("", "Release older")[-1]
            await older_classified.wait()
            yield _turn_messages("", "Checkpoint")[-1]
            await asyncio.Future()

        session.receive = receive

        @asynccontextmanager
        async def connect(**kwargs):
            yield session

        async def classify(**kwargs):
            await release_older.wait()
            older_classified.set()
            return types.GenerateContentResponse(candidates=[types.Candidate(
                content=types.Content(parts=[types.Part(text="en")]),
            )])

        with (
            patch.object(client.aio.live, "connect", connect),
            patch.object(client.aio.models, "generate_content", classify),
            TestClient(app) as browser,
            browser.websocket_connect("/ws/u/ordered?source=auto&target=vi&convo=true") as ws,
        ):
            ws.send_json({"glossary": [], "initialGuestLang": "ru"})
            updates = []
            while True:
                frame = ws.receive_json()
                if language := frame.get("detectedGuestLang"):
                    updates.append(language["code"])
                marker = frame.get("outputTranscription", {}).get("text")
                if marker == "Release older":
                    browser.portal.call(release_older.set)
                if marker == "Checkpoint":
                    break
            self.assertEqual(updates, ["ru"])

    def test_goaway_uses_the_guest_language_from_the_draining_turn(self):
        original = AsyncMock()
        replacement = AsyncMock()
        prompts = []

        async def receive_original():
            yield types.LiveServerMessage(go_away=types.LiveServerGoAway(time_left="2s"))
            await asyncio.sleep(0.02)
            for message in _turn_messages("У меня вчера сломался экран телефона.", language_code="ru-RU"):
                yield message

        async def receive_replacement():
            yield _turn_messages("", "Replacement ready")[-1]
            await asyncio.Future()

        original.receive = receive_original
        replacement.receive = receive_replacement

        @asynccontextmanager
        async def connect(**kwargs):
            prompts.append(kwargs["config"].system_instruction.parts[0].text)
            yield original if len(prompts) == 1 else replacement

        with (
            patch.object(client.aio.live, "connect", connect),
            TestClient(app).websocket_connect("/ws/u/rotate?source=auto&target=vi&convo=true") as ws,
        ):
            ws.send_json({"glossary": [], "initialGuestLang": "en"})
            updates = []
            while True:
                frame = ws.receive_json()
                if language := frame.get("detectedGuestLang"):
                    updates.append(language["code"])
                if frame.get("outputTranscription", {}).get("text") == "Replacement ready":
                    break
            self.assertEqual(updates, ["en", "ru"])
            self.assertIn("translate Vietnamese (Tiếng Việt) into Russian (Русский)", prompts[1])

    def test_detected_switch_updates_reply_language_and_replays_ptt_during_reconnect(self):
        original = AsyncMock()
        replacement = AsyncMock()
        connect_replacement = asyncio.Event()
        prompts = []

        async def receive_original():
            for message in _turn_messages("У меня вчера сломался экран телефона.", language_code="ru-RU"):
                yield message
            await asyncio.Future()

        async def receive_replacement():
            yield _turn_messages("", "Replacement ready")[-1]
            await asyncio.Future()

        original.receive = receive_original
        replacement.receive = receive_replacement

        @asynccontextmanager
        async def connect(**kwargs):
            prompts.append(kwargs["config"].system_instruction.parts[0].text)
            if len(prompts) == 1:
                yield original
            else:
                await connect_replacement.wait()
                yield replacement

        with (
            patch.object(client.aio.live, "connect", connect),
            TestClient(app) as browser,
            browser.websocket_connect("/ws/u/switch?source=auto&target=vi&convo=true") as ws,
        ):
            ws.send_json({"glossary": [], "initialGuestLang": "en", "manualVad": True})
            while ws.receive_json().get("detectedGuestLang", {}).get("code") != "ru":
                pass
            ws.send_json({"type": "activityStart"})
            ws.send_bytes(b"\x01\x02")
            ws.send_json({"type": "activityEnd"})
            ws.send_json({"type": "text", "text": "Checkpoint"})
            while "textError" not in ws.receive_json():
                pass
            browser.portal.call(connect_replacement.set)
            while ws.receive_json().get("outputTranscription", {}).get("text") != "Replacement ready":
                pass

            self.assertIn("translate Vietnamese (Tiếng Việt) into English", prompts[0])
            self.assertIn("translate Vietnamese (Tiếng Việt) into Russian (Русский)", prompts[1])
            calls = [call.kwargs for call in replacement.send_realtime_input.await_args_list]
            self.assertEqual([next(iter(call)) for call in calls], ["activity_start", "audio", "activity_end"])
            self.assertEqual(calls[1]["audio"].data, b"\x01\x02")
            original.send_realtime_input.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
