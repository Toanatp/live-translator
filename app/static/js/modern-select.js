/**
 * ModernSelect: Progressive-enhancement ChatGPT-style popover dropdown for any
 * native <select> element.
 *
 * - Keeps the native <select> in the DOM (preserving IDs, .value, disabled,
 *   form behavior, and Playwright selectOption() compatibility).
 * - Renders a floating portal popover on document.body so it is never clipped
 *   by modal overflow containers, auto-flips up/down to stay inside viewport.
 * - Automatically shows an inline search input when a dropdown has >= 8 items.
 * - Splits labels containing " — " or " · " into clean primary + muted subtitle.
 * - Supports full keyboard navigation (ArrowUp/Down, Enter, Escape, Tab).
 */

const CHEVRON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
const CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
const SEARCH_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';
const PLAY_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l11.02-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z"/></svg>';
const PAUSE_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>';
const SPINNER_SVG =
  '<svg class="ms-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.22-8.56"/></svg>';

const SEARCH_THRESHOLD = 8;
const enhancedMap = new WeakMap();
let activeInstance = null;

function normalizeSearch(str) {
  return (str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function splitLabel(text) {
  const raw = (text || "").trim();
  const emIdx = raw.indexOf(" — ");
  if (emIdx > 0) {
    return { primary: raw.slice(0, emIdx), secondary: raw.slice(emIdx + 3) };
  }
  const dotIdx = raw.indexOf(" · ");
  if (dotIdx > 0) {
    return { primary: raw.slice(0, dotIdx), secondary: raw.slice(dotIdx + 3) };
  }
  return { primary: raw, secondary: "" };
}

class ModernSelect {
  constructor(selectEl, options = {}) {
    this.select = selectEl;
    this.searchPlaceholder = options.searchPlaceholder || "Tìm kiếm…";
    this.isOpen = false;
    this.focusedIndex = -1;
    this.visibleOptions = [];
    this.previewController = options.previewController || null;

    this._buildDom();
    this._bindEvents();
    this.sync();
  }

  _buildDom() {
    const wrapper = document.createElement("div");
    wrapper.className = "ms-wrapper";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "ms-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="ms-trigger-text"></span><span class="ms-trigger-chevron" aria-hidden="true">${CHEVRON_SVG}</span>`;

    this.select.parentNode.insertBefore(wrapper, this.select);
    wrapper.appendChild(this.select);
    wrapper.appendChild(trigger);

    this.select.classList.add("ms-native-hidden");
    this.select.tabIndex = -1;

    // Link <label for="..."> clicks to the custom trigger button.
    if (this.select.id) {
      const label = document.querySelector(`label[for="${CSS.escape(this.select.id)}"]`);
      if (label) {
        label.addEventListener("click", (e) => {
          e.preventDefault();
          if (!this.select.disabled) this.toggle();
        });
      }
      // Handle nested <label>...<select>...</label> (as in Dual Device)
      const parentLabel = this.select.closest("label");
      if (parentLabel) {
        parentLabel.addEventListener("click", (e) => {
          if (e.target === trigger || trigger.contains(e.target)) return;
          if (e.target === this.select) return;
          e.preventDefault();
          if (!this.select.disabled) this.toggle();
        });
      }
    }

    this.wrapper = wrapper;
    this.trigger = trigger;
    this.triggerText = trigger.querySelector(".ms-trigger-text");

    // Portal popover appended to body when open.
    const popover = document.createElement("div");
    popover.className = "ms-popover";
    popover.setAttribute("role", "dialog");
    popover.innerHTML = `
      <div class="ms-search-wrap" hidden>
        <span class="ms-search-icon" aria-hidden="true">${SEARCH_SVG}</span>
        <input type="text" class="ms-search-input" autocomplete="off" spellcheck="false" placeholder="${this.searchPlaceholder}" />
      </div>
      <div class="ms-list" role="listbox"></div>
      <div class="ms-empty" hidden>Không tìm thấy kết quả</div>
    `;
    this.popover = popover;
    this.searchWrap = popover.querySelector(".ms-search-wrap");
    this.searchInput = popover.querySelector(".ms-search-input");
    this.listEl = popover.querySelector(".ms-list");
    this.emptyEl = popover.querySelector(".ms-empty");
  }

  _bindEvents() {
    this.trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.select.disabled) return;
      this.toggle();
    });

    this.trigger.addEventListener("keydown", (e) => {
      if (this.select.disabled) return;
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        if (!this.isOpen) this.open();
      }
    });

    this.searchInput.addEventListener("input", () => {
      this._renderOptions(this.searchInput.value);
    });

    this.searchInput.addEventListener("keydown", (e) => {
      this._handleMenuKeydown(e);
    });

    this.popover.addEventListener("keydown", (e) => {
      if (e.target === this.searchInput) return;
      this._handleMenuKeydown(e);
    });

    this.popover.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });

    this.popover.addEventListener("click", (e) => {
      e.stopPropagation();
    });

    // Keep custom button synced whenever app JS updates native <select>
    this.select.addEventListener("change", () => this.sync());

    const protoValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    if (protoValueDesc && protoValueDesc.get && protoValueDesc.set) {
      Object.defineProperty(this.select, "value", {
        configurable: true,
        get: () => protoValueDesc.get.call(this.select),
        set: (v) => {
          protoValueDesc.set.call(this.select, v);
          this.sync();
        },
      });
    }

    const observer = new MutationObserver(() => this.sync());
    observer.observe(this.select, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    this._observer = observer;
  }

  _handleMenuKeydown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      this.close();
      this.trigger.focus();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      this._moveFocus(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this._moveFocus(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (this.focusedIndex >= 0 && this.visibleOptions[this.focusedIndex]) {
        this._choose(this.visibleOptions[this.focusedIndex].value);
      }
    } else if (e.key === "Tab") {
      this.close();
    }
  }

  _moveFocus(delta) {
    const count = this.visibleOptions.length;
    if (!count) return;
    this.focusedIndex = (this.focusedIndex + delta + count) % count;
    const buttons = this.listEl.querySelectorAll(".ms-option");
    buttons.forEach((btn, i) => btn.classList.toggle("is-focused", i === this.focusedIndex));
    if (buttons[this.focusedIndex]) {
      buttons[this.focusedIndex].scrollIntoView({ block: "nearest" });
    }
  }

  sync() {
    const selectedOpt = this.select.options[this.select.selectedIndex];
    const label = selectedOpt ? selectedOpt.textContent.trim() : "";
    this.triggerText.textContent = label || "—";
    this.trigger.disabled = Boolean(this.select.disabled);
    this.wrapper.classList.toggle("is-disabled", Boolean(this.select.disabled));
    if (this.isOpen) {
      this._renderOptions(this.searchInput.value);
      this._position();
    }
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  open() {
    if (this.isOpen || this.select.disabled) return;
    if (activeInstance && activeInstance !== this) {
      activeInstance.close();
    }
    activeInstance = this;
    this.isOpen = true;
    this.wrapper.classList.add("is-open");
    this.trigger.setAttribute("aria-expanded", "true");

    const showSearch = this.select.options.length >= SEARCH_THRESHOLD;
    this.searchWrap.hidden = !showSearch;
    this.searchInput.value = "";

    this._renderOptions("");
    document.body.appendChild(this.popover);
    this._position();
    requestAnimationFrame(() => {
      this.popover.classList.add("is-visible");
      const activeBtn = this.listEl.querySelector(".ms-option.is-selected");
      if (activeBtn) activeBtn.scrollIntoView({ block: "center" });
      if (showSearch) {
        this.searchInput.focus({ preventScroll: true });
      } else {
        this.popover.tabIndex = -1;
        this.popover.focus({ preventScroll: true });
      }
    });

    this._onOutside = (e) => {
      if (!this.popover.contains(e.target) && !this.wrapper.contains(e.target)) {
        this.close();
      }
    };
    this._onReposition = () => {
      if (this.isOpen) this._position();
    };
    document.addEventListener("mousedown", this._onOutside, true);
    window.addEventListener("resize", this._onReposition, { passive: true });
    window.addEventListener("scroll", this._onReposition, true);
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    if (activeInstance === this) activeInstance = null;
    this.wrapper.classList.remove("is-open");
    this.trigger.setAttribute("aria-expanded", "false");
    this.popover.classList.remove("is-visible");
    if (this.popover.parentNode) this.popover.parentNode.removeChild(this.popover);
    if (this.previewController && typeof this.previewController.onClose === "function") {
      this.previewController.onClose();
    }
    if (this._onOutside) document.removeEventListener("mousedown", this._onOutside, true);
    if (this._onReposition) {
      window.removeEventListener("resize", this._onReposition);
      window.removeEventListener("scroll", this._onReposition, true);
    }
  }

  _position() {
    const rect = this.trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const gap = 6;
    const maxLabelLen = Array.from(this.select.options).reduce(
      (max, opt) => Math.max(max, (opt.textContent || "").trim().length),
      0
    );
    const minNeededWidth = maxLabelLen > 28 ? Math.min(400, maxLabelLen * 8 + 48) : 220;
    const desiredWidth = Math.min(Math.max(rect.width, minNeededWidth), vw - margin * 2);

    let left = rect.left;
    if (left + desiredWidth > vw - margin) {
      left = Math.max(margin, vw - margin - desiredWidth);
    }

    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.min(340, Math.max(140, openUp ? spaceAbove : spaceBelow));

    this.popover.style.width = `${desiredWidth}px`;
    this.popover.style.left = `${left}px`;
    this.listEl.style.maxHeight = `${Math.max(100, maxHeight - (this.searchWrap.hidden ? 16 : 62))}px`;

    if (openUp) {
      this.popover.classList.add("opens-up");
      this.popover.style.top = "auto";
      this.popover.style.bottom = `${vh - rect.top + gap}px`;
    } else {
      this.popover.classList.remove("opens-up");
      this.popover.style.bottom = "auto";
      this.popover.style.top = `${rect.bottom + gap}px`;
    }
  }

  _renderOptions(query) {
    const q = normalizeSearch(query);
    const currentValue = this.select.value;
    this.listEl.innerHTML = "";
    this.visibleOptions = [];
    this.focusedIndex = -1;

    Array.from(this.select.options).forEach((opt) => {
      if (opt.hidden) return;
      const text = opt.textContent.trim();
      if (q && !normalizeSearch(text).includes(q)) return;

      const idx = this.visibleOptions.length;
      this.visibleOptions.push(opt);

      const isSelected = opt.value === currentValue;
      if (isSelected) this.focusedIndex = idx;

      const btn = document.createElement("div");
      btn.className = "ms-option" + (isSelected ? " is-selected" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(isSelected));
      btn.tabIndex = opt.disabled ? -1 : 0;
      if (opt.disabled) btn.setAttribute("aria-disabled", "true");

      const { primary, secondary } = splitLabel(text);
      const textWrap = document.createElement("span");
      textWrap.className = "ms-option-label";
      const mainSpan = document.createElement("span");
      mainSpan.className = "ms-option-primary";
      mainSpan.textContent = primary;
      textWrap.appendChild(mainSpan);
      if (secondary) {
        const subSpan = document.createElement("span");
        subSpan.className = "ms-option-secondary";
        subSpan.textContent = secondary;
        textWrap.appendChild(subSpan);
      }

      const actionsWrap = document.createElement("span");
      actionsWrap.className = "ms-option-actions";

      if (this.previewController) {
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "ms-preview-btn";
        previewBtn.dataset.previewValue = opt.value;
        this._paintPreviewBtn(previewBtn, opt.value);
        previewBtn.addEventListener("mousedown", (e) => {
          e.stopPropagation();
        });
        previewBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.previewController.onToggle(opt.value);
        });
        actionsWrap.appendChild(previewBtn);
      }

      const check = document.createElement("span");
      check.className = "ms-option-check";
      check.setAttribute("aria-hidden", "true");
      if (isSelected) check.innerHTML = CHECK_SVG;
      actionsWrap.appendChild(check);

      btn.appendChild(textWrap);
      btn.appendChild(actionsWrap);

      btn.addEventListener("click", () => {
        if (!opt.disabled) this._choose(opt.value);
      });

      this.listEl.appendChild(btn);
    });

    this.emptyEl.hidden = this.visibleOptions.length > 0;
  }

  _paintPreviewBtn(previewBtn, value) {
    const state = this.previewController ? this.previewController.getState(value) : "idle";
    previewBtn.classList.toggle("is-playing", state === "playing");
    previewBtn.classList.toggle("is-loading", state === "loading");
    if (state === "playing") {
      previewBtn.innerHTML = PAUSE_SVG;
      previewBtn.title = "Tạm dừng nghe thử";
      previewBtn.setAttribute("aria-label", `Tạm dừng giọng ${value}`);
    } else if (state === "loading") {
      previewBtn.innerHTML = SPINNER_SVG;
      previewBtn.title = "Đang tải giọng mẫu…";
      previewBtn.setAttribute("aria-label", `Đang tải giọng ${value}`);
    } else {
      previewBtn.innerHTML = PLAY_SVG;
      previewBtn.title = "Nghe thử giọng mẫu tiếng Việt";
      previewBtn.setAttribute("aria-label", `Nghe thử giọng ${value}`);
    }
  }

  setPreviewController(controller) {
    this.previewController = controller;
    if (this.isOpen) {
      this._renderOptions(this.searchInput.value);
    }
  }

  refreshPreviewStates() {
    if (!this.isOpen || !this.previewController) return;
    for (const btn of this.listEl.querySelectorAll(".ms-preview-btn")) {
      this._paintPreviewBtn(btn, btn.dataset.previewValue || "");
    }
  }

  _choose(value) {
    const changed = this.select.value !== value;
    this.select.value = value;
    this.sync();
    this.close();
    this.trigger.focus();
    if (changed) {
      this.select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
}

export function enhanceSelect(selectEl, options = {}) {
  if (!selectEl || selectEl.tagName !== "SELECT") return null;
  if (enhancedMap.has(selectEl)) {
    const inst = enhancedMap.get(selectEl);
    inst.sync();
    return inst;
  }
  const inst = new ModernSelect(selectEl, options);
  enhancedMap.set(selectEl, inst);
  return inst;
}

export function enhanceAllSelects(root = document, options = {}) {
  const selects = root.querySelectorAll("select");
  const instances = [];
  for (const el of selects) {
    instances.push(enhanceSelect(el, options));
  }
  return instances;
}

export function syncAllSelects(root = document) {
  for (const el of root.querySelectorAll("select")) {
    const inst = enhancedMap.get(el);
    if (inst) inst.sync();
  }
}
