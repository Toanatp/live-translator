/**
 * AppearanceController: ChatGPT-style "Giao diện" (Appearance) theme engine.
 * Supports System/Light/Dark color modes, curated presets, accent colors,
 * custom background & foreground pickers, and advanced font/size/width controls.
 */

const STORAGE_KEY = "live-translator.appearance.v1";

export const ACCENT_PRESETS = {
  default: { label: "Mặc định", hex: "#2563eb", hover: "#1d4ed8", softLight: "#eff6ff", softDark: "rgba(37, 99, 235, 0.2)" },
  violet:  { label: "Tím Gemini", hex: "#7c3aed", hover: "#6d28d9", softLight: "#f3e8ff", softDark: "rgba(124, 58, 237, 0.22)" },
  teal:    { label: "Xanh ngọc", hex: "#0d9488", hover: "#0f766e", softLight: "#ccfbf1", softDark: "rgba(13, 148, 136, 0.22)" },
  green:   { label: "Xanh lá", hex: "#16a34a", hover: "#15803d", softLight: "#dcfce7", softDark: "rgba(22, 163, 74, 0.22)" },
  orange:  { label: "Cam san hô", hex: "#ea580c", hover: "#c2410c", softLight: "#ffedd5", softDark: "rgba(234, 88, 12, 0.22)" },
  rose:    { label: "Hồng đỏ", hex: "#e11d48", hover: "#be123c", softLight: "#ffe4e6", softDark: "rgba(225, 29, 72, 0.22)" },
};

export const THEME_PRESETS = {
  liveblue: {
    label: "Live Blue (Mặc định)",
    colorMode: "light",
    accent: "default",
    bg: "",
    fg: "",
    fontFamily: "inter",
  },
  chatgpt: {
    label: "ChatGPT",
    colorMode: "dark",
    accent: "default",
    bg: "#0d0d0d",
    fg: "#ececec",
    fontFamily: "system",
  },
  warmpaper: {
    label: "Dịu mắt (Warm Paper)",
    colorMode: "light",
    accent: "teal",
    bg: "#faf7f2",
    fg: "#1f2937",
    fontFamily: "inter",
  },
  midnight: {
    label: "Đêm sâu (Midnight)",
    colorMode: "dark",
    accent: "violet",
    bg: "#0b1120",
    fg: "#f1f5f9",
    fontFamily: "inter",
  },
};

const FONT_STACKS = {
  inter: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif",
  system: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  segoe: "'Segoe UI', Tahoma, Geneva, Verdana, sans-serif",
  mono: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
};

const FONT_SIZES = {
  sm: "0.96rem",
  md: "1.08rem",
  lg: "1.2rem",
  xl: "1.34rem",
};

const FEED_WIDTHS = {
  compact: "740px",
  standard: "860px",
  wide: "1060px",
};

export const DEFAULT_APPEARANCE = {
  colorMode: "light", // "system" | "light" | "dark"
  preset: "liveblue",
  accent: "default",
  bg: "",
  fg: "",
  fontFamily: "inter",
  fontSize: "md",
  feedWidth: "standard",
};

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_APPEARANCE, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

