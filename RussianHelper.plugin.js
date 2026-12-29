/**
 * @name RussianHelper
 * @author You
 * @version 1.3.0
 * @source https://github.com/purgesmith50-droid/RussianHelper
 * @updateUrl https://raw.githubusercontent.com/purgesmith50-droid/RussianHelper/main/RussianHelper.plugin.js
 * @description Translates Russian and Polish messages inline, and lets you send messages in Russian or Polish — auto-translated from English, or (for Russian) typed in Latin letters and converted to Cyrillic.
 */

const DEFAULTS = {
  incoming: true,          // show translations under Russian messages
  incomingPolish: true,    // show translations under Polish messages
  incomingTarget: "en",    // language to translate incoming Russian into
  outgoingMode: "off",     // "off" | "translate" | "transliterate" | "polish"
  hotkey: true,            // Alt+R cycles outgoing mode
  autoUpdate: true         // check UPDATE_URL for new versions and install them
};

// Where new versions are published.
const UPDATE_URL = "https://raw.githubusercontent.com/purgesmith50-droid/RussianHelper/main/RussianHelper.plugin.js";
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const PLUGIN_FILE = "RussianHelper.plugin.js";

const MIN_GAP_MS = 350;            // spacing between translation requests
const RETRY_FAILED_AFTER_MS = 2 * 60 * 1000;
const CACHE_LIMIT = 1500;

const MODES = ["off", "translate", "transliterate", "polish"];
const MODE_LABEL = {
  off: "Off (send as typed)",
  translate: "Translate my messages into Russian",
  transliterate: "Latin → Cyrillic (privet → привет)",
  polish: "Translate my messages into Polish"
};
// Target language for each translating mode.
const MODE_TARGET = { translate: "ru", polish: "pl" };

const CYRILLIC = /[\u0400-\u04FF]/;
// Polish is written in Latin letters, so it's spotted by its own letters or by
// common words that aren't also English. Google then confirms the language.
const POLISH_LETTERS = /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/;
const POLISH_WORDS = new Set(("nie jest się że jak czy ale już tylko dla mnie ciebie wiem może bardzo dzięki dziękuję " +
  "cześć jestem jesteś będzie gdzie kiedy dlaczego teraz potem dobrze wszystko coś było był była mam masz " +
  "ty mi mój moja twój tak też jeszcze tutaj tam więc bo żeby kto który która siema spoko dzień dobry dobre dobra wieczór proszę fajnie wiesz").split(" "));
