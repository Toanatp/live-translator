import { startAudioRecorderWorklet } from "./audio-recorder.js";
import { startAudioPlayerWorklet } from "./audio-player.js";
import { TranscriptAccumulator } from "./audio-diagnostics.js";
import {
  ConversationStore,
  localizeGuestUi,
  renderConversationMessage,
  SmartAutoScroller,
  playTurnAudio,
} from "./conversation-ui.js";
import { enhanceAllSelects, syncAllSelects } from "./modern-select.js";

const $ = id => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
const role = fragment.has("guest") ? "guest" : "host";
let credentials = role === "guest" ? { room: fragment.get("room"), token: fragment.get("guest") } : null;
const HOST_ROOM_KEY = "live-translator.dual.hostRoom";
if (role === "host") { try { credentials = JSON.parse(sessionStorage.getItem(HOST_ROOM_KEY)); } catch {} }
let socket, reconnectTimer, closed = false, state = {}, audio = null, starting = false;
let generation = 0, sessions = {}, localSettings = null, detected = null, floor = null;
let lastSpeech = 0, lastOutput = 0, playoutUntil = 0;
let rings = {host: [], guest: []}, captionItems = new Map(), captionSerial = 0;
const conversationStore = new ConversationStore();
const captionScroller = new SmartAutoScroller($("captions"), $("scrollToBottomBtn"));
let playingDualTurnId = null;
let api, qrUrl;
const OPEN = WebSocket.OPEN;
const SIMUL_SPEECH_PAUSE_MS = 900;
const SIMUL_MIN_OUTPUT_RMS = .004;
const now = () => performance.now();
const tell = text => { $("notice").textContent = text || ""; };
const send = data => {
  if (socket?.readyState === OPEN && socket.bufferedAmount < 256000) socket.send(data instanceof ArrayBuffer ? data : JSON.stringify(data));
};
const wsBase = () => (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
const isActive = () => state.active && socket?.readyState === OPEN;
const readLocal = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const pref = key => localStorage.getItem("live-translator." + key);
const isHost = role === "host";
$("role").textContent = isHost ? "Host · Staff" : "Guest";
$("hostPanel").hidden = $("hostActions").hidden = !isHost;
$("guestActions").hidden = isHost;
$("single").hidden = !isHost;
let guestSpeakingUntil = 0, guestPlayingUntil = 0, guestAnimationTimer = null, lastGuestMeter = 0;
if (!isHost) {
  document.title = "Live Translator · Guest";
  document.body.classList.add("guest-view");
  $("role").hidden = true;
  $("guestHero").hidden = false;
  $("guestWaves").hidden = false;
  document.querySelector(".guest-brand-mark").hidden = false;
  document.querySelector(".guest-brand-subtitle").hidden = false;
  document.querySelector("header").append($("languages"));
}
function guestLanguageName(code) {
  if (!code || code === "auto") return "Auto-detect";
  const raw = api?.languages?.[code] || api?.simulLanguages?.[code] || code;
  if (/\((Simplified|Traditional|Brazil|Portugal)\)$/i.test(raw)) return raw;
  return raw.replace(/\s*\([^)]*\)\s*$/, "").trim() || raw;
}
function activeGuestLangCode() {
  return state.settings?.detected || state.settings?.guest || (isHost ? $("guest")?.value : "") || "en";
}
function activeStaffLangCode() {
  return state.settings?.staff || (isHost ? $("staff")?.value : "") || "vi";
}
function guestPhase() {
  if (isHost) return;
  const i18n = localizeGuestUi(activeGuestLangCode());
  let phase = "idle";
  if (starting) phase = "connecting";
  else if (isActive() && audio) phase = now() < guestPlayingUntil ? "playing" : now() < guestSpeakingUntil ? "speaking" : "listening";
  else if (audio && state.hostConnected) phase = "waiting";
  document.body.dataset.phase = phase;
  $("guestMicLabel").textContent = ({
    idle: i18n.tapToStart,
    connecting: i18n.connecting,
    waiting: i18n.ready,
    listening: i18n.listening,
    speaking: i18n.speaking,
    playing: i18n.translating,
  })[phase];
  const heroTitle = document.querySelector("#guestHero h2");
  const heroSub = document.querySelector("#guestHero p");
  if (heroTitle) heroTitle.textContent = i18n.heroTitle;
  if (heroSub) heroSub.textContent = i18n.heroSubtitle;
  $("captions").dataset.emptyHint = i18n.emptyHint;
  if (phase === "playing" || phase === "speaking") {
    clearTimeout(guestAnimationTimer);
    guestAnimationTimer = setTimeout(guestPhase, Math.max(40, (phase === "playing" ? guestPlayingUntil : guestSpeakingUntil) - now() + 20));
  } else { clearTimeout(guestAnimationTimer); guestAnimationTimer = null; }
}
function guestInput(buf) {
  if (!isActive()) return;
  const t = now();
  if (t - lastGuestMeter >= 100) {
    lastGuestMeter = t;
    if (rms(buf) > .012) guestSpeakingUntil = t + 380;
    guestPhase();
  }
  send(buf);
}

