/**
 * Cluster Initiative — Grouped Settings Panel (`nyahr-hub` integration + standalone fallback).
 *
 * Keeps native Foundry module settings slim (4 `config: true` items + 1 `registerMenu`).
 * Prefers `nyahr-hub.api.openGroupedSettingsPanel(spec, { tab })` when active, and falls
 * back seamlessly to a singleton pure-DOM `ApplicationV2` tabbed panel otherwise.
 */

import { MODULE_ID, SETTING_KEYS } from "./constants.js?v=1.2.3";

const PANEL_ID = `${MODULE_ID}-grouped-settings`;

const FALLBACK_APP_BASE =
  globalThis.foundry?.applications?.api?.ApplicationV2 ??
  class FallbackAppBase {
    constructor(options = {}) {
      this.options = options;
      this.rendered = false;
      this.element = null;
    }
    render() {
      this.rendered = true;
      return this;
    }
    async close() {
      this.rendered = false;
      this.element = null;
      return this;
    }
    bringToFront() {}
  };

let activeFallbackInstance = null;
let cachedFallbackClass = null;

function loc(key, fallback = "") {
  const i18n = globalThis.game?.i18n;
  if (i18n && typeof i18n.localize === "function") {
    const out = i18n.localize(key);
    if (out && out !== key) return out;
  }
  return fallback || key;
}

function getHubApi() {
  const mod = globalThis.game?.modules?.get?.("nyahr-hub");
  if (!mod?.active) return null;
  const api = mod.api ?? globalThis.nyahrHub;
  return api && typeof api.openGroupedSettingsPanel === "function" ? api : null;
}

function resolveRangeSpec(item, cfg) {
  const r = item?.range || cfg?.range;
  if (!r || typeof r !== "object") return null;
  return {
    min: typeof r.min === "number" && Number.isFinite(r.min) ? r.min : undefined,
    max: typeof r.max === "number" && Number.isFinite(r.max) ? r.max : undefined,
    step: typeof r.step === "number" && Number.isFinite(r.step) && r.step > 0 ? r.step : undefined
  };
}

function stepPrecision(step) {
  const s = String(step);
  const dot = s.indexOf(".");
  return dot >= 0 ? s.length - dot - 1 : 0;
}

function normalizeNumericInput(rawVal, range, fallbackVal) {
  const rawStr = typeof rawVal === "string" ? rawVal.trim() : rawVal;
  const parsed = rawStr === "" || rawStr === null || rawStr === undefined ? Number.NaN : Number(rawStr);
  let num = Number.isFinite(parsed)
    ? parsed
    : (Number.isFinite(Number(fallbackVal)) ? Number(fallbackVal) : (range?.min ?? 0));
  if (range?.min !== undefined && num < range.min) num = range.min;
  if (range?.max !== undefined && num > range.max) num = range.max;
  if (range?.step !== undefined) {
    const origin = range.min !== undefined ? range.min : 0;
    const steps = Math.round((num - origin) / range.step);
    const precision = stepPrecision(range.step);
    num = Number((origin + steps * range.step).toFixed(precision));
    if (range.min !== undefined && num < range.min) num = range.min;
    if (range.max !== undefined && num > range.max) num = range.max;
  }
  return num;
}

function getRegisteredConfig(key) {
  const map = globalThis.game?.settings?.settings;
  if (!map) return null;
  const full = `${MODULE_ID}.${key}`;
  return typeof map.get === "function" ? map.get(full) || null : map[full] || null;
}

function resolveScope(item, cfg) {
  if (cfg?.scope === "world" || item?.scope === "world") return "world";
  if (!cfg?.scope) return "world";
  return cfg.scope;
}