function looksPolish(text) {
  if (CYRILLIC.test(text)) return false;
  if (POLISH_LETTERS.test(text)) return true;
  const words = text.toLowerCase().match(/\p{L}+/gu) || [];
  const hits = new Set(words.filter(w => POLISH_WORDS.has(w)));
  return hits.size >= 2 || (hits.size >= 1 && words.length <= 4);
}
// Things we never translate or transliterate: code, custom emoji, mentions, channels, links, :emoji:
const PROTECT = /(```[\s\S]*?```|`[^`\n]*`|<a?:\w+:\d+>|<[@#][!&]?\d+>|<\/[\w: -]+>|<t:\d+(?::\w)?>|https?:\/\/\S+|:[\w+-]+:)/;

const TRANSLIT_MULTI = [
  ["shch", "щ"], ["sch", "щ"],
  ["yo", "ё"], ["jo", "ё"], ["zh", "ж"], ["kh", "х"], ["ts", "ц"], ["ch", "ч"],
  ["sh", "ш"], ["yu", "ю"], ["ju", "ю"], ["ya", "я"], ["ja", "я"], ["e'", "э"], ["''", "ъ"]
];
const TRANSLIT_SINGLE = {
  a: "а", b: "б", v: "в", w: "в", g: "г", d: "д", e: "е", z: "з", i: "и", j: "й",
  k: "к", q: "к", l: "л", m: "м", n: "н", o: "о", p: "п", r: "р", s: "с", t: "т",
  u: "у", f: "ф", h: "х", x: "х", c: "ц", y: "ы", "'": "ь"
};

module.exports = class RussianHelper {
  constructor(meta) {
    this.meta = meta || { name: "RussianHelper" };
    this.cache = new Map();
    this.inflight = new Map();
    this.scanTimer = null;
    this.queue = Promise.resolve();
    this.lastRequestAt = 0;
    this.blocked = {};           // provider -> { until, backoff }
    this.failedAt = new Map();   // text -> time of last failure
    this.onKey = this.onKey.bind(this);
  }

  /* ---------- lifecycle ---------- */

  start() {
    // Each step is isolated so one breaking after a Discord update can't take the rest down.
    const step = (name, fn) => { try { fn(); } catch (e) { console.error(`[RussianHelper] ${name} failed`, e); } };
    this.settings = Object.assign({}, DEFAULTS);
    step("settings", () => Object.assign(this.settings, BdApi.Data.load(this.meta.name, "settings") || {}));
    step("cache", () => {
      const saved = BdApi.Data.load(this.meta.name, "cache");
      if (saved && typeof saved === "object") Object.entries(saved).forEach(([k, v]) => this.cache.set(k, v));
    });
    step("style", () => BdApi.DOM.addStyle(this.meta.name, `
      .rh-translation {
        margin-top: 2px; padding-left: 8px;
        border-left: 2px solid var(--brand-500, #5865f2);
        color: var(--text-muted, #949ba4);
        font-size: 0.875em; white-space: pre-wrap; user-select: text;
      }
      .rh-translation .rh-label {
        font-size: 0.75em; opacity: 0.7; margin-right: 6px; text-transform: uppercase; font-weight: 600;
      }
      .rh-translation.rh-error { color: var(--text-danger, #f23f43); opacity: 0.8; }
    `));
    step("patchSending", () => this.patchSending());
    step("observer", () => {
      this.observer = new MutationObserver(() => this.scheduleScan());
      this.observer.observe(document.body, { childList: true, subtree: true });
      this.scheduleScan();
    });
    step("hotkey", () => document.addEventListener("keydown", this.onKey, true));
    step("updater", () => {
      this.updateTimer = setInterval(() => this.checkForUpdate(false), UPDATE_EVERY_MS);
      setTimeout(() => this.checkForUpdate(false), 15000);
    });
  }

  stop() {
    this.reenableIfUpdated();
    BdApi.Patcher.unpatchAll(this.meta.name);
    this.observer?.disconnect();
    clearTimeout(this.scanTimer);
    clearTimeout(this.cacheTimer);
    clearInterval(this.updateTimer);
    this.saveCache();
    document.removeEventListener("keydown", this.onKey, true);
    BdApi.DOM.removeStyle(this.meta.name);
    document.querySelectorAll(".rh-translation").forEach(n => n.remove());
  }

  save() {
    BdApi.Data.save(this.meta.name, "settings", this.settings);
  }

  toast(msg, type = "info") {
    BdApi.UI?.showToast ? BdApi.UI.showToast(msg, { type }) : BdApi.showToast(msg, { type });
  }

  /* ---------- translation ---------- */

  /* Translation goes through one queue so we never fire a burst of requests.
     Google is tried first; if it refuses (e.g. 429 "too many requests"), it is
     rested with growing back-off and MyMemory is used meanwhile. */
  async translate(text, target, source = "auto") {
    const key = `${source}|${target}|${text}`;
    if (this.cache.has(key)) return this.cache.get(key);
    if (this.inflight.has(key)) return this.inflight.get(key);

    const job = this.enqueue(async () => {
      if (this.cache.has(key)) return this.cache.get(key);
      const errors = [];
      for (const provider of ["google", "mymemory"]) {
        const b = this.blocked[provider];
        if (b && Date.now() < b.until) { errors.push(`${provider} resting`); continue; }
        try {
          const out = provider === "google"
            ? await this.viaGoogle(text, target, source)
            : await this.viaMyMemory(text, target, source);
          if (!out.text) throw new Error("empty result");
          delete this.blocked[provider];
          this.remember(key, out);
          return out;
        } catch (e) {
          const backoff = Math.min((b?.backoff || 30000) * 2, 30 * 60 * 1000);
          this.blocked[provider] = { until: Date.now() + backoff, backoff };
          errors.push(`${provider}: ${e.message}`);
        }
      }
      throw new Error(errors.join("; "));
    });

    this.inflight.set(key, job);
    try { return await job; } finally { this.inflight.delete(key); }
  }

  enqueue(fn) {
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      try { return await fn(); } finally { this.lastRequestAt = Date.now(); }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async http(url) {
    const doFetch = BdApi.Net?.fetch ? BdApi.Net.fetch.bind(BdApi.Net) : fetch;
    const res = await doFetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  async viaGoogle(text, target, source) {
    const url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t"
      + `&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
    const data = await (await this.http(url)).json();
    return { text: (data[0] || []).map(p => p[0]).filter(Boolean).join(""), lang: data[2] };
  }

  async viaMyMemory(text, target, source) {
    // MyMemory needs an explicit source language and takes up to ~500 characters per request.
    const src = source !== "auto" ? source : (CYRILLIC.test(text) ? "ru" : looksPolish(text) ? "pl" : "en");
    if (src === target) return { text, lang: src };
    const chunks = text.match(/[\s\S]{1,450}(?=\s|$)|[\s\S]{1,450}/g) || [text];
    const parts = [];
    for (const chunk of chunks) {
      const url = `https://api.mymemory.translated.net/get?langpair=${src}|${target}&q=${encodeURIComponent(chunk)}`;
      const data = await (await this.http(url)).json();
      const t = data?.responseData?.translatedText || "";
      if (Number(data?.responseStatus) !== 200 || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(t)) {
        throw new Error(`refused (${data?.responseStatus})`);
      }
      parts.push(this.decodeEntities(t));
    }
    return { text: parts.join(" "), lang: src };
  }

  decodeEntities(s) {
    const ta = document.createElement("textarea");
    ta.innerHTML = s;
    return ta.value;
  }

  remember(key, out) {
    this.cache.delete(key);
    this.cache.set(key, out);
    while (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
    clearTimeout(this.cacheTimer);
    this.cacheTimer = setTimeout(() => this.saveCache(), 5000);
  }

  saveCache() {
    try { BdApi.Data.save(this.meta.name, "cache", Object.fromEntries(this.cache)); } catch (e) { /* ignore */ }
  }

  // Apply fn to the plain-text parts of a message, leaving mentions, emoji, links and code untouched.
  async mapTextParts(content, fn) {
    const parts = content.split(PROTECT); // odd indices are protected tokens
    for (let i = 0; i < parts.length; i += 2) {
      const m = parts[i].match(/^(\s*)([\s\S]*?)(\s*)$/);
      if (m && /\p{L}/u.test(m[2])) parts[i] = m[1] + (await fn(m[2])) + m[3];
    }
    return parts.join("");
  }

  transliterate(text) {
    let out = "";
    let i = 0;
    while (i < text.length) {
      let matched = false;
      for (const [lat, cyr] of TRANSLIT_MULTI) {
        const chunk = text.substr(i, lat.length);
        if (chunk.toLowerCase() === lat) {
          out += chunk[0] !== chunk[0].toLowerCase() ? cyr.toUpperCase() : cyr;
          i += lat.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      const ch = text[i];
      const cyr = TRANSLIT_SINGLE[ch.toLowerCase()];
      out += cyr ? (ch !== ch.toLowerCase() ? cyr.toUpperCase() : cyr) : ch;
      i++;
    }
    return out;
  }

  /* ---------- outgoing ---------- */

  // One-off prefixes override the current mode: ";ru " Russian, ";pl " Polish, ";tl " transliterate, ";en " send as typed.
  parseOutgoing(content) {
    const m = content.match(/^;(ru|pl|tl|en)\s+([\s\S]*)$/i);
    if (m) {
      const mode = { ru: "translate", pl: "polish", tl: "transliterate", en: "off" }[m[1].toLowerCase()];
      return { mode, body: m[2] };
    }
    return { mode: this.settings.outgoingMode, body: content };
  }

  async transformOutgoing(mode, body) {
    if (mode === "transliterate") return this.mapTextParts(body, t => this.transliterate(t));
    const target = MODE_TARGET[mode];
    if (target) return this.mapTextParts(body, async t => (await this.translate(t, target)).text || t);
    return body;
  }

  patchSending() {
    const W = BdApi.Webpack;
    const MessageActions = (W.getByKeys && W.getByKeys("sendMessage", "editMessage"))
      || W.getModule(m => m && typeof m.sendMessage === "function" && typeof m.editMessage === "function");
    if (!MessageActions) {
      this.toast("RussianHelper: couldn't hook message sending — incoming translation still works.", "error");
      return;
    }

    BdApi.Patcher.instead(this.meta.name, MessageActions, "sendMessage", (that, args, original) => {
      const msg = args[1];
      if (!msg || typeof msg.content !== "string" || !msg.content.trim()) return original.apply(that, args);

      const { mode, body } = this.parseOutgoing(msg.content);
      if (mode === "off") {
        msg.content = body;
        return original.apply(that, args);
      }
      return this.transformOutgoing(mode, body)
        .then(out => { msg.content = out; })
        .catch(err => {
          console.error("[RussianHelper]", err);
          msg.content = body;
          this.toast("Translation failed — sent your original text.", "error");
        })
        .then(() => original.apply(that, args));
    });
  }

  onKey(e) {
    if (!this.settings.hotkey) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyR") {
      e.preventDefault();
      e.stopPropagation();
      const next = MODES[(MODES.indexOf(this.settings.outgoingMode) + 1) % MODES.length];
      this.settings.outgoingMode = next;
      this.save();
      this.toast(`Outgoing: ${MODE_LABEL[next]}`, next === "off" ? "info" : "success");
    }
  }

  /* ---------- incoming ---------- */

  scheduleScan() {
    clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => this.scan(), 150);
  }

  scan() {
    if (!this.settings.incoming && !this.settings.incomingPolish) return;
    document.querySelectorAll('[id^="message-content-"]').forEach(el => this.processMessage(el));
  }

  messageText(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[class*="timestamp"], [class*="edited"]').forEach(n => n.remove());
    return (clone.textContent || "").trim();
  }

  async processMessage(el) {
    if (el.closest('[class*="repliedMessage"]')) return;
    const text = this.messageText(el);
    let box = el.nextElementSibling?.classList.contains("rh-translation") ? el.nextElementSibling : null;

    const wanted = text && ((this.settings.incoming && CYRILLIC.test(text)) ||
      (this.settings.incomingPolish && looksPolish(text)));
    if (!wanted) {
      box?.remove();
      return;
    }
    if (box && box.dataset.src === text) return;
    const failed = this.failedAt.get(text);
    if (failed && Date.now() - failed < RETRY_FAILED_AFTER_MS && box) return;

    if (!box) {
      box = document.createElement("div");
      box.className = "rh-translation";
      el.after(box);
    }
    box.dataset.src = text;
    box.classList.remove("rh-error");
    box.textContent = "Translating…";

    try {
      const res = await this.translate(text, this.settings.incomingTarget);
      if (box.dataset.src !== text) return; // message changed meanwhile
      this.failedAt.delete(text);
      if (!res.text || res.lang === this.settings.incomingTarget) { box.remove(); return; }
      // A Latin-script message we guessed was Polish but Google says isn't Russian or Polish: leave it alone.
      if (!CYRILLIC.test(text) && res.lang && !["pl", "ru"].includes(res.lang)) { box.remove(); return; }
      if (res.text.trim().toLowerCase() === text.trim().toLowerCase()) { box.remove(); return; }
      box.textContent = "";
      const label = document.createElement("span");
      label.className = "rh-label";
      label.textContent = `${res.lang || "ru"} → ${this.settings.incomingTarget}`;
      box.append(label, document.createTextNode(res.text));
    } catch (err) {
      console.error("[RussianHelper]", err);
      this.failedAt.set(text, Date.now());
      box.classList.add("rh-error");
      box.textContent = "Translation unavailable right now. Retrying in a couple of minutes.";
      box.dataset.src = "";
      setTimeout(() => this.scheduleScan(), RETRY_FAILED_AFTER_MS + 1000);
    }
  }

  /* ---------- updater ---------- */

  // BetterDiscord switches a plugin off when its file is replaced. If we're being
  // stopped because the file was just rewritten (an update), switch the new version
  // back on. A manual switch-off leaves the file untouched, so it stays off.
  reenableIfUpdated() {
    try {
      const fs = require("fs"), path = require("path");
      const file = path.join(BdApi.Plugins.folder, PLUGIN_FILE);
      if (Date.now() - fs.statSync(file).mtimeMs > 15000) return;
      const name = this.meta.name;
      let tries = 0;
      const attempt = () => {
        tries++;
        try {
          if (BdApi.Plugins.get(name) && !BdApi.Plugins.isEnabled(name)) BdApi.Plugins.enable(name);
          if (BdApi.Plugins.isEnabled(name)) return;
        } catch (e) { /* new version not loaded yet */ }
        if (tries < 10) setTimeout(attempt, 1000);
      };
      setTimeout(attempt, 1500);
    } catch (e) { console.error("[RussianHelper] re-enable after update failed", e); }
  }

  newer(a, b) {
    const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return true;
      if ((pa[i] || 0) < (pb[i] || 0)) return false;
    }
    return false;
  }

  // manual=true when the user pressed "Check now": always report the outcome.
  async checkForUpdate(manual) {
    if (!manual && !this.settings.autoUpdate) return;
    if (!UPDATE_URL) {
      if (manual) this.toast("Auto-update isn't connected to an update source yet.", "warning");
      return;
    }
    try {
      const code = await (await this.http(`${UPDATE_URL}?t=${Date.now()}`)).text();
      const remote = (code.match(/@version\s+([\d.]+)/) || [])[1];
      const current = this.meta.version || "0.0.0";
      if (!remote || !/@name\s+RussianHelper\b/.test(code) || !code.includes("module.exports")) {
        throw new Error("the downloaded file doesn't look like RussianHelper");
      }
      if (!this.newer(remote, current)) {
        if (manual) this.toast(`RussianHelper is up to date (v${current}).`, "success");
        return;
      }
      const fs = require("fs"), path = require("path");
      fs.writeFileSync(path.join(BdApi.Plugins.folder, PLUGIN_FILE), code);
      this.toast(`RussianHelper updated to v${remote}.`, "success");
      // BetterDiscord notices the changed file and reloads the plugin by itself.
    } catch (e) {
      console.error("[RussianHelper] update check failed", e);
      if (manual) this.toast(`Update check failed: ${e.message}`, "error");
    }
  }

  /* ---------- settings ---------- */

  getSettingsPanel() {
    const panel = document.createElement("div");
    panel.style.cssText = "color: var(--text-normal); display: flex; flex-direction: column; gap: 14px; padding: 4px 0;";

    const row = (labelText, control, hint) => {
      const wrap = document.createElement("div");
      const label = document.createElement("label");
      label.style.cssText = "display:flex; justify-content:space-between; align-items:center; gap:12px; font-weight:500;";
      label.append(document.createTextNode(labelText), control);
      wrap.append(label);
      if (hint) {
        const h = document.createElement("div");
        h.style.cssText = "font-size:12px; color: var(--text-muted); margin-top:4px; line-height:1.4;";
        h.innerHTML = hint;
        wrap.append(h);
      }
      return wrap;
    };
    const selectStyle = "background: var(--background-secondary, #2b2d31); color: var(--text-normal); border: 1px solid var(--background-tertiary, #1e1f22); border-radius: 4px; padding: 4px 6px;";

    const incomingPolish = document.createElement("input");
    incomingPolish.type = "checkbox";
    incomingPolish.checked = this.settings.incomingPolish;
    incomingPolish.onchange = () => {
      this.settings.incomingPolish = incomingPolish.checked; this.save();
      document.querySelectorAll(".rh-translation").forEach(n => n.remove());
      this.scan();
    };

    const incoming = document.createElement("input");
    incoming.type = "checkbox";
    incoming.checked = this.settings.incoming;
    incoming.onchange = () => {
      this.settings.incoming = incoming.checked; this.save();
      document.querySelectorAll(".rh-translation").forEach(n => n.remove());
      this.scan();
    };

    const target = document.createElement("select");
    target.style.cssText = selectStyle;
    [["en", "English"], ["uk", "Ukrainian"], ["de", "German"], ["fr", "French"], ["es", "Spanish"], ["pl", "Polish"]]
      .forEach(([v, t]) => target.add(new Option(t, v, false, v === this.settings.incomingTarget)));
    target.onchange = () => {
      this.settings.incomingTarget = target.value; this.save();
      document.querySelectorAll(".rh-translation").forEach(n => n.remove());
      this.scan();
    };

    const mode = document.createElement("select");
    mode.style.cssText = selectStyle;
    MODES.forEach(m => mode.add(new Option(MODE_LABEL[m], m, false, m === this.settings.outgoingMode)));
    mode.onchange = () => { this.settings.outgoingMode = mode.value; this.save(); };

    const hotkey = document.createElement("input");
    hotkey.type = "checkbox";
    hotkey.checked = this.settings.hotkey;
    hotkey.onchange = () => { this.settings.hotkey = hotkey.checked; this.save(); };

    const autoUpdate = document.createElement("input");
    autoUpdate.type = "checkbox";
    autoUpdate.checked = this.settings.autoUpdate;
    autoUpdate.onchange = () => { this.settings.autoUpdate = autoUpdate.checked; this.save(); };

    const checkNow = document.createElement("button");
    checkNow.textContent = "Check now";
    checkNow.style.cssText = "background: var(--brand-500, #5865f2); color: #fff; border: 0; border-radius: 4px; padding: 5px 12px; cursor: pointer;";
    checkNow.onclick = () => this.checkForUpdate(true);

    panel.append(
      row("Translate Russian messages I receive", incoming, "Shows a translation under any message with Cyrillic text."),
      row("Translate Polish messages I receive", incomingPolish, "Shows a translation under messages that are in Polish."),
      row("Translate them into", target),
      row("When I send a message", mode,
        "One-off prefixes work in any mode: <b>;ru</b> translate to Russian, <b>;pl</b> translate to Polish, <b>;tl</b> Latin→Cyrillic, <b>;en</b> send exactly as typed."),
      row("Alt+R cycles the sending mode", hotkey),
      row("Update automatically", autoUpdate,
        UPDATE_URL ? "Checks for a new version every 6 hours and installs it." : "Not connected to an update source yet."),
      row(`Version ${this.meta.version || ""}`, checkNow),
      (() => {
        const d = document.createElement("div");
        d.style.cssText = "font-size:12px; color: var(--text-muted); line-height:1.5;";
        d.innerHTML = "<b>Latin → Cyrillic cheat sheet:</b> zh=ж, kh/h/x=х, ts/c=ц, ch=ч, sh=ш, shch=щ, " +
          "yo=ё, yu=ю, ya=я, y=ы, j=й, e'=э, '=ь, ''=ъ. Example: <i>privet, kak dela?</i> → привет, как дела?";
        return d;
      })()
    );
    return panel;
  }
};