function setOptions(el, entries, selected) {
  el.replaceChildren(...entries.map(([code, name]) => new Option(name, code)));
  if (entries.some(([code]) => code === selected)) el.value = selected;
}
function refreshSettings() {
  if (!api) return;
  const simul = $("mode").value === "simul";
  const languages = simul ? api.simulLanguages : api.languages;
  const entries = Object.entries(languages);
  const previousStaff = $("staff").value, previousGuest = $("guest").value;
  setOptions($("staff"), entries, languages[previousStaff] ? previousStaff : "vi");
  setOptions($("guest"), [...(simul ? [] : [["auto", "Auto-detect"]]), ...entries], languages[previousGuest] || (!simul && previousGuest === "auto") ? previousGuest : (simul ? "en" : "auto"));
  if ($("staff").value === $("guest").value) $("guest").value = simul ? ($("staff").value === "en" ? "vi" : "en") : "auto";
  const models = simul ? api.simulModels : api.agentModels;
  setOptions($("model"), Object.entries(models), pref(simul ? "model.simul" : "model.convo") || (simul ? api.simulModel : api.model));
  const voices = Array.isArray(api.voices) ? api.voices.map(v => [v,v]) : Object.entries(api.voices);
  setOptions($("voice"), voices.map(([v,n])=>[v,typeof n === "string" ? v + " · " + n : v]), pref("voice") || api.defaultVoice);
  $("modeHint").textContent = simul ? "Choose both languages. The two streams take turns to avoid speaker feedback." : "Auto-detect: the guest speaks first. Staff can reply once their language is detected. Turn-taking reduces feedback.";
  publishSettings();
}
function settings() {
  return Object.fromEntries(["staff","guest","mode","model","voice","output"].map(id=>[id,$(id).value]));
}
function publishSettings() {
  if (isHost && api && !state.active && !starting) send({type:"settings", settings:settings()});
}
function paint() {
  const s = state.settings || {};
  const staffLang = guestLanguageName(s.staff), guestLang = guestLanguageName(s.detected || s.guest);
  $("languages").textContent = s.staff ? (isHost ? staffLang + " ↔ " + guestLang : guestLang + " ↔ " + staffLang) : (isHost ? "" : "Live translation");
  let status = !credentials ? (isHost ? "Create a room to begin" : "Invalid invitation") :
    socket?.readyState !== OPEN ? "Connecting / reconnecting…" :
    !state.hostConnected ? "Waiting for staff" :
    !state.guestConnected ? "Waiting for guest" :
    !state.guestReady ? "Guest must enable microphone & speaker" :
    state.active ? (isHost && s.guest === "auto" && !detected ? "Listening · guest speaks first" : isHost && s.guest === "auto" && !sessions.host?.ready ? "Preparing reply channel…" : "Translating · take turns speaking") : starting ? "Opening Gemini sessions…" : "Connected · ready";
  $("status").textContent = status;
  if (isHost) {
    $("create").disabled = !!credentials;
    $("close").disabled = !credentials;
    $("start").disabled = !api || !state.hostConnected || !state.guestReady || !state.guestConnected || state.active || starting;
    $("stop").disabled = !state.active && !starting;
    for (const id of ["staff","guest","mode","model","voice","output"]) $(id).disabled = !!state.active || starting;
  } else {
    $("enable").disabled = !!audio || starting || !state.hostConnected;
    $("disable").disabled = !audio && !starting;
    $("status").textContent = !credentials || !state.hostConnected ? status : starting ? "Preparing your microphone and speaker…" : !audio ? "Tap the microphone to get ready" : state.active ? "Translating · take turns speaking" : "Connected · ready — waiting for staff";
    guestPhase();
  }
}
function handleReplayDual(turnId) {
  const msg = conversationStore.get(turnId);
  if (!msg) return;
  const staffCode = activeStaffLangCode();
  const guestCode = activeGuestLangCode();
  const fallbackLang = msg.speaker === "staff" ? (guestCode === "auto" ? "en" : guestCode) : staffCode;
  playTurnAudio(msg, {
    activeContext: audio?.playCtx || null,
    fallbackLang,
    onStart: (durationMs) => {
      const prev = playingDualTurnId;
      playingDualTurnId = turnId;
      // Guard host & guest mic forwarding against replayed speaker echo.
      playoutUntil = Math.max(now(), playoutUntil) + durationMs + 350;
      if (prev && prev !== turnId) repaintDualTurn(prev);
      repaintDualTurn(turnId);
    },
    onEnd: () => {
      const prev = playingDualTurnId;
      playingDualTurnId = null;
      if (prev) repaintDualTurn(prev);
    },
  }).catch((err) => console.warn("Dual replay failed:", err));
}
function repaintDualTurn(turnId) {
  const msg = conversationStore.get(turnId);
  if (!msg) return;
  const existing = captionItems.get(turnId) || null;
  const el = renderConversationMessage(existing, msg, {
    view: isHost ? "host" : "guest",
    staffLangCode: activeStaffLangCode(),
    guestLangCode: activeGuestLangCode(),
    isPlaying: playingDualTurnId === turnId,
    allowRoleToggle: false,
    onReplay: isHost ? handleReplayDual : null,
  });
  if (!existing) {
    captionItems.set(turnId, el);
    $("captions").append(el);
    if (captionItems.size > 60) {
      const key = captionItems.keys().next().value;
      captionItems.get(key).remove();
      captionItems.delete(key);
    }
  }
  captionScroller.onNewContent();
}
function render(item) {
  // Strictly determine speaker from audio source: host -> staff, guest -> guest.
  const speaker = item.role === "host" ? "staff" : "guest";
  if (!isHost) {
    // Guest only sees their own language: Guest original or Staff translation.
    const visible = speaker === "guest" ? item.input : item.output;
    if (!visible && item.status !== "translating") return;
  }
  conversationStore.upsert(item.id, {
    turnId: item.id,
    speaker,
    speakerManual: true,
    originalText: item.input || "",
    translatedText: item.output || "",
    sourceLanguage: speaker === "staff" ? activeStaffLangCode() : activeGuestLangCode(),
    targetLanguage: speaker === "staff" ? activeGuestLangCode() : activeStaffLangCode(),
    timestamp: item.timestamp || Date.now(),
    status: item.status || (item.output ? "completed" : "transcribing"),
    isFinal: item.status === "completed",
  });
  repaintDualTurn(item.id);
}
function clearCaptions() {
  $("captions").replaceChildren();
  captionItems.clear();
  conversationStore.clear();
  captionScroller.reset();
}
function syncState(next) {
  const wasActive = state.active;
  state = next;
  if (wasActive && !state.active) {
    if (isHost) stopHost(false);
    flush();
  }
  if (!wasActive && state.active) clearCaptions();
  if (!isHost) {
    if (!state.active) flush();
    if (audio) for (const track of audio.stream.getTracks()) track.enabled = !!state.active;
    if (Array.isArray(state.captions) && state.captions.length === 0 && captionItems.size > 0) {
      clearCaptions();
    }
    for (const item of state.captions || []) render(item);
    if (state.settings?.detected) {
      for (const id of captionItems.keys()) repaintDualTurn(id);
    }
  }
  paint();
}
function connectRoom() {
  if (!credentials || closed) return;
  clearTimeout(reconnectTimer);
  const ws = new WebSocket(wsBase() + "/ws/dual/" + encodeURIComponent(credentials.room));
  ws.binaryType = "arraybuffer"; socket = ws;
  ws.onopen = () => { ws.send(JSON.stringify({role,token:credentials.token})); paint(); };
  let authenticated = false;
  ws.onmessage = event => {
    if (ws !== socket) return;
    if (event.data instanceof ArrayBuffer) {
      if (!isActive()) return;
      if (isHost) ingest("guest", event.data);
      else play(event.data);
      return;
    }
    let msg; try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "state") {
      const first = !authenticated; authenticated = true;
      syncState(msg);
      if (first) {
        if (isHost) publishSettings();
        else if (audio) send({type:"ready",value:true});
      }
    } else if (msg.type === "caption" && !isHost) render(msg.item);
    else if (msg.type === "flush") flush();
    else if (msg.type === "closed") { closed = true; credentials = null; state = {}; if (isHost) stopHost(false); else releaseAudio(); tell("Room closed by staff."); paint(); }
  };
  ws.onclose = e => {
    if (ws !== socket) return;
    state = {};
    if (isHost) stopHost(false);
    else { if (audio) for (const track of audio.stream.getTracks()) track.enabled = false; flush(); }
    if (e.code === 1008 || !authenticated && e.code === 1006) {
      // Invalid/replaced invite may be rejected before the WebSocket upgrade.
      // Retry transient network errors; the user can always leave/reopen the invitation.
      if (e.code === 1008) { closed = true; tell("Invitation invalid or already in use."); releaseAudio(); }
    }
    paint();
    if (!closed && credentials) reconnectTimer = setTimeout(connectRoom, 1500);
  };
}
async function createRoom() {
  $("create").disabled = true;
  try {
    const response = await fetch("/api/dual/rooms",{method:"POST"});
    if (!response.ok) throw Error("Could not create room");
    const data = await response.json();
    credentials = {room:data.room,token:data.hostToken,guestToken:data.guestToken};
    try { sessionStorage.setItem(HOST_ROOM_KEY,JSON.stringify(credentials)); } catch {}
    closed = false;
    $("pair").hidden = false;
    $("origin").value = location.origin;
    connectRoom();
    await makeInvite();
  } catch (e) { tell(e.message); paint(); }
}
async function makeInvite() {
  if (!credentials) return;
  try {
    const base = new URL($("origin").value);
    if (!["https:","http:"].includes(base.protocol) || base.username || base.password) throw Error("Enter a valid server origin");
    const link = new URL("/dual",base.origin);
    link.hash = new URLSearchParams({room:credentials.room,guest:credentials.guestToken});
    $("link").value = link.href;
    try { sessionStorage.setItem(HOST_ROOM_KEY,JSON.stringify({...credentials,origin:base.origin})); } catch {}
    if (base.protocol !== "https:" && !["localhost","127.0.0.1","[::1]"].includes(base.hostname)) tell("Guest microphone requires trusted HTTPS, not HTTP LAN.");
    const response = await fetch("/api/dual/qr",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:link.href})});
    if (!response.ok) throw Error("QR generation failed; copy the invitation link.");
    if (qrUrl) URL.revokeObjectURL(qrUrl);
    qrUrl = URL.createObjectURL(await response.blob());
    $("qr").src = qrUrl; $("qr").hidden = false;
  } catch(e) { tell(e.message); }
}
function closeRoom() {
  stopHost(true); send({type:"close"}); closed = true;
  clearTimeout(reconnectTimer); credentials = null; state = {};
  try { sessionStorage.removeItem(HOST_ROOM_KEY); } catch {}
  $("pair").hidden = true; $("link").value = ""; $("qr").hidden = true;
  if (qrUrl) URL.revokeObjectURL(qrUrl);
  clearCaptions(); paint();
}
async function initAudio(callback, attempt) {
  if (!navigator.mediaDevices?.getUserMedia) throw Error("Microphone unavailable. Open this page over trusted HTTPS.");
  // Start both contexts in the original click gesture (Safari autoplay).
  const recorder = startAudioRecorderWorklet(callback, []);
  const player = startAudioPlayerWorklet([]);
  const results = await Promise.allSettled([recorder,player]);
  if (results.some(x=>x.status === "rejected") || generation !== attempt) {
    for (const result of results) if (result.status === "fulfilled") {
      const [,context,stream] = result.value;
      if (stream?.getTracks) stream.getTracks().forEach(t=>t.stop());
      context.close().catch(()=>{});
    }
    throw Error(results.find(x=>x.status === "rejected")?.reason?.message || "Audio cancelled");
  }
  const [recNode, recCtx, stream] = results[0].value;
  const [playNode, playCtx] = results[1].value;
  audio = {recNode,recCtx,stream,playNode,playCtx};
  for (const t of stream.getTracks()) t.enabled = isHost || isActive();
  for (const t of stream.getTracks()) t.addEventListener("ended",()=>{
    if (audio?.stream !== stream) return;
    if (isHost) stopHost(true); else disableGuest();
    tell("Microphone disconnected. Enable audio again.");
  });
}
function releaseAudio() {
  const old = audio; audio = null;
  if (old) {
    old.stream.getTracks().forEach(t=>t.stop());
    old.recNode.disconnect(); old.playNode.disconnect();
    old.recCtx.close().catch(()=>{}); old.playCtx.close().catch(()=>{});
  }
}
function flush() {
  audio?.playNode.port.postMessage({command:"endOfAudio"}); playoutUntil = 0;
  if (!isHost) { guestPlayingUntil = guestSpeakingUntil = 0; guestPhase(); }
}
function play(buffer) {
  if (!audio) return;
  audio.playNode.port.postMessage(buffer);
  if (!isHost && isActive()) {
    guestPlayingUntil = Math.max(now(),guestPlayingUntil) + buffer.byteLength / 48;
    guestPhase();
  }
}
function resume() { for (const ctx of [audio?.recCtx,audio?.playCtx]) if (ctx?.state === "suspended") ctx.resume().catch(()=>{}); }
document.addEventListener("pointerdown", resume); document.addEventListener("visibilitychange",()=>{if (!document.hidden) resume();});
async function enableGuest() {
  if (starting || audio) return;
  starting = true; const attempt = ++generation; paint(); tell("");
  try {
    await initAudio(guestInput,attempt);
    if (generation !== attempt) return;
    send({type:"ready",value:true});
  } catch(e) { if (generation === attempt) tell(e.message); }
  finally { if (generation === attempt) { starting = false; paint(); } }
}
function disableGuest() {
  generation++; starting = false; send({type:"ready",value:false}); releaseAudio(); guestSpeakingUntil = guestPlayingUntil = 0; paint();
}
function setupPayload() {
  return {glossary:readLocal("live-translator.glossary.v2",api?.defaultGlossary || []),model:localSettings.model,voice:localSettings.voice,
    pausePreset:pref("vad.pausePreset"),translationStyle:pref("translationStyle") || "neutral",
    matchSpeaker:localSettings.mode === "simul" && pref("voiceMode") === "match"};
}
function openAI(side, source, target, attempt, auto=false) {
  return new Promise((resolve,reject)=>{
    const query = new URLSearchParams({source,target,dual_ready:"true"});
    if (auto) query.set("convo","true");
    else if (localSettings.mode === "simul") query.set("simul","true");
    const ws = new WebSocket(wsBase()+"/ws/dual-host/"+encodeURIComponent(credentials.room+"-"+side+"-"+attempt)+"?"+query);
    const channel = {ws,ready:false, input:new TranscriptAccumulator(), output:new TranscriptAccumulator(), item:null, complete:false, pendingAudio:[]};
    sessions[side] = channel;
    const timer = setTimeout(()=>{ reject(Error("Gemini session timed out")); ws.close(); },20000);
    channel.cancel = () => { clearTimeout(timer); reject(Error("Session stopped")); };
    ws.onopen = ()=>ws.send(JSON.stringify(setupPayload()));
    ws.onmessage = event=>{
      if (generation !== attempt || sessions[side] !== channel) return;
      let msg; try { msg = JSON.parse(event.data); } catch {return;}
      if (msg.dualReady) { clearTimeout(timer); channel.ready = true; resolve(); paint(); }
      if (!isActive()) return;
      if (msg.detectedGuestLang?.code && side === "guest" && localSettings.guest === "auto") updateDetected(msg.detectedGuestLang.code,attempt);
      handleAI(side, channel, msg);
    };
    ws.onclose = ()=>{clearTimeout(timer); reject(Error("Gemini connection closed")); if (generation === attempt && sessions[side] === channel) {tell("Gemini disconnected; start again.");stopHost(true);}};
    ws.onerror = ()=>{reject(Error("Gemini connection failed"));};
  });
}
function closeAI(side) {
  const channel = sessions[side];
  delete sessions[side];
  if (channel) { channel.cancel?.(); channel.ws.onclose = null; channel.ws.onmessage = null; channel.ws.close(); }
}
function updateDetected(code,attempt) {
  if (!api?.languages?.[code] || code === localSettings.staff || detected === code) return;
  detected = code; send({type:"detected",language:code});
  closeAI("host");
  openAI("host",localSettings.staff,code,attempt).catch(e=>{if (generation === attempt) {tell(e.message);stopHost(true);}});
  paint();
}
function stopHost(notify=true) {
  generation++; starting = false;
  if (notify) send({type:"stop"});
  state.active = false; for (const side of Object.keys(sessions)) closeAI(side);
  releaseAudio(); floor = null; rings = {host:[],guest:[]}; playoutUntil = 0;
  paint();
}
async function startHost() {
  if (starting || !state.guestReady || !state.guestConnected) return;
  if ($("staff").value === $("guest").value) {tell("Choose different languages.");return;}
  localSettings = settings(); send({type:"settings",settings:localSettings});
  starting = true; detected = null; const attempt = ++generation; paint(); tell("");
  floor = null; playoutUntil = 0; rings = {host:[],guest:[]};
  try {
    await initAudio(buf=>ingest("host",buf),attempt);
    if (generation !== attempt) return;
    const s = localSettings;
    const jobs = [openAI("guest",s.guest,s.staff,attempt,s.guest === "auto")];
    if (s.guest !== "auto") jobs.push(openAI("host",s.staff,s.guest,attempt));
    await Promise.all(jobs);
    if (generation !== attempt || !state.guestReady || !state.guestConnected) throw Error("Guest disconnected");
    clearCaptions();
    send({type:"start"});
  } catch(e) { if (generation === attempt) {tell(e.message);stopHost(true);} }
  finally { if (generation === attempt) {starting=false;paint();} }
}
function rms(buffer) {
  const v = new Int16Array(buffer); let sum = 0;
  for (let i=0;i<v.length;i++) sum += v[i]*v[i];
  return Math.sqrt(sum/Math.max(1,v.length))/32768;
}
function pushAI(channel, data) {
  if (channel?.ready && channel.ws.readyState === OPEN && channel.ws.bufferedAmount < 128000) channel.ws.send(data);
}
function ingest(side, data) {
  if (!isActive() || !(data instanceof ArrayBuffer) || data.byteLength%2) return;
  const channel = sessions[side], t = now();
  if (!channel?.ready) return;
  const voiced = rms(data) > .012;
  // Live Translate can speak before the source finishes. Hold its playback
  // until a pause so the echo gate does not cut off the same source mid-sentence.
  if (side === floor && !voiced && t - lastSpeech >= SIMUL_SPEECH_PAUSE_MS && channel.pendingAudio.length) {
    for (const buffer of channel.pendingAudio.splice(0)) playTranslation(side, buffer);
  }
  // One speaker owns a turn. While translated speech plays, neither input is
  // forwarded (cross-device echo cannot reliably be cancelled by browser AEC).
  if (t < playoutUntil) {
    rings[side] = [];
    // Keep Live Translate's source clock advancing so it can finish the last
    // words without hearing the translated phrase coming from the speaker.
    if (localSettings.mode === "simul" && floor === side) pushAI(channel, new ArrayBuffer(data.byteLength));
    return;
  }
  if (floor && t-lastSpeech > 1200 && (sessions[floor]?.complete || t-lastOutput>11000 || localSettings.mode==="simul" && t-lastOutput>2200)) {
    floor=null;
  }
  if (!floor) {
    const ring = rings[side]; ring.push(data); if (ring.length>16) ring.shift();
    if (!voiced) return;
    floor=side; lastSpeech=t; lastOutput=t; channel.complete=false;
    channel.item=null; channel.input.reset(); channel.output.reset();
    for (const chunk of ring) pushAI(channel,chunk);
    rings={host:[],guest:[]}; return;
  }
  if (floor !== side) return;
  if (voiced) lastSpeech=t;
  pushAI(channel,data);
}
function decodePCM(value) {
  const raw=atob(value.replace(/-/g,"+").replace(/_/g,"/")); const buf=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++) buf[i]=raw.charCodeAt(i);
  return buf.buffer;
}
function playTranslation(side, buffer) {
  const output = localSettings.output;
  if (output === "both" || output === "host" || side === "guest") play(buffer);
  if (output === "both" || output === "destination" && side === "host") send(buffer);
  playoutUntil = Math.max(now(), playoutUntil - 100) + buffer.byteLength / 48 + 100;
}
function handleAI(side, channel, msg) {
  if (msg.inputTranscription?.text || msg.outputTranscription?.text) {
    if (!channel.item) {
      channel.item = {
        id: side + "-" + (++captionSerial),
        role: side,
        input: "",
        output: "",
        timestamp: Date.now(),
        status: "transcribing",
      };
    }
    if (msg.inputTranscription?.text) {
      channel.item.input = channel.input.feed(msg.inputTranscription.text, !!msg.inputTranscription.finished);
      if (msg.inputTranscription.finished && !channel.item.output) {
        channel.item.status = "translating";
      }
    }
    if (msg.outputTranscription?.text) {
      channel.item.output = channel.output.feed(msg.outputTranscription.text, !!msg.outputTranscription.finished);
      channel.item.status = msg.outputTranscription.finished ? "completed" : "translating";
    }
    render(channel.item);
    send({ type: "caption", item: channel.item });
    lastOutput = now();
  }
  for (const part of msg.content?.parts || []) {
    if (!part.inlineData?.mimeType?.startsWith("audio/pcm")) continue;
    const buffer = decodePCM(part.inlineData.data);
    if (!buffer.byteLength || localSettings.mode === "simul" && rms(buffer) < SIMUL_MIN_OUTPUT_RMS) continue;
    if (channel.item) conversationStore.appendAudio(channel.item.id, buffer);
    lastOutput = now();
    if (localSettings.mode === "simul" && floor === side && now() - lastSpeech < SIMUL_SPEECH_PAUSE_MS) {
      channel.pendingAudio.push(buffer);
    } else {
      for (const pending of channel.pendingAudio.splice(0)) playTranslation(side, pending);
      playTranslation(side, buffer);
    }
  }
  if (msg.interrupted) { channel.pendingAudio.length = 0; flush(); send({ type: "flush" }); }
  if (msg.turnComplete || msg.interrupted) {
    if (channel.item) {
      channel.item.status = "completed";
      render(channel.item);
      send({ type: "caption", item: channel.item });
    }
    channel.complete = true;
    channel.item = null;
    channel.input.reset();
    channel.output.reset();
  }
}