function resolveColorMode(mode) {
  if (mode === "dark" || mode === "light") return mode;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function normalizeHex(val) {
  if (!val) return "";
  const v = val.trim();
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : "";
}

export function applyAppearanceToDocument(state) {
  const root = document.documentElement;
  const effectiveTheme = resolveColorMode(state.colorMode);
  root.dataset.theme = effectiveTheme;

  const accent = ACCENT_PRESETS[state.accent] || ACCENT_PRESETS.default;
  root.style.setProperty("--primary", accent.hex);
  root.style.setProperty("--primary-hover", accent.hover);
  root.style.setProperty(
    "--primary-soft",
    effectiveTheme === "dark" ? accent.softDark : accent.softLight
  );

  const bgHex = normalizeHex(state.bg);
  const fgHex = normalizeHex(state.fg);
  if (bgHex) {
    root.style.setProperty("--custom-bg", bgHex);
    root.dataset.customBg = "true";
  } else {
    root.style.removeProperty("--custom-bg");
    delete root.dataset.customBg;
  }

  if (fgHex) {
    root.style.setProperty("--custom-fg", fgHex);
    root.dataset.customFg = "true";
  } else {
    root.style.removeProperty("--custom-fg");
    delete root.dataset.customFg;
  }

  root.style.setProperty("--app-font-family", FONT_STACKS[state.fontFamily] || FONT_STACKS.inter);
  root.style.setProperty("--conv-primary-size", FONT_SIZES[state.fontSize] || FONT_SIZES.md);
  root.style.setProperty("--conv-max-width", FEED_WIDTHS[state.feedWidth] || FEED_WIDTHS.standard);
}

export class AppearanceController {
  constructor() {
    this.state = loadState();
    applyAppearanceToDocument(this.state);
    this._bindSystemMedia();
    this._bindUi();
  }

  _bindSystemMedia() {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (this.state.colorMode === "system") {
        applyAppearanceToDocument(this.state);
        this._syncUi();
      }
    };
    if (mq.addEventListener) mq.addEventListener("change", onChange);
  }

  _update(patch) {
    this.state = { ...this.state, ...patch };
    saveState(this.state);
    applyAppearanceToDocument(this.state);
    this._syncUi();
  }

  _bindUi() {
    this.modeCards = Array.from(document.querySelectorAll("[data-color-mode]"));
    this.presetSelect = document.getElementById("appearancePresetSelect");
    this.accentSelect = document.getElementById("appearanceAccentSelect");
    this.accentDot = document.getElementById("appearanceAccentDot");
    this.bgInput = document.getElementById("appearanceBgInput");
    this.bgSwatch = document.getElementById("appearanceBgSwatch");
    this.bgHexLabel = document.getElementById("appearanceBgHex");
    this.fgInput = document.getElementById("appearanceFgInput");
    this.fgSwatch = document.getElementById("appearanceFgSwatch");
    this.fgHexLabel = document.getElementById("appearanceFgHex");
    this.resetBtn = document.getElementById("appearanceResetBtn");
    this.copyBtn = document.getElementById("appearanceCopyBtn");
    this.statusNote = document.getElementById("appearanceStatusNote");

    this.advancedToggle = document.getElementById("appearanceAdvancedToggle");
    this.advancedBody = document.getElementById("appearanceAdvancedBody");
    this.fontSelect = document.getElementById("appearanceFontSelect");
    this.sizeSelect = document.getElementById("appearanceSizeSelect");
    this.widthSelect = document.getElementById("appearanceWidthSelect");

    for (const card of this.modeCards) {
      card.addEventListener("click", () => {
        const nextMode = card.dataset.colorMode;
        // Clear custom bg/fg overrides when switching light <-> dark so the
        // built-in theme surfaces stay legible automatically.
        this._update({ colorMode: nextMode, bg: "", fg: "" });
      });
    }

    if (this.presetSelect) {
      this.presetSelect.addEventListener("change", () => {
        const key = this.presetSelect.value;
        const p = THEME_PRESETS[key];
        if (!p) return;
        this._update({
          preset: key,
          colorMode: p.colorMode,
          accent: p.accent,
          bg: p.bg,
          fg: p.fg,
          fontFamily: p.fontFamily,
        });
      });
    }

    if (this.accentSelect) {
      this.accentSelect.addEventListener("change", () => {
        this._update({ accent: this.accentSelect.value });
      });
    }

    if (this.bgInput) {
      this.bgInput.addEventListener("input", () => {
        this._update({ bg: this.bgInput.value });
      });
    }

    if (this.fgInput) {
      this.fgInput.addEventListener("input", () => {
        this._update({ fg: this.fgInput.value });
      });
    }

    if (this.resetBtn) {
      this.resetBtn.addEventListener("click", () => {
        this._update({ ...DEFAULT_APPEARANCE });
        this._flashStatus("Đã đặt lại giao diện mặc định");
      });
    }

    if (this.copyBtn) {
      this.copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(this.state, null, 2));
          this._flashStatus("Đã sao chép cấu hình giao diện");
        } catch {
          this._flashStatus("Không thể sao chép vào clipboard");
        }
      });
    }

    if (this.advancedToggle && this.advancedBody) {
      this.advancedToggle.addEventListener("click", () => {
        const open = this.advancedBody.classList.contains("hidden");
        this.advancedBody.classList.toggle("hidden", !open);
        this.advancedToggle.setAttribute("aria-expanded", String(open));
      });
    }

    if (this.fontSelect) {
      this.fontSelect.addEventListener("change", () => {
        this._update({ fontFamily: this.fontSelect.value });
      });
    }
    if (this.sizeSelect) {
      this.sizeSelect.addEventListener("change", () => {
        this._update({ fontSize: this.sizeSelect.value });
      });
    }
    if (this.widthSelect) {
      this.widthSelect.addEventListener("change", () => {
        this._update({ feedWidth: this.widthSelect.value });
      });
    }

    this._syncUi();
  }

  _flashStatus(text) {
    if (!this.statusNote) return;
    this.statusNote.textContent = text;
    this.statusNote.classList.remove("hidden");
    clearTimeout(this._noteTimer);
    this._noteTimer = setTimeout(() => {
      this.statusNote.classList.add("hidden");
    }, 2400);
  }

  _syncUi() {
    const effectiveTheme = resolveColorMode(this.state.colorMode);
    for (const card of this.modeCards) {
      const active = card.dataset.colorMode === this.state.colorMode;
      card.classList.toggle("active", active);
      card.setAttribute("aria-pressed", String(active));
    }

    if (this.presetSelect && this.presetSelect.value !== this.state.preset) {
      this.presetSelect.value = this.state.preset;
    }
    if (this.accentSelect && this.accentSelect.value !== this.state.accent) {
      this.accentSelect.value = this.state.accent;
    }
    const accent = ACCENT_PRESETS[this.state.accent] || ACCENT_PRESETS.default;
    if (this.accentDot) this.accentDot.style.backgroundColor = accent.hex;

    const displayBg = normalizeHex(this.state.bg) || (effectiveTheme === "dark" ? "#0D0D0D" : "#F4F7FF");
    const displayFg = normalizeHex(this.state.fg) || (effectiveTheme === "dark" ? "#ECECEC" : "#0F172A");

    if (this.bgInput) this.bgInput.value = displayBg.toLowerCase();
    if (this.bgSwatch) this.bgSwatch.style.backgroundColor = displayBg;
    if (this.bgHexLabel) this.bgHexLabel.textContent = displayBg;

    if (this.fgInput) this.fgInput.value = displayFg.toLowerCase();
    if (this.fgSwatch) this.fgSwatch.style.backgroundColor = displayFg;
    if (this.fgHexLabel) this.fgHexLabel.textContent = displayFg;

    if (this.fontSelect && this.fontSelect.value !== this.state.fontFamily) {
      this.fontSelect.value = this.state.fontFamily;
    }
    if (this.sizeSelect && this.sizeSelect.value !== this.state.fontSize) {
      this.sizeSelect.value = this.state.fontSize;
    }
    if (this.widthSelect && this.widthSelect.value !== this.state.feedWidth) {
      this.widthSelect.value = this.state.feedWidth;
    }
  }
}
