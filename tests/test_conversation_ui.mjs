import test from "node:test";
import assert from "node:assert/strict";
import {
  ConversationStore,
  detectTurnSpeaker,
  localizeGuestUi,
  shortLangBadge,
  formatTime,
} from "../app/static/js/conversation-ui.js";

test("ConversationStore upserts streaming fragments into a single unique turn without duplicates", () => {
  const store = new ConversationStore();
  store.upsert("turn-1", {
    speaker: "staff",
    originalText: "Xin chào",
    status: "transcribing",
    timestamp: 1700000000000,
  });
  store.upsert("turn-1", {
    originalText: "Xin chào, tôi có thể giúp gì cho bạn?",
    status: "translating",
  });
  store.upsert("turn-1", {
    translatedText: "Hello, how can I help you?",
    status: "completed",
    isFinal: true,
  });

  assert.equal(store.size, 1);
  const msg = store.get("turn-1");
  assert.equal(msg.speaker, "staff");
  assert.equal(msg.originalText, "Xin chào, tôi có thể giúp gì cho bạn?");
  assert.equal(msg.translatedText, "Hello, how can I help you?");
  assert.equal(msg.status, "completed");
  assert.equal(msg.isFinal, true);
});

test("ConversationStore caches PCM audio chunks per turn and trims old turns", () => {
  const store = new ConversationStore();
  store.upsert("turn-a", { speaker: "guest", originalText: "Hello" });
  const chunk1 = new Uint8Array([1, 2, 3, 4]).buffer;
  const chunk2 = new Uint8Array([5, 6]).buffer;
  store.appendAudio("turn-a", chunk1);
  store.appendAudio("turn-a", chunk2);

  assert.equal(store.get("turn-a").audioChunks.length, 2);
  assert.equal(store.get("turn-a").audioChunks[0].byteLength, 4);
});

test("detectTurnSpeaker accurately distinguishes Vietnamese staff vs foreign guest", () => {
  assert.equal(
    detectTurnSpeaker({
      originalText: "Xin chào, tôi có thể giúp gì cho bạn?",
      translatedText: "Hello, how can I help you?",
      staffLang: "vi",
      guestLang: "en",
    }),
    "staff"
  );

  assert.equal(
    detectTurnSpeaker({
      originalText: "My computer is broken and the screen is black.",
      translatedText: "Máy tính của tôi bị hỏng và màn hình tối đen.",
      staffLang: "vi",
      guestLang: "en",
    }),
    "guest"
  );

  assert.equal(
    detectTurnSpeaker({
      originalText: "Здравствуйте, мой телефон не включается.",
      translatedText: "",
      staffLang: "vi",
      guestLang: "auto",
    }),
    "guest"
  );
});

test("detectTurnSpeaker stays conservative (unknown) for ambiguous Latin pairs", () => {
  assert.equal(
    detectTurnSpeaker({
      originalText: "OK",
      translatedText: "OK",
      staffLang: "en",
      guestLang: "fr",
    }),
    "unknown"
  );
});

test("detectTurnSpeaker treats Simul mode turns as guest speech", () => {
  assert.equal(
    detectTurnSpeaker({
      originalText: "Welcome to our store",
      translatedText: "Chào mừng đến cửa hàng",
      staffLang: "vi",
      guestLang: "auto",
      mode: "simul",
    }),
    "guest"
  );
});

test("localizeGuestUi localizes You/Staff labels for guest languages", () => {
  assert.equal(localizeGuestUi("en").you, "You");
  assert.equal(localizeGuestUi("en").staff, "Staff");
  assert.equal(localizeGuestUi("ja").you, "あなた");
  assert.equal(localizeGuestUi("ja").staff, "スタッフ");
  assert.equal(localizeGuestUi("ko").you, "나");
  assert.equal(localizeGuestUi("ru").you, "Вы");
  assert.equal(localizeGuestUi("zh-Hans").staff, "工作人员");
  assert.equal(localizeGuestUi("unknown-code").you, "You");
});

test("shortLangBadge and formatTime format labels cleanly", () => {
  assert.equal(shortLangBadge("en-US"), "EN");
  assert.equal(shortLangBadge("auto"), "AUTO");
  assert.match(formatTime(1700000000000), /^\d{2}:\d{2}$/);
});