if(isHost){
  $("create").onclick=createRoom; $("invite").onclick=makeInvite; $("close").onclick=closeRoom;
  $("copy").onclick=async()=>{try{await navigator.clipboard.writeText($("link").value);tell("Invitation copied.");}catch{$("link").select();tell("Copy the selected link manually.");}};
  $("start").onclick=startHost; $("stop").onclick=()=>stopHost(true);
  $("mode").onchange=refreshSettings;
  for(const id of ["staff","guest","model","voice","output"]) $(id).onchange=publishSettings;
  if (credentials?.room && credentials?.token && credentials?.guestToken) {
    $("pair").hidden = false;
    $("origin").value = credentials.origin || location.origin;
    connectRoom(); makeInvite();
  } else credentials = null;
}else{
  $("enable").onclick=enableGuest; $("disable").onclick=disableGuest;
  connectRoom();
}
Promise.all([fetch("/api/languages").then(r=>r.json()),fetch("/api/glossary/defaults").then(r=>r.json()).catch(()=>({pairs:[]}))]).then(([data,glossary])=>{
  api=data;api.defaultGlossary=glossary.pairs;
  if(isHost){refreshSettings(); $("staff").value="vi"; if($("guest").value==="vi") $("guest").value="auto";publishSettings(); syncAllSelects(document);}
  paint();
}).catch(()=>tell("Could not load configuration. Reload the page."));
if (isHost) enhanceAllSelects(document);
// A fresh invitation may change only the URL fragment on an existing guest tab.
window.addEventListener("hashchange",()=>location.reload());
window.addEventListener("pagehide",()=>{closed=true;clearTimeout(reconnectTimer); if(isHost) stopHost(true); else disableGuest();socket?.close();});
paint();