export function buildClusterSettingsPanelSpec() {
  return {
    id: PANEL_ID,
    moduleId: MODULE_ID,
    title: "CI.SettingsMenu.Name",
    subtitle: "CI.SettingsMenu.Hint",
    icon: "fa-solid fa-people-group",
    width: 780,
    height: 540,
    tabs: [
      {
        id: "canvas",
        label: "CI.SettingsTabs.Canvas",
        icon: "fa-solid fa-display",
        sections: [
          {
            id: "canvas-display",
            title: "CI.SettingsTabs.Canvas",
            items: [
              {
                key: SETTING_KEYS.SHOW_CONTROL_BUTTON,
                type: "boolean",
                scope: "client",
                default: true,
                label: "CI.Settings.ShowControlButton.Name",
                hint: "CI.Settings.ShowControlButton.Hint"
              },
              {
                key: SETTING_KEYS.SHOW_CANVAS_MARKERS,
                type: "boolean",
                scope: "client",
                default: true,
                label: "CI.Settings.ShowCanvasMarkers.Name",
                hint: "CI.Settings.ShowCanvasMarkers.Hint"
              },
              {
                key: SETTING_KEYS.BADGE_SCALE,
                type: "range",
                scope: "client",
                default: 1.0,
                range: { min: 0.6, max: 2.0, step: 0.1 },
                label: "CI.Settings.BadgeScale.Name",
                hint: "CI.Settings.BadgeScale.Hint"
              },
              {
                key: SETTING_KEYS.SHOW_CANVAS_LINKS,
                type: "boolean",
                scope: "client",
                default: true,
                label: "CI.Settings.ShowCanvasLinks.Name",
                hint: "CI.Settings.ShowCanvasLinks.Hint"
              },
              {
                key: SETTING_KEYS.LINK_TRIGGER_ON_HOVER,
                type: "boolean",
                scope: "client",
                default: true,
                label: "CI.Settings.LinkTriggerOnHover.Name",
                hint: "CI.Settings.LinkTriggerOnHover.Hint"
              }
            ]
          }
        ]
      },
      {
        id: "combat",
        label: "CI.SettingsTabs.Combat",
        icon: "fa-solid fa-shield-halved",
        sections: [
          {
            id: "combat-sync",
            title: "CI.SettingsTabs.Combat",
            items: [
              {
                key: SETTING_KEYS.ENLIST_LEADER_ON_SUB_COMBAT,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.EnlistLeaderOnSubordinateCombat.Name",
                hint: "CI.Settings.EnlistLeaderOnSubordinateCombat.Hint"
              },
              {
                key: SETTING_KEYS.OVERFLOW_DAMAGE,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.OverflowDamage.Name",
                hint: "CI.Settings.OverflowDamage.Hint"
              },
              {
                key: SETTING_KEYS.SYNC_START_TURN,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.SyncStartTurn.Name",
                hint: "CI.Settings.SyncStartTurn.Hint"
              },
              {
                key: SETTING_KEYS.SYNC_FRIGHTENED,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.SyncFrightened.Name",
                hint: "CI.Settings.SyncFrightened.Hint"
              },
              {
                key: SETTING_KEYS.SYNC_STUNNED,
                type: "boolean",
                scope: "world",
                default: false,
                label: "CI.Settings.SyncStunned.Name",
                hint: "CI.Settings.SyncStunned.Hint"
              }
            ]
          }
        ]
      },
      {
        id: "chat",
        label: "CI.SettingsTabs.Chat",
        icon: "fa-solid fa-comments",
        sections: [
          {
            id: "chat-digests",
            title: "CI.SettingsTabs.Chat",
            items: [
              {
                key: SETTING_KEYS.POST_SUCCESSION_CHAT,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.PostSuccessionChat.Name",
                hint: "CI.Settings.PostSuccessionChat.Hint"
              },
              {
                key: SETTING_KEYS.POST_END_TURN_DIGEST,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.PostEndTurnDigest.Name",
                hint: "CI.Settings.PostEndTurnDigest.Hint"
              },
              {
                key: SETTING_KEYS.POST_OVERFLOW_CHAT,
                type: "boolean",
                scope: "world",
                default: true,
                label: "CI.Settings.PostOverflowChat.Name",
                hint: "CI.Settings.PostOverflowChat.Hint"
              }
            ]
          }
        ]
      }
    ]
  };
}

