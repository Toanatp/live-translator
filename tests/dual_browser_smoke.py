"""Two isolated browser contexts, real room WS + real worklets, mocked Gemini WS.
Run: uv run --with playwright python tests/dual_browser_smoke.py
"""
import base64
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    PORT = sock.getsockname()[1]
BASE = f"http://127.0.0.1:{PORT}"
ENV = dict(os.environ, GOOGLE_API_KEY="offline-test-key", LOG_LEVEL="WARNING")
INJECT = """
(() => {
  let gain, oscillator;
  window.testTalk = (active) => { if (!gain) throw Error('mic not initialized'); gain.gain.value=active ? .2 : 0; };
  window.audioPackets=0;
  const original=MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage=function(data,...rest) {
    if(data instanceof ArrayBuffer && data.byteLength>1000) window.audioPackets++;
    return original.call(this,data,...rest);
  };
  navigator.mediaDevices.getUserMedia=async () => {
    const ctx=new AudioContext({sampleRate:16000});
    await ctx.resume();
    const dest=ctx.createMediaStreamDestination();
    oscillator=ctx.createOscillator(); oscillator.frequency.value=440;
    gain=ctx.createGain(); gain.gain.value=0;
    oscillator.connect(gain).connect(dest); oscillator.start();
    return dest.stream;
  };
})();
"""

