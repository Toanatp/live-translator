# Dual Device / Local-first

The main translator remains unchanged. Use **Dual Device** in the header (or `/dual`).

## Architecture

- The existing FastAPI server serves the two browser clients and a room WebSocket (`/ws/dual/{room}`). Run one server per local network when local routing is desired.
- Host and Guest communicate with that server over the same local network. QR generation is local; there is no third-party signaling, TURN, VPS relay, or WebRTC dependency.
- The Host opens and coordinates the two existing Gemini WebSocket translation pipelines. Only the backend sends audio to the Gemini API on the Internet. The Guest never receives the API key.
- The Guest receives only the Host-selected output, shared captions and state. The Guest may grant/revoke its own microphone consent. Host and Guest use separate cryptographically random room tokens.
- Rooms and recent captions are held in server RAM. Stop the conversation, close the room after use, and avoid recording personal data. Guest disconnects stop the room and require a fresh Host start; reconnect restores recent captions. A refresh of the Host in the same tab retains room credentials while the server room exists.
- The first version uses automatic **turn-taking** and playback gating on both inputs to reduce acoustic feedback. It is not full-duplex simultaneous speech and does not guarantee removal of echo in a real store.

## Local testing (single PC)

Run from the project root with a configured Gemini API key (environment variable `GOOGLE_API_KEY` or `app/.env`):

```powershell
uv sync
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open `http://localhost:8000/dual` in Chrome, create a room, copy the invitation and open it in a different browser/profile (or a phone emulator). The Guest must press **Enable microphone & speaker** once. The Host chooses the languages/model and presses **Start translation**.

## Store deployment (same Wi-Fi/LAN, iPad or phone as Guest)

Use a PC/server in the store running FastAPI. The Host can be its browser or another phone/tablet on the same LAN.

1. Choose a stable local IP/hostname for the server. Ensure both clients can reach that LAN address; guest Wi-Fi/AP isolation can prevent communication.
2. Prepare a TLS certificate for that LAN hostname/IP signed by a CA trusted by both devices (e.g. a managed internal CA, or mkcert for development). Never disable certificate validation on store devices. For iPad/iPhone the CA must be installed and explicitly trusted when using a private CA. Do not distribute the CA private key.
3. Start a single worker, using your own certificate paths:

```powershell
uv run uvicorn app.main:app --host 0.0.0.0 --port 8443 --ssl-certfile "C:\\path\\lan-cert.pem" --ssl-keyfile "C:\\path\\lan-key.pem"
```

4. Allow the chosen port on the trusted/private LAN only if your network policy permits it. Do not expose the service to the public Internet as-is. No application-wide login/rate limiter is implemented.
5. Open `https://<LAN-IP-or-hostname>:8443/dual` on the staff device, create a room and scan its QR on the Guest. If the Host used localhost, replace the **Guest-accessible server origin** with the LAN HTTPS origin before generating the invite. An ordinary HTTP LAN address cannot reliably access the microphone.
6. Start the conversation; only the Internet connection to Gemini is required for translation. The local room does not use a public relay. If the PC/server is shut down, the room is unavailable.

Use one process/worker because room state is in memory. Multi-worker/multi-store central deployments need shared room state or sticky routing and app authentication.

## Modes and constraints

- **Conversation / Gemini Live:** known language pairs, or Auto-detect guest language. In Auto mode the Guest speaks first; the reverse channel is created once the existing detector identifies a language. Staff should wait until the reverse channel is ready. 
- **Live Translate:** choose both languages explicitly; two directional sessions use the fixed-target API. Translated audio waits for a pause in source speech so speaker feedback protection does not cut off the source mid-sentence.
- Playback can be restricted to the listener, both devices, or the Host. With two devices near one another, listener-only is recommended.
- Browser permission and speaker activation must be granted on each physical device. A Host cannot override Guest consent.
- Real iPadOS/Safari, Wi-Fi behavior, microphone gain, cross-device echo and live Gemini access must be verified at the store.

## Offline regression tests (no Gemini quota)

```powershell
uv run python -m unittest discover -s tests -p test_dual_room.py -v
uv run --with playwright python tests/dual_browser_smoke.py
```

The browser smoke test uses two independent Chromium browser contexts, synthetic Web Audio microphones, actual PCM worklets, an actual local FastAPI room WebSocket and mocked Gemini responses; no live API call is made. It starts and stops its own temporary test server.

## End-to-end test with Gemini Live

Start the app with a working Gemini API key, then run from the project root with Chrome installed:

```powershell
uv run --locked --with playwright python tests/dual_browser_e2e.py
```

Use `--mode conversation`, `--mode simul`, or `--mode auto` to run one case, and `--base-url https://your-server:8443` to test another running instance. Use `--browser-channel chromium` after installing Playwright's Chromium if Chrome is unavailable.

The test uses the recorded synthetic speech in `tests/fixtures` and two independent browser contexts. It checks QR pairing, guest consent, shared captions, and non-silent PCM delivered only to the listener. Auto-detect exercises English → Russian with Vietnamese replies. Simul enables Match speaker. These tests use Gemini API quota. Real microphones, iPad Safari, LAN/TLS setup, and acoustic echo need physical-device testing.