function getTabItems(tab) {
  const out = [];
  for (const sec of tab?.sections || []) {
    for (const item of sec.items || []) {
      if (item?.key) out.push(item);
    }
  }
  return out;
}

async function resetItemsToDefaults(items) {
  const isGm = Boolean(globalThis.game?.user?.isGM);
  const settings = globalThis.game?.settings;
  if (!settings?.set) return { resetCount: 0, skippedCount: items.length };
  let resetCount = 0;
  let skippedCount = 0;
  for (const item of items) {
    const cfg = getRegisteredConfig(item.key);
    const scope = resolveScope(item, cfg);
    if (scope === "world" && !isGm) {
      skippedCount += 1;
      continue;
    }
    const def = item.default !== undefined ? item.default : cfg?.default;
    if (def === undefined) {
      skippedCount += 1;
      continue;
    }
    try {
      await settings.set(MODULE_ID, item.key, def);
      resetCount += 1;
    } catch {
      skippedCount += 1;
    }
  }
  return { resetCount, skippedCount };
}

function createFallbackPanelClass() {
  const Base = globalThis.foundry?.applications?.api?.ApplicationV2 ?? FALLBACK_APP_BASE;
  if (cachedFallbackClass && Object.getPrototypeOf(cachedFallbackClass) === Base) {
    return cachedFallbackClass;
  }

  cachedFallbackClass = class ClusterFallbackSettingsPanel extends Base {
    static DEFAULT_OPTIONS = {
      id: PANEL_ID,
      classes: ["cluster-initiative-window", "ci-settings-fallback"],
      tag: "div",
      position: { width: 720, height: 520 },
      window: {
        resizable: true,
        minimizable: true,
        icon: "fa-solid fa-people-group",
        title: "CI.SettingsMenu.Name"
      }
    };

    constructor(options = {}) {
      super(options);
      if (activeFallbackInstance && activeFallbackInstance !== this && activeFallbackInstance.rendered && !activeFallbackInstance._closed) {
        if (options.tab) activeFallbackInstance.setTab(options.tab);
        return activeFallbackInstance;
      }
      this.spec = buildClusterSettingsPanelSpec();
      const firstTab = this.spec.tabs[0]?.id || "canvas";
      this.activeTab = this.spec.tabs.some((t) => t.id === options.tab) ? options.tab : firstTab;
      this._isResetting = false;
      this._closed = false;
      this._pendingFocusTab = null;
      this._tabBtns = [];
      this._resetBtns = [];
      activeFallbackInstance = this;
    }

    get title() {
      return loc(this.spec.title, "Cluster Initiative Settings");
    }

    setTab(tabId) {
      if (tabId && this.spec.tabs.some((t) => t.id === tabId)) this.activeTab = tabId;
    }

    _syncResetButtons() {
      const busy = Boolean(this._isResetting);
      for (const b of this._resetBtns || []) {
        if (!b) continue;
        b.disabled = busy;
        if (busy) {
          b.setAttribute("aria-busy", "true");
        } else if (typeof b.removeAttribute === "function") {
          b.removeAttribute("aria-busy");
        } else {
          b.setAttribute("aria-busy", "false");
        }
      }
    }

    async _renderHTML() {
      const doc = this.element?.ownerDocument || globalThis.document;
      const shell = doc.createElement("div");
      shell.className = "ci-gsp-shell";

      const nav = doc.createElement("div");
      nav.className = "ci-gsp-tabs";
      nav.setAttribute("role", "tablist");
      const tabBtns = [];
      const activateTab = (targetTabId, { focusTab = false } = {}) => {
        if (!targetTabId || !this.spec.tabs.some((t) => t.id === targetTabId)) return;
        if (this.activeTab === targetTabId) {
          if (focusTab) tabBtns.find((b) => b.dataset.tab === targetTabId)?.focus?.();
          return;
        }
        this.activeTab = targetTabId;
        this._pendingFocusTab = focusTab ? targetTabId : null;
        for (const b of tabBtns) {
          const isAct = b.dataset.tab === targetTabId;
          b.classList?.toggle?.("is-active", isAct);
          b.setAttribute("aria-selected", String(isAct));
          b.tabIndex = isAct ? 0 : -1;
          b.setAttribute("tabindex", isAct ? "0" : "-1");
        }
        const renderRes = this.render({ force: true });
        const focusTarget = () => {
          if (!focusTab || this._closed) return;
          const nextBtn = this._tabBtns?.find?.((b) => b.dataset.tab === targetTabId)
            ?? this.element?.querySelector?.(`[role="tab"][data-tab="${targetTabId}"]`);
          nextBtn?.focus?.();
          if (this._pendingFocusTab === targetTabId) this._pendingFocusTab = null;
        };
        if (renderRes && typeof renderRes.then === "function") {
          renderRes.then(focusTarget).catch(() => {});
        } else {
          focusTarget();
        }
      };

      for (const tab of this.spec.tabs) {
        const isActive = tab.id === this.activeTab;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.id = `${PANEL_ID}-tab-${tab.id}`;
        btn.className = isActive ? "ci-gsp-tab is-active" : "ci-gsp-tab";
        btn.dataset.tab = tab.id;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", String(isActive));
        btn.setAttribute("aria-controls", `${PANEL_ID}-tabpanel-${tab.id}`);
        btn.tabIndex = isActive ? 0 : -1;
        btn.setAttribute("tabindex", isActive ? "0" : "-1");
        btn.textContent = loc(tab.label, tab.id);
        btn.addEventListener("click", () => activateTab(tab.id, { focusTab: false }));
        btn.addEventListener("keydown", (ev) => {
          const key = ev?.key;
          const idx = this.spec.tabs.findIndex((t) => t.id === tab.id);
          if (idx < 0 || this.spec.tabs.length === 0) return;
          let nextIdx = -1;
          if (key === "ArrowRight") nextIdx = (idx + 1) % this.spec.tabs.length;
          else if (key === "ArrowLeft") nextIdx = (idx - 1 + this.spec.tabs.length) % this.spec.tabs.length;
          else if (key === "Home") nextIdx = 0;
          else if (key === "End") nextIdx = this.spec.tabs.length - 1;
          else return;
          ev.preventDefault?.();
          const nextTab = this.spec.tabs[nextIdx];
          if (nextTab) activateTab(nextTab.id, { focusTab: true });
        });
        tabBtns.push(btn);
        nav.appendChild(btn);
      }
      this._tabBtns = tabBtns;
      shell.appendChild(nav);

      const body = doc.createElement("div");
      body.className = "ci-gsp-body";
      body.setAttribute("role", "tabpanel");
      const currentTab = this.spec.tabs.find((t) => t.id === this.activeTab) || this.spec.tabs[0];
      if (currentTab) {
        body.id = `${PANEL_ID}-tabpanel-${currentTab.id}`;
        body.setAttribute("aria-labelledby", `${PANEL_ID}-tab-${currentTab.id}`);
      }
      const isGm = Boolean(globalThis.game?.user?.isGM);

      for (const sec of currentTab?.sections || []) {
        const secEl = doc.createElement("section");
        secEl.className = "ci-gsp-section";
        for (const item of sec.items || []) {
          const cfg = getRegisteredConfig(item.key);
          const scope = resolveScope(item, cfg);
          const locked = scope === "world" && !isGm;
          const rangeSpec = resolveRangeSpec(item, cfg);
          const defaultVal = item.default !== undefined ? item.default : cfg?.default;
          let curVal = defaultVal;
          try {
            const read = globalThis.game?.settings?.get?.(MODULE_ID, item.key);
            if (read !== undefined) curVal = read;
          } catch {
            // fallback to default
          }

          const row = doc.createElement("div");
          row.className = locked ? "ci-gsp-row is-locked" : "ci-gsp-row";
          const meta = doc.createElement("div");
          meta.className = "ci-gsp-row-meta";
          const inputId = `${PANEL_ID}-setting-${String(item.key).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
          const lbl = doc.createElement("label");
          lbl.htmlFor = inputId;
          lbl.setAttribute("for", inputId);
          lbl.textContent = loc(item.label || cfg?.name || item.key, item.key);
          const hint = doc.createElement("p");
          hint.className = "ci-gsp-hint";
          hint.textContent = loc(item.hint || cfg?.hint || "", "");
          meta.appendChild(lbl);
          if (hint.textContent) meta.appendChild(hint);

          const ctrlWrap = doc.createElement("div");
          ctrlWrap.className = "ci-gsp-row-ctrl";
          let input;
          if (item.type === "boolean" || cfg?.type === Boolean) {
            input = doc.createElement("input");
            input.type = "checkbox";
            input.checked = Boolean(curVal);
          } else if (item.type === "range" || item.type === "number" || cfg?.type === Number) {
            input = doc.createElement("input");
            input.type = item.type === "range" ? "range" : "number";
            if (rangeSpec?.min !== undefined) input.min = String(rangeSpec.min);
            if (rangeSpec?.max !== undefined) input.max = String(rangeSpec.max);
            if (rangeSpec?.step !== undefined) input.step = String(rangeSpec.step);
            input.value = String(curVal ?? rangeSpec?.min ?? 0);
          } else {
            input = doc.createElement("input");
            input.type = "text";
            input.value = String(curVal ?? "");
          }
          input.id = inputId;
          input.disabled = locked;
          input.dataset.settingKey = item.key;

          let readout = null;
          if (input.type === "range") {
            readout = doc.createElement("span");
            readout.className = "ci-gsp-readout";
            readout.textContent = input.value;
            input.addEventListener("input", () => {
              readout.textContent = input.value;
            });
          }

          let prevVal = curVal;
          input.addEventListener("change", async () => {
            if (locked) return;
            let next;
            if (input.type === "checkbox") {
              next = Boolean(input.checked);
            } else if (input.type === "range" || input.type === "number") {
              const fallback = Number.isFinite(Number(prevVal))
                ? Number(prevVal)
                : (Number.isFinite(Number(defaultVal)) ? Number(defaultVal) : (rangeSpec?.min ?? 0));
              next = normalizeNumericInput(input.value, rangeSpec, fallback);
              input.value = String(next);
              if (readout) readout.textContent = input.value;
            } else {
              next = input.value;
            }
            try {
              await globalThis.game?.settings?.set?.(MODULE_ID, item.key, next);
              prevVal = next;
            } catch {
              if (input.type === "checkbox") input.checked = Boolean(prevVal);
              else {
                input.value = String(prevVal ?? "");
                if (readout) readout.textContent = input.value;
              }
            }
          });

          ctrlWrap.appendChild(input);
          if (readout) ctrlWrap.appendChild(readout);
          row.appendChild(meta);
          row.appendChild(ctrlWrap);
          secEl.appendChild(row);
        }
        body.appendChild(secEl);
      }
      shell.appendChild(body);

      const footer = doc.createElement("footer");
      footer.className = "ci-gsp-footer";
      const runReset = async (items) => {
        if (this._isResetting || this._closed) return;
        this._isResetting = true;
        this._syncResetButtons();
        try {
          const { resetCount } = await resetItemsToDefaults(items);
          if (!this._closed && this.rendered && resetCount > 0) {
            await Promise.resolve(this.render({ force: true }));
          }
        } finally {
          this._isResetting = false;
          if (!this._closed) this._syncResetButtons();
        }
      };

      const resetTabBtn = doc.createElement("button");
      resetTabBtn.type = "button";
      resetTabBtn.className = "ci-gsp-btn";
      resetTabBtn.dataset.action = "reset-group";
      resetTabBtn.textContent = loc("CI.SettingsMenu.ResetTab", "Reset Tab");
      resetTabBtn.addEventListener("click", () => runReset(getTabItems(currentTab)));

      const resetAllBtn = doc.createElement("button");
      resetAllBtn.type = "button";
      resetAllBtn.className = "ci-gsp-btn";
      resetAllBtn.dataset.action = "reset-all";
      resetAllBtn.textContent = loc("CI.SettingsMenu.ResetAll", "Reset All");
      resetAllBtn.addEventListener("click", () =>
        runReset(this.spec.tabs.flatMap((t) => getTabItems(t)))
      );

      const doneBtn = doc.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "ci-gsp-btn ci-gsp-btn--primary";
      doneBtn.dataset.action = "done";
      doneBtn.textContent = loc("CI.SettingsMenu.Done", "Done");
      doneBtn.addEventListener("click", () => this.close());

      this._resetBtns = [resetTabBtn, resetAllBtn];
      this._syncResetButtons();
      footer.appendChild(resetTabBtn);
      footer.appendChild(resetAllBtn);
      footer.appendChild(doneBtn);
      shell.appendChild(footer);
      return shell;
    }

    _replaceHTML(result, content) {
      content.replaceChildren(result);
      if (this._pendingFocusTab && !this._closed) {
        const target = this._pendingFocusTab;
        this._pendingFocusTab = null;
        const nextBtn = this._tabBtns?.find?.((b) => b.dataset.tab === target)
          ?? content.querySelector?.(`[role="tab"][data-tab="${target}"]`);
        nextBtn?.focus?.();
      }
    }

    async close(options) {
      this._closed = true;
      this._resetBtns = [];
      this._tabBtns = [];
      this._pendingFocusTab = null;
      if (activeFallbackInstance === this) activeFallbackInstance = null;
      return super.close(options);
    }
  };

  return cachedFallbackClass;
}

export function openClusterSettingsPanel(options = {}) {
  const spec = buildClusterSettingsPanelSpec();
  const hubApi = getHubApi();
  if (hubApi) {
    return hubApi.openGroupedSettingsPanel(spec, { tab: options.tab });
  }
  const Cls = createFallbackPanelClass();
  let app = activeFallbackInstance;
  if (app && !app._closed) {
    app.spec = spec;
    if (options.tab) app.setTab(options.tab);
  } else {
    app = new Cls({ tab: options.tab });
  }
  let renderResult = null;
  if (typeof app.render === "function") {
    try {
      renderResult = app.render({ force: true });
    } catch {
      renderResult = app.render(true);
    }
  }
  if (renderResult && typeof renderResult.then === "function") {
    renderResult.then(() => {
      if (!app._closed && app.rendered && typeof app.bringToFront === "function") {
        app.bringToFront();
      }
    }).catch(() => {});
  } else if (!app._closed && app.rendered && typeof app.bringToFront === "function") {
    app.bringToFront();
  }
  return app;
}

export function createClusterSettingsMenuClass() {
  const Base = globalThis.foundry?.applications?.api?.ApplicationV2 ?? FALLBACK_APP_BASE;
  return class ClusterSettingsMenuLauncher extends Base {
    static DEFAULT_OPTIONS = {
      id: `${PANEL_ID}-launcher`,
      classes: ["cluster-initiative-window", "ci-settings-fallback"],
      window: {
        title: "CI.SettingsMenu.Name",
        icon: "fa-solid fa-people-group"
      }
    };

    render() {
      openClusterSettingsPanel(this.options);
      return this;
    }

    async close(options) {
      await activeFallbackInstance?.close?.();
      return typeof super.close === "function" ? super.close(options) : this;
    }
  };
}