def run():
    server = subprocess.Popen([sys.executable,"-m","uvicorn","app.main:app","--host","127.0.0.1","--port",str(PORT)],cwd=ROOT,env=ENV,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for _ in range(80):
            try:
                with urllib.request.urlopen(BASE+"/dual",timeout=1): break
            except OSError:
                if server.poll() is not None: raise RuntimeError("Server exited")
                time.sleep(.2)
        else: raise RuntimeError("Server did not start")
        with sync_playwright() as p:
            browser=p.chromium.launch(channel="chrome",headless=True,args=["--autoplay-policy=no-user-gesture-required"])
            host_ctx=browser.new_context()
            guest_ctx=browser.new_context(viewport={"width":390,"height":844},is_mobile=True,has_touch=True)
            for ctx in (host_ctx,guest_ctx): ctx.add_init_script(INJECT)
            host=host_ctx.new_page(); guest=guest_ctx.new_page()
            errors=[]
            for pg in (host,guest):
                pg.on("pageerror",lambda error:errors.append(str(error)))
            calls=[]; modes=[]
            pcm=base64.b64encode(bytes([0, 8]) * 4800).decode()
            def mock(ws):
                from urllib.parse import urlparse, parse_qs
                params=parse_qs(urlparse(ws.url).query)
                source=params["source"][0]
                target=params["target"][0]
                calls.append((source,target))
                simul=params.get("simul",["false"])[0]=="true"
                if simul: modes.append((source,target))
                spoken=False
                def receive(data):
                    nonlocal spoken
                    if isinstance(data,str):
                        ws.send(json.dumps({"dualReady":True}))
                    elif not spoken and any(data):
                        spoken=True
                        if source=="auto": ws.send(json.dumps({"detectedGuestLang":{"code":"en","name":"English","locked":False}}))
                        inp,out=("Xin chào","Hello") if source=="vi" else ("My screen has a green line.","Màn hình của tôi có sọc xanh.")
                        ws.send(json.dumps({"inputTranscription":{"text":inp,"finished":True},"outputTranscription":{"text":out,"finished":True},
                            "content":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":pcm}}]},"turnComplete":True}))
                ws.on_message(receive)
            host.route_web_socket("**/ws/dual-host/**",mock)
            host.goto(BASE+"/dual")
            expect(host.locator("#staff")).to_have_value("vi")
            host.select_option("#guest","en")
            host.click("#create")
            expect(host.locator("#link")).not_to_have_value("")
            invite=host.input_value("#link")
            expect(host.locator("#qr")).to_be_visible()
            guest.goto(invite)
            expect(guest.locator("#hostPanel")).to_be_hidden()
            expect(guest.get_by_role("heading", name="Talk to us")).to_be_visible()
            expect(guest.locator("#guestMicLabel")).to_have_text("Tap to start")
            expect(guest.locator("body")).to_have_attribute("data-phase","idle")
            expect(guest.locator("#enable")).to_be_enabled()
            guest.click("#enable")
            expect(host.locator("#start")).to_be_enabled(timeout=15000)
            host.click("#start")
            expect(host.locator("#status")).to_contain_text("Translating",timeout=25000)
            expect(guest.locator("#status")).to_contain_text("Translating")
            expect(guest.locator("body")).to_have_attribute("data-phase","listening")
            assert guest.locator(".mic-rings").evaluate("(el) => getComputedStyle(el).animationName") == "guest-pulse"
            assert guest.locator(".wave-front").evaluate("(el) => getComputedStyle(el).animationName") == "guest-wave"
            print("PASS: room, QR, guest consent, host-controlled start")
            host.evaluate("testTalk(true)")
            expect(guest.locator(".translated")).to_have_text("Hello",timeout=12000)
            host.evaluate("testTalk(false)")
            guest.wait_for_function("audioPackets > 0")
            assert host.evaluate("audioPackets") == 0
            print("PASS: Host microphone -> mocked Gemini -> Guest playback + synced caption")
            host.wait_for_timeout(1600)
            guest.evaluate("testTalk(true)")
            expect(host.locator(".translated")).to_have_text(["Hello","Màn hình của tôi có sọc xanh."],timeout=12000)
            guest.evaluate("testTalk(false)")
            host.wait_for_function("audioPackets > 0")
            expect(guest.locator(".translated")).to_have_text(["Hello","My screen has a green line."])
            expect(guest.locator("#captions")).not_to_contain_text("Xin chào")
            expect(guest.locator("#captions")).not_to_contain_text("Màn hình của tôi có sọc xanh.")
            assert set(calls)=={("vi","en"),("en","vi")},calls
            print("PASS: Guest microphone -> mocked Gemini -> Host playback + synced caption")
            guest.reload()
            expect(host.locator("#status")).to_contain_text("Guest must enable",timeout=10000)
            expect(guest.locator(".translated")).to_have_text(["Hello","My screen has a green line."])
            expect(guest.locator("#captions")).not_to_contain_text("Xin chào")
            expect(guest.locator("#captions")).not_to_contain_text("Màn hình của tôi có sọc xanh.")
            guest.click("#enable")
            expect(host.locator("#start")).to_be_enabled(timeout=15000)
            host.click("#start")
            expect(host.locator("#status")).to_contain_text("Translating",timeout=25000)
            host.click("#stop")
            expect(guest.locator("#status")).to_contain_text("ready")
            expect(guest.locator("body")).to_have_attribute("data-phase","waiting")
            assert guest.locator(".mic-rings").evaluate("(el) => getComputedStyle(el).animationName") == "none"
            expect(host.locator("#start")).to_be_enabled()
            host.click("#close")
            expect(guest.locator("#notice")).to_contain_text("Room closed")
            assert not errors,errors
            print("PASS: reconnect snapshot, restart, stop, room close; no page errors")
            # Auto-detect creates the reply pipeline only after the guest language arrives.
            host.select_option("#guest","auto")
            host.click("#create")
            expect(host.locator("#link")).not_to_have_value("")
            auto_invite=host.input_value("#link")
            guest.goto(auto_invite)
            expect(guest.locator("#enable")).to_be_enabled()
            guest.click("#enable")
            expect(host.locator("#start")).to_be_enabled(timeout=15000)
            host.click("#start")
            expect(host.locator("#status")).to_contain_text("guest speaks first",timeout=25000)
            guest.evaluate("testTalk(true)")
            expect(host.locator(".translated")).to_have_text("Màn hình của tôi có sọc xanh.",timeout=12000)
            guest.evaluate("testTalk(false)")
            expect(host.locator("#status")).to_contain_text("Translating",timeout=10000)
            expect(guest.locator("#languages")).to_contain_text("English")
            host.wait_for_timeout(1600)
            host.evaluate("testTalk(true)")
            expect(guest.locator(".translated")).to_have_text(["My screen has a green line.","Hello"],timeout=12000)
            host.evaluate("testTalk(false)")
            host.click("#stop")
            host.click("#close")
            expect(guest.locator("#notice")).to_contain_text("Room closed")
            print("PASS: Auto-detect guest-first, language sync and dynamically opened reply session")

            host.select_option("#mode","simul")
            expect(host.locator("#guest")).to_have_value("en")
            host.click("#create")
            expect(host.locator("#link")).not_to_have_value("")
            simul_invite=host.input_value("#link")
            guest.goto(simul_invite)
            expect(guest.locator("#enable")).to_be_enabled()
            guest.click("#enable")
            expect(host.locator("#start")).to_be_enabled(timeout=15000)
            host.click("#start")
            expect(host.locator("#status")).to_contain_text("Translating",timeout=25000)
            host.evaluate("testTalk(true)")
            expect(guest.locator(".translated")).to_have_text("Hello",timeout=12000)
            host.evaluate("testTalk(false)")
            host.wait_for_timeout(1600)
            guest.evaluate("testTalk(true)")
            expect(host.locator(".translated")).to_have_text(["Hello","Màn hình của tôi có sọc xanh."],timeout=12000)
            guest.evaluate("testTalk(false)")
            assert set(modes)=={("vi","en"),("en","vi")},modes
            # Host refresh retains the invitation, but pauses the session safely.
            host.reload()
            expect(host.locator("#link")).to_have_value(simul_invite,timeout=12000)
            expect(host.locator("#start")).to_be_enabled(timeout=15000)
            host.click("#close")
            expect(guest.locator("#notice")).to_contain_text("Room closed")
            assert not errors,errors
            print("PASS: Live Translate directional sessions and Host reload pairing recovery")
            browser.close()
    finally:
        server.terminate()
        try: server.wait(timeout=5)
        except subprocess.TimeoutExpired: server.kill()

if __name__=="__main__": run()
