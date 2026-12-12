"""Offline checks for selectable Live models and Simul glossary instructions."""
import asyncio
import os
import threading
import unittest
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, patch

os.environ.setdefault("GOOGLE_API_KEY", "offline-test-key")

from fastapi.testclient import TestClient
from google.genai import types
from app.main import _envelope_from, app, client


class ModelSelectionTest(unittest.TestCase):
    def setUp(self):
        self.ready = threading.Event()
        self.captured_calls: list[dict] = []
        self.session = AsyncMock()

        async def receive():
            self.ready.set()
            await asyncio.Future()
            yield

        self.session.receive = receive

        @asynccontextmanager
        async def connect(**kwargs):
            self.captured_calls.append(kwargs)
            yield self.session

        self.patch = patch.object(client.aio.live, "connect", connect)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def test_languages_endpoint_exposes_selectable_models(self):
        resp = TestClient(app).get("/api/languages")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["model"], "gemini-3.1-flash-live-preview")
        self.assertEqual(data["simulModel"], "gemini-4-live-translate")
        self.assertIn("gemini-3.1-flash-live-preview", data["agentModels"])
        self.assertIn("gemini-4-live", data["agentModels"])
        self.assertIn("gemini-4-live-translate", data["simulModels"])
        self.assertIn("gemini-3.5-live-translate-preview", data["simulModels"])
        self.assertEqual(data["simulGlossaryModels"], ["gemini-4-live-translate"])
        self.assertEqual(data["simulSpeakerMatchModels"], ["gemini-4-live-translate"])

    def test_conversation_default_and_gemini_4_live_upgrade(self):
        # 1. Default conversation keeps gemini-3.1-flash-live-preview
        with TestClient(app).websocket_connect("/ws/u/s1?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": []})
            self.assertTrue(self.ready.wait(5))
        self.assertEqual(self.captured_calls[-1]["model"], "gemini-3.1-flash-live-preview")
        self.assertIsNone(self.captured_calls[-1]["config"].thinking_config)

        # 2. Selecting gemini-4-live switches model and locks MINIMAL thinking latency
        self.ready.clear()
        with TestClient(app).websocket_connect("/ws/u/s2?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": [], "model": "gemini-4-live"})
            self.assertTrue(self.ready.wait(5))
        self.assertEqual(self.captured_calls[-1]["model"], "gemini-4-live")
        self.assertEqual(
            str(self.captured_calls[-1]["config"].thinking_config.thinking_level),
            "ThinkingLevel.MINIMAL",
        )

        # 3. Unknown model string falls back safely to default MODEL
        self.ready.clear()
        with TestClient(app).websocket_connect("/ws/u/s3?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": [], "model": "non-existent-model"})
            self.assertTrue(self.ready.wait(5))
        self.assertEqual(self.captured_calls[-1]["model"], "gemini-3.1-flash-live-preview")

    def test_simul_gemini_4_passes_glossary_while_legacy_3_5_omits_system_instruction(self):
        glossary = [{"source": "bảo hành", "target": "warranty", "transcription": "warranty"}]

        # 1. Default Simul uses gemini-4-live-translate + embeds glossary system_instruction
        with TestClient(app).websocket_connect("/ws/u/s4?target=vi&simul=true") as ws:
            ws.send_json({"glossary": glossary})
            self.assertTrue(self.ready.wait(5))
        call_v4 = self.captured_calls[-1]
        self.assertEqual(call_v4["model"], "gemini-4-live-translate")
        cfg_v4 = call_v4["config"]
        self.assertEqual(cfg_v4.translation_config.target_language_code, "vi")
        self.assertFalse(cfg_v4.translation_config.echo_target_language)
        self.assertIsNotNone(cfg_v4.system_instruction)
        sys_text = cfg_v4.system_instruction.parts[0].text
        self.assertIn("Vietnamese (Tiếng Việt)", sys_text)
        self.assertIn("bảo hành ↔ warranty", sys_text)

        # 2. Switching Simul back to legacy 3.5 omits system_instruction completely
        self.ready.clear()
        with TestClient(app).websocket_connect("/ws/u/s5?target=vi&simul=true") as ws:
            ws.send_json({"glossary": glossary, "model": "gemini-3.5-live-translate-preview"})
            self.assertTrue(self.ready.wait(5))
        call_35 = self.captured_calls[-1]
        self.assertEqual(call_35["model"], "gemini-3.5-live-translate-preview")
        self.assertIsNone(call_35["config"].system_instruction)

    def test_speaker_matching_and_professional_style_follow_model_capabilities(self):
        cases = [
            ("simul=true", "gemini-4-live-translate", None, True),
            ("simul=true", "gemini-3.5-live-translate-preview", "Charon", False),
            ("convo=true&source=auto", "gemini-4-live", "Charon", True),
        ]
        for query, model, expected_voice, supports_style in cases:
            with self.subTest(model=model):
                self.ready.clear()
                with TestClient(app).websocket_connect(f"/ws/u/style?target=vi&{query}") as ws:
                    ws.send_json({
                        "glossary": [], "model": model, "voice": "Charon",
                        "matchSpeaker": True, "translationStyle": "professional",
                    })
                    self.assertTrue(self.ready.wait(5))
                cfg = self.captured_calls[-1]["config"]
                if expected_voice is None:
                    self.assertIsNone(cfg.speech_config)
                else:
                    self.assertEqual(
                        cfg.speech_config.voice_config.prebuilt_voice_config.voice_name, expected_voice,
                    )
                if supports_style:
                    self.assertIn("polite, professional register", cfg.system_instruction.parts[0].text)
                    self.assertIn("prices, dates, and commitments", cfg.system_instruction.parts[0].text)
                else:
                    self.assertIsNone(cfg.system_instruction)

    def test_default_voice_and_neutral_style_are_preserved(self):
        with TestClient(app).websocket_connect("/ws/u/preset?target=vi&simul=true") as ws:
            ws.send_json({"glossary": [], "voice": "Charon", "matchSpeaker": "true", "translationStyle": "unknown"})
            self.assertTrue(self.ready.wait(5))
        cfg = self.captured_calls[-1]["config"]
        self.assertEqual(cfg.speech_config.voice_config.prebuilt_voice_config.voice_name, "Charon")
        self.assertIsNone(cfg.system_instruction)

    def test_vad_pause_presets_manual_ptt_and_interrupted_envelope(self):
        # 1. Default conversation uses 'natural' (END_SENSITIVITY_LOW, 1100ms)
        with TestClient(app).websocket_connect("/ws/u/v1?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": []})
            self.assertTrue(self.ready.wait(5))
        aad = self.captured_calls[-1]["config"].realtime_input_config.automatic_activity_detection
        self.assertFalse(aad.disabled)
        self.assertEqual(aad.silence_duration_ms, 1100)
        self.assertEqual(aad.prefix_padding_ms, 350)
        self.assertEqual(str(aad.end_of_speech_sensitivity), "EndSensitivity.END_SENSITIVITY_LOW")

        # 2. 'patient' preset waits 1800ms
        self.ready.clear()
        with TestClient(app).websocket_connect("/ws/u/v2?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": [], "pausePreset": "patient"})
            self.assertTrue(self.ready.wait(5))
        aad_patient = self.captured_calls[-1]["config"].realtime_input_config.automatic_activity_detection
        self.assertEqual(aad_patient.silence_duration_ms, 1800)

        # 3. manualVad disables automatic VAD and forwards activityStart / activityEnd
        self.ready.clear()
        with TestClient(app).websocket_connect("/ws/u/v3?source=vi&target=en&convo=true") as ws:
            ws.send_json({"glossary": [], "manualVad": True})
            self.assertTrue(self.ready.wait(5))
            ws.send_json({"type": "activityStart"})
            ws.send_json({"type": "activityEnd"})
            # Send a text ping afterwards so we synchronize after both upstream awaits
            ws.send_json({"type": "text", "text": "ok"})
            self.assertEqual(ws.receive_json(), {"textAccepted": "ok"})
        aad_manual = self.captured_calls[-1]["config"].realtime_input_config.automatic_activity_detection
        self.assertTrue(aad_manual.disabled)
        calls = self.session.send_realtime_input.await_args_list
        self.assertTrue(any("activity_start" in c.kwargs for c in calls))
        self.assertTrue(any("activity_end" in c.kwargs for c in calls))

        # 4. _envelope_from forwards server_content.interrupted
        msg = types.LiveServerMessage(
            server_content=types.LiveServerContent(interrupted=True)
        )
        env = _envelope_from(msg)
        self.assertIsNotNone(env)
        self.assertTrue(env["interrupted"])


if __name__ == "__main__":
    unittest.main()
