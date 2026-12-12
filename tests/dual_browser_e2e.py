"""Exercise Dual Device in two browsers against a running server and Gemini Live."""

import argparse
import base64
import re
from contextlib import suppress
from pathlib import Path

from playwright.sync_api import Error, TimeoutError, expect, sync_playwright


FIXTURES = Path(__file__).with_name("fixtures")
STAFF_VI = "dual_staff_vi.mp3"
GUEST_EN = "dual_guest_en.mp3"
GUEST_RU = "dual_guest_ru.mp3"
VI_FROM_ENGLISH = re.compile(r"(?=.*màn hình)(?=.*hôm qua)", re.IGNORECASE)
VI_FROM_RUSSIAN = re.compile(r"(?=.*màn hình)(?=.*(?:nhấp nháy|chớp|chập chờn))", re.IGNORECASE)
EN_SCREEN = re.compile(r"(?=.*\b(?:screen|display|monitor)\b)(?=.*\btomorrow\b)(?=.*\bmorning\b)", re.IGNORECASE)
RU_SCREEN = re.compile(r"(?=.*(?:экран|монитор|диспле))(?=.*завтра)(?=.*утр)", re.IGNORECASE)

MIC_AND_PLAYBACK = """
(() => {
  let micContext, micOutput;
  window.testPlayback = { packets: 0, until: 0 };
  window.testUpstream = { host: 0, guest: 0 };
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function(data) {
    if (data instanceof ArrayBuffer && new URL(this.url).pathname.startsWith('/ws/dual-host/')) {
      const side = new URL(this.url).pathname.split('-').at(-2);
      if (new Int16Array(data).some(sample => Math.abs(sample) > 512)) window.testUpstream[side]++;
    }
    return send.call(this, data);
  };
  const original = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function(data, ...rest) {
    if (data instanceof ArrayBuffer && data.byteLength >= 2) {
      const samples = new Int16Array(data);
      if (samples.some(sample => Math.abs(sample) > 128)) {
        const playback = window.testPlayback;
        playback.packets++;
        playback.until = Math.max(performance.now(), playback.until) + data.byteLength / 48;
      }
    }
    return original.call(this, data, ...rest);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    if (micContext && micContext.state !== 'closed') await micContext.close();
    micContext = new AudioContext({sampleRate: 16000});
    await micContext.resume();
    micOutput = micContext.createMediaStreamDestination();
    return micOutput.stream;
  };
  window.testSpeak = async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const source = micContext.createBufferSource();
    source.buffer = await micContext.decodeAudioData(bytes.buffer);
    source.connect(micOutput);
    await new Promise(resolve => {
      source.onended = resolve;
      source.start();
    });
  };
})();
"""


def pair(host, guest, base_url, mode):
    host.goto(f"{base_url}/dual")
    expect(host.locator("#staff")).to_have_value("vi")
    expect(host.get_by_role("heading", name="Dual Device")).to_be_visible()
    host.select_option("#mode", "simul" if mode == "simul" else "conversation")
    host.select_option("#model", "gemini-4-live-translate" if mode == "simul" else "gemini-4-live")
    host.select_option("#guest", "auto" if mode == "auto" else "en")
    host.select_option("#output", "destination")
    host.click("#create")
    expect(host.locator("#qr")).to_be_visible()
    host.wait_for_function("document.querySelector('#qr').naturalWidth > 0")
    guest.goto(host.input_value("#link"))
    expect(guest.locator("#hostPanel")).to_be_hidden()
    expect(host.locator("#start")).to_be_disabled()
    expect(host.locator("#status")).to_contain_text("Guest must enable")
    guest.click("#enable")
    expect(host.locator("#start")).to_be_enabled(timeout=12000)
    host.click("#start")
    expect(host.locator("#status")).to_contain_text(
        "guest speaks first" if mode == "auto" else "Translating", timeout=30000,
    )
    expect(guest.locator("#status")).to_contain_text("Translating")


def speak(host, guest, role, fixture, expected):
    sender, listener = (host, guest) if role == "host" else (guest, host)
    caption = f".entry.{role} .translated"
    position = host.locator(caption).count()
    sent_before = sender.evaluate("testPlayback.packets")
    received_before = listener.evaluate("testPlayback.packets")
    encoded = base64.b64encode((FIXTURES / fixture).read_bytes()).decode("ascii")
    sender.evaluate("value => testSpeak(value)", encoded)

    try:
        host.wait_for_function(
            "([selector, i, pattern]) => new RegExp(pattern, 'i').test(document.querySelectorAll(selector)[i]?.textContent || '')",
            arg=[caption, position, expected.pattern], timeout=24000,
        )
    except TimeoutError:
        captions = host.locator(f".entry.{role}").all_inner_texts()
        packets = host.evaluate("testUpstream")[role]
        raise AssertionError(f"{role}: expected {expected.pattern!r}, got {captions!r}; voiced packets sent: {packets}") from None
    if role == "host":
        expect(guest.locator(caption).nth(position)).to_contain_text(expected, timeout=10000)
    else:
        expect(guest.locator(caption).nth(position)).not_to_be_empty(timeout=10000)
    listener.wait_for_function("before => testPlayback.packets > before", arg=received_before)
    listener.wait_for_function("performance.now() > testPlayback.until + 2500", timeout=24000)
    assert sender.evaluate("testPlayback.packets") == sent_before, "Audio leaked to the speaking device"
    text = host.locator(caption).nth(position).inner_text()
    guest_text = text if role == "host" else host.locator(f".entry.{role} p").nth(position * 2).inner_text()
    expect(guest.locator(caption).nth(position)).to_have_text(guest_text)
    print(f"  {role}: {text}", flush=True)


def run_case(browser, base_url, mode):
    host_context = browser.new_context()
    guest_context = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    host = None
    try:
        for context in (host_context, guest_context):
            context.add_init_script(MIC_AND_PLAYBACK)
        if mode == "simul":
            host_context.add_init_script("localStorage.setItem('live-translator.voiceMode', 'match')")
        host, guest = host_context.new_page(), guest_context.new_page()
        errors = []
        for page in (host, guest):
            page.on("pageerror", lambda error: errors.append(str(error)))

        print(f"Testing {mode}", flush=True)
        pair(host, guest, base_url, mode)
        if mode == "auto":
            speak(host, guest, "guest", GUEST_EN, VI_FROM_ENGLISH)
            expect(host.locator("#status")).to_contain_text("Translating", timeout=12000)
            expect(guest.locator("#languages")).to_contain_text("English")
            speak(host, guest, "host", STAFF_VI, EN_SCREEN)
            speak(host, guest, "guest", GUEST_RU, VI_FROM_RUSSIAN)
            expect(guest.locator("#languages")).to_contain_text("Russian", timeout=12000)
            expect(host.locator("#status")).to_contain_text("Translating", timeout=12000)
            speak(host, guest, "host", STAFF_VI, RU_SCREEN)
        else:
            speak(host, guest, "host", STAFF_VI, EN_SCREEN)
            speak(host, guest, "guest", GUEST_EN, VI_FROM_ENGLISH)

        host.click("#stop")
        expect(guest.locator("#status")).to_contain_text("ready")
        host.click("#close")
        expect(guest.locator("#notice")).to_contain_text("Room closed")
        assert not errors, errors
        print(f"PASS: {mode} · QR, consent, speech, captions and listener-only audio", flush=True)
    finally:
        if host is not None:
            with suppress(Error):
                if host.locator("#close").is_enabled():
                    host.click("#close", timeout=1000)
        guest_context.close()
        host_context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--mode", choices=("all", "conversation", "auto", "simul"), default="all")
    parser.add_argument("--browser-channel", default="chrome", help="Use chromium for Playwright's browser")
    args = parser.parse_args()
    modes = ("conversation", "simul", "auto") if args.mode == "all" else (args.mode,)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel=None if args.browser_channel == "chromium" else args.browser_channel,
            headless=True,
            args=["--autoplay-policy=no-user-gesture-required"],
        )
        try:
            for mode in modes:
                run_case(browser, args.base_url.rstrip("/"), mode)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
