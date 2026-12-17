import { testApiConnection } from "./agent.js";
import {
  anthropicEndpoint,
  chatEndpoint,
  DEFAULT_SETTINGS,
  normalizeSettings,
  PROVIDER_DEFAULTS,
} from "./api.js";
import {
  MEMORY_STORAGE_KEY,
  normalizeMemory,
  normalizeSkill,
  SKILLS_STORAGE_KEY,
} from "./dia-features.js";
import { createExtensionLogger } from "./logger.js";
import {
  encryptSecret,
  lockStoredVault,
  maskKeyHint,
  scrubLegacyPlaintextKey,
  unlockStoredVault,
} from "./vault.js";

const log = createExtensionLogger("options");

const els = {
  openDebugBtn: document.getElementById("openDebugBtn"),
  vaultBadge: document.getElementById("vaultBadge"),
  providerSelect: document.getElementById("providerSelect"),
  baseUrlLabel: document.getElementById("baseUrlLabel"),
  baseUrlInput: document.getElementById("baseUrlInput"),
  modelInput: document.getElementById("modelInput"),
  maxCharsInput: document.getElementById("maxCharsInput"),
  systemPromptInput: document.getElementById("systemPromptInput"),
  saveEndpointBtn: document.getElementById("saveEndpointBtn"),
  testEndpointBtn: document.getElementById("testEndpointBtn"),
  endpointStatus: document.getElementById("endpointStatus"),
  nativeBadge: document.getElementById("nativeBadge"),
  nativeInstallHint: document.getElementById("nativeInstallHint"),
  keychainModeRadio: document.getElementById("keychainModeRadio"),
  unlockCard: document.getElementById("unlockCard"),
  unlockPassInput: document.getElementById("unlockPassInput"),
  unlockBtn: document.getElementById("unlockBtn"),
  unlockStatus: document.getElementById("unlockStatus"),
  apiKeyInput: document.getElementById("apiKeyInput"),
  passphraseField: document.getElementById("passphraseField"),
  passphraseInput: document.getElementById("passphraseInput"),
  saveKeyBtn: document.getElementById("saveKeyBtn"),
  lockBtn: document.getElementById("lockBtn"),
  deleteKeyBtn: document.getElementById("deleteKeyBtn"),
  keyStatus: document.getElementById("keyStatus"),
  aboutMeInput: document.getElementById("aboutMeInput"),
  saveMemoryBtn: document.getElementById("saveMemoryBtn"),
  memoryStatus: document.getElementById("memoryStatus"),
  memoryFactsList: document.getElementById("memoryFactsList"),
  customSkillsList: document.getElementById("customSkillsList"),
  skillSlugInput: document.getElementById("skillSlugInput"),
  skillLabelInput: document.getElementById("skillLabelInput"),
  skillPromptInput: document.getElementById("skillPromptInput"),
  addSkillBtn: document.getElementById("addSkillBtn"),
  skillsStatus: document.getElementById("skillsStatus"),
};

function selectedMode() {
  const checked = document.querySelector('input[name="keyMode"]:checked');
  if (checked?.value === "session") return "session";
  if (checked?.value === "keychain") return "keychain";
  return "encrypted";
}

function callNativeHost(action, payload = {}) {
  return chrome.runtime
    .sendMessage({ type: "NATIVE_HOST_CALL", action, payload })
    .catch((err) => ({
      ok: false,
      unavailable: true,
      error: err instanceof Error ? err.message : String(err),
    }));
}

let nativeConnected = false;
let hasSyncedMode = false;

async function refreshNativeStatus() {
  const res = await callNativeHost("ping").catch(() => null);
  nativeConnected = Boolean(res?.ok);
  if (nativeConnected) {
    els.nativeBadge.textContent = "Connected";
    els.nativeBadge.className = "badge unlocked";
    els.nativeInstallHint.textContent = res.keychainAvailable
      ? "macOS Keychain unlock + cross-profile History/Bookmarks/Snapshot tools active."
      : "Bridge connected (Keychain unavailable on non-macOS).";
    els.keychainModeRadio.disabled = !res.keychainAvailable;
  } else {
    els.nativeBadge.textContent = "Not installed";
    els.nativeBadge.className = "badge";
    const cmd = `npm run install-native-host -- ${chrome.runtime.id}`;
    els.nativeInstallHint.textContent = "";
    const note = document.createElement("div");
    note.textContent =
      "Optional: run this in dia-sidebar-mcp/, then reload extension for macOS Keychain & History/Snapshot tools:";
    const row = document.createElement("div");
    row.className = "code-copy-row";
    const code = document.createElement("code");
    code.textContent = cmd;
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "icon-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(cmd).catch(() => {});
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "Copy";
      }, 1500);
    });
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "icon-btn";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", async () => {
      retryBtn.disabled = true;
      await refreshNativeStatus();
      await refreshVaultUi();
      retryBtn.disabled = false;
    });
    row.appendChild(code);
    row.appendChild(copyBtn);
    row.appendChild(retryBtn);
    els.nativeInstallHint.appendChild(note);
    els.nativeInstallHint.appendChild(row);
    if (res?.error) {
      const errLine = document.createElement("div");
      errLine.className = "error-text";
      errLine.textContent = `Last check: ${res.error}`;
      els.nativeInstallHint.appendChild(errLine);
    }
    els.keychainModeRadio.disabled = true;
  }
}

function setStatus(el, msg, isError = false) {
  el.textContent = msg;
  el.classList.toggle("error-text", isError);
}

function updateProviderPlaceholders(provider) {
  const defaults = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.anthropic;
  els.baseUrlLabel.textContent =
    provider === "anthropic" ? "Anthropic API Base URL" : "API Base URL (OpenAI-compatible)";
  els.baseUrlInput.placeholder = defaults.baseUrl;
  els.modelInput.placeholder = defaults.model;
}

function loadEndpointFields(rawSettings) {
  const cfg = normalizeSettings(rawSettings);
  els.providerSelect.value = cfg.provider;
  updateProviderPlaceholders(cfg.provider);
  els.baseUrlInput.value = cfg.baseUrl;
  els.modelInput.value = cfg.model;
  els.maxCharsInput.value = String(cfg.maxChars);
  els.systemPromptInput.value = cfg.systemPrompt;
}

function onProviderChange() {
  const next = els.providerSelect.value === "openai" ? "openai" : "anthropic";
  const prev = next === "anthropic" ? "openai" : "anthropic";
  const prevDefaults = PROVIDER_DEFAULTS[prev];
  const nextDefaults = PROVIDER_DEFAULTS[next];
  updateProviderPlaceholders(next);

  const curUrl = els.baseUrlInput.value.trim().replace(/\/+$/, "");
  if (!curUrl || curUrl === prevDefaults.baseUrl) {
    els.baseUrlInput.value = nextDefaults.baseUrl;
  }
  const curModel = els.modelInput.value.trim();
  if (!curModel || curModel === prevDefaults.model) {
    els.modelInput.value = nextDefaults.model;
  }
}

async function refreshVaultUi() {
  const [{ diaAgentKeyVault, diaAgentKeyMode }, session] = await Promise.all([
    chrome.storage.local.get(["diaAgentKeyVault", "diaAgentKeyMode"]),
    chrome.storage.session.get(["diaAgentUnlockedKey", "diaAgentKeyHint"]),
  ]);

  let keychainStatus = null;
  if (nativeConnected && diaAgentKeyMode === "keychain") {
    keychainStatus = await callNativeHost("keychain_status").catch(() => null);
  }

  const hasVault = Boolean(diaAgentKeyVault?.vault);
  const hasKeychain = Boolean(diaAgentKeyMode === "keychain" && keychainStatus?.hasKey);
  const unlocked = Boolean(session?.diaAgentUnlockedKey);
  const hint = diaAgentKeyVault?.keyHint || keychainStatus?.keyHint || session?.diaAgentKeyHint || "";

  if (hasKeychain) {
    els.vaultBadge.textContent = `macOS Keychain (${hint || "saved"})`;
    els.vaultBadge.className = "badge unlocked";
  } else if (hasVault && !unlocked) {
    els.vaultBadge.textContent = `Encrypted on disk (locked${hint ? ` · ${hint}` : ""})`;
    els.vaultBadge.className = "badge locked";
  } else if (hasVault && unlocked) {
    els.vaultBadge.textContent = `Unlocked for session (${hint || "saved"})`;
    els.vaultBadge.className = "badge unlocked";
  } else if (unlocked) {
    els.vaultBadge.textContent = `Session-only in memory (${hint || "saved"})`;
    els.vaultBadge.className = "badge unlocked";
  } else {
    els.vaultBadge.textContent = "No key configured";
    els.vaultBadge.className = "badge";
  }

  els.unlockCard.classList.toggle("hidden", !(hasVault && !unlocked));
  els.lockBtn.classList.toggle("hidden", !unlocked);
  els.deleteKeyBtn.classList.toggle("hidden", !(hasVault || hasKeychain || unlocked));

  if (!hasSyncedMode) {
    hasSyncedMode = true;
    const desiredMode = hasKeychain || diaAgentKeyMode === "keychain"
      ? "keychain"
      : hasVault
        ? "encrypted"
        : unlocked
          ? "session"
          : "encrypted";
    const radio = document.querySelector(`input[name="keyMode"][value="${desiredMode}"]`);
    if (radio && !radio.disabled) {
      radio.checked = true;
    }
    els.passphraseField.classList.toggle("hidden", selectedMode() !== "encrypted");
  }
}

async function saveEndpoint() {
  try {
    const provider = els.providerSelect.value === "openai" ? "openai" : "anthropic";
    const defaults = PROVIDER_DEFAULTS[provider];
    const baseUrl = els.baseUrlInput.value.trim() || defaults.baseUrl;
    if (provider === "anthropic") {
      anthropicEndpoint(baseUrl);
    } else {
      chatEndpoint(baseUrl);
    }
    const rawMax = Number(els.maxCharsInput.value);
    const maxChars = Number.isFinite(rawMax)
      ? Math.min(Math.max(Math.trunc(rawMax), 500), 100000)
      : DEFAULT_SETTINGS.maxChars;
    els.maxCharsInput.value = String(maxChars);
    const clean = {
      provider,
      baseUrl,
      model: els.modelInput.value.trim() || defaults.model,
      maxChars,
      systemPrompt: els.systemPromptInput.value,
    };
    await chrome.storage.local.set({ diaAgentSettings: clean });
    setStatus(els.endpointStatus, "Endpoint saved.");
  } catch (err) {
    setStatus(els.endpointStatus, err instanceof Error ? err.message : String(err), true);
  }
}

async function testEndpointConnection() {
  if (els.testEndpointBtn.disabled) return;
  els.testEndpointBtn.disabled = true;
  setStatus(els.endpointStatus, "Testing connection…");
  try {
    const provider = els.providerSelect.value === "openai" ? "openai" : "anthropic";
    const defaults = PROVIDER_DEFAULTS[provider];
    const testSettings = {
      provider,
      baseUrl: els.baseUrlInput.value.trim() || defaults.baseUrl,
      model: els.modelInput.value.trim() || defaults.model,
    };

    let [{ diaAgentKeyMode }, session] = await Promise.all([
      chrome.storage.local.get(["diaAgentKeyMode"]),
      chrome.storage.session.get(["diaAgentUnlockedKey"]),
    ]);
    let apiKey = typeof session?.diaAgentUnlockedKey === "string" ? session.diaAgentUnlockedKey : "";

    if (!apiKey && diaAgentKeyMode === "keychain" && nativeConnected) {
      const kc = await callNativeHost("keychain_get");
      if (kc?.ok && kc.apiKey) {
        apiKey = kc.apiKey;
        await chrome.storage.session.set({ diaAgentUnlockedKey: apiKey, diaAgentKeyHint: kc.keyHint || "" });
      }
    }

    if (!apiKey) {
      apiKey = els.apiKeyInput.value.trim();
    }

    const res = await testApiConnection({
      settings: testSettings,
      apiKey,
      onDebug: (ev) => log[ev.level || "info"](ev.event, ev.detail, ev.ms),
    });
    setStatus(els.endpointStatus, `Connected (${res.provider} · ${res.model} · ${res.latencyMs}ms).`);
  } catch (err) {
    setStatus(els.endpointStatus, err instanceof Error ? err.message : String(err), true);
  } finally {
    els.testEndpointBtn.disabled = false;
  }
}

async function unlockVault() {
  if (els.unlockBtn.disabled) return;
  els.unlockBtn.disabled = true;
  try {
    const pass = els.unlockPassInput.value;
    await unlockStoredVault(pass);
    els.unlockPassInput.value = "";
    setStatus(els.unlockStatus, "Unlocked.");
    await refreshVaultUi();
  } catch (err) {
    setStatus(els.unlockStatus, err instanceof Error ? err.message : String(err), true);
  } finally {
    els.unlockBtn.disabled = false;
  }
}

async function saveApiKey() {
  if (els.saveKeyBtn.disabled) return;
  els.saveKeyBtn.disabled = true;
  try {
    const rawKey = els.apiKeyInput.value.trim();
    if (!rawKey) {
      setStatus(els.keyStatus, "Enter a new API key first (blank preserves existing).", true);
      return;
    }

    const mode = selectedMode();
    const hint = maskKeyHint(rawKey);
    const { diaAgentKeyMode: prevMode } = await chrome.storage.local.get(["diaAgentKeyMode"]);

    const cleanupStaleKeychain = async () => {
      if (prevMode !== "keychain") return "";
      if (!nativeConnected) {
        return " Warning: Native Companion is offline, so old macOS Keychain entry was left intact.";
      }
      const delRes = await callNativeHost("keychain_delete").catch(() => null);
      return delRes?.ok ? "" : " Warning: failed to remove previous macOS Keychain entry.";
    };

    if (mode === "encrypted") {
      const pass = els.passphraseInput.value;
      const vault = await encryptSecret(rawKey, pass);
      els.apiKeyInput.value = "";
      els.passphraseInput.value = "";
      await chrome.storage.local.remove(["diaAgentKeyMode"]);
      await chrome.storage.local.set({
        diaAgentKeyVault: {
          vault,
          keyHint: hint,
          updatedAt: new Date().toISOString(),
        },
      });
      await chrome.storage.session.set({
        diaAgentUnlockedKey: rawKey,
        diaAgentKeyHint: hint,
      });
      const warn = await cleanupStaleKeychain();
      setStatus(els.keyStatus, `Encrypted (${hint}) and unlocked for this session.${warn}`, Boolean(warn));
    } else if (mode === "keychain") {
      const res = await callNativeHost("keychain_set", { apiKey: rawKey });
      if (!res?.ok) {
        throw new Error(res?.error || "Failed to save key into macOS Keychain.");
      }
      els.apiKeyInput.value = "";
      els.passphraseInput.value = "";
      await chrome.storage.local.remove(["diaAgentKeyVault"]);
      await chrome.storage.local.set({ diaAgentKeyMode: "keychain" });
      await chrome.storage.session.set({
        diaAgentUnlockedKey: rawKey,
        diaAgentKeyHint: res.keyHint || hint,
      });
      setStatus(els.keyStatus, `Saved in macOS Keychain (${res.keyHint || hint}).`);
    } else {
      els.apiKeyInput.value = "";
      els.passphraseInput.value = "";
      await chrome.storage.local.remove(["diaAgentKeyVault", "diaAgentKeyMode"]);
      await chrome.storage.session.set({
        diaAgentUnlockedKey: rawKey,
        diaAgentKeyHint: hint,
      });
      const warn = await cleanupStaleKeychain();
      setStatus(els.keyStatus, `Stored in session memory only (${hint}).${warn}`, Boolean(warn));
    }

    await refreshVaultUi();
  } catch (err) {
    setStatus(els.keyStatus, err instanceof Error ? err.message : String(err), true);
  } finally {
    els.saveKeyBtn.disabled = false;
  }
}

async function lockNow() {
  await lockStoredVault();
  els.unlockPassInput.value = "";
  setStatus(els.keyStatus, "Locked. Key cleared from session memory.");
  await refreshVaultUi();
}

async function deleteKey() {
  const { diaAgentKeyMode } = await chrome.storage.local.get(["diaAgentKeyMode"]);
  let keychainCleared = true;
  if (diaAgentKeyMode === "keychain") {
    if (!nativeConnected) {
      keychainCleared = false;
    } else {
      const delRes = await callNativeHost("keychain_delete").catch(() => null);
      if (!delRes?.ok) keychainCleared = false;
    }
  }
  await Promise.all([
    chrome.storage.local.remove(["diaAgentKeyVault", "diaAgentKeyMode"]),
    lockStoredVault(),
  ]);
  els.apiKeyInput.value = "";
  els.passphraseInput.value = "";
  els.unlockPassInput.value = "";
  if (!keychainCleared) {
    setStatus(
      els.keyStatus,
      "Cleared local/memory key, but macOS Keychain could not be reached — reconnect Native Companion or remove 'dia-sidebar-mcp' in Keychain Access.",
      true,
    );
  } else {
    setStatus(els.keyStatus, "Saved key deleted from disk, Keychain, and memory.");
  }
  await refreshVaultUi();
}

for (const radio of document.querySelectorAll('input[name="keyMode"]')) {
  radio.addEventListener("change", () => {
    els.passphraseField.classList.toggle("hidden", selectedMode() !== "encrypted");
  });
}

els.openDebugBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("debug.html") });
});
els.providerSelect.addEventListener("change", onProviderChange);
els.saveEndpointBtn.addEventListener("click", saveEndpoint);
els.testEndpointBtn.addEventListener("click", testEndpointConnection);
els.unlockBtn.addEventListener("click", unlockVault);
els.unlockPassInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") unlockVault();
});
els.saveKeyBtn.addEventListener("click", saveApiKey);
els.lockBtn.addEventListener("click", lockNow);
els.deleteKeyBtn.addEventListener("click", deleteKey);
let currentMemory = normalizeMemory(null);
let customSkills = [];

function renderMemoryUi() {
  els.aboutMeInput.value = currentMemory.aboutMe;
  els.memoryFactsList.textContent = "";
  if (currentMemory.facts.length === 0) {
    const empty = document.createElement("div");
    empty.className = "status-text";
    empty.textContent = "No remembered facts yet.";
    els.memoryFactsList.appendChild(empty);
    return;
  }
  const row = document.createElement("div");
  row.className = "fact-chip-row";
  currentMemory.facts.forEach((fact, idx) => {
    const pill = document.createElement("span");
    pill.className = "attach-pill";
    const span = document.createElement("span");
    span.textContent = fact;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.title = "Remove fact";
    rm.textContent = "×";
    rm.addEventListener("click", async () => {
      currentMemory = normalizeMemory({
        aboutMe: els.aboutMeInput.value,
        facts: currentMemory.facts.filter((_, i) => i !== idx),
      });
      await chrome.storage.local.set({ [MEMORY_STORAGE_KEY]: currentMemory });
      renderMemoryUi();
    });
    pill.appendChild(span);
    pill.appendChild(rm);
    row.appendChild(pill);
  });
  els.memoryFactsList.appendChild(row);
}

function renderCustomSkillsUi() {
  els.customSkillsList.textContent = "";
  if (customSkills.length === 0) {
    const empty = document.createElement("div");
    empty.className = "status-text";
    empty.textContent =
      "No custom skills saved yet (built-in /summarize, /takeaways, /explain, /compare, /critique, /reply, /organize are always active).";
    els.customSkillsList.appendChild(empty);
    return;
  }
  for (const sk of customSkills) {
    const row = document.createElement("div");
    row.className = "org-row";
    const info = document.createElement("div");
    info.className = "org-row-info";
    const title = document.createElement("div");
    title.className = "org-row-title";
    title.textContent = `${sk.label} — ${sk.description}`;
    const sub = document.createElement("div");
    sub.className = "org-row-sub";
    sub.textContent = sk.prompt;
    info.appendChild(title);
    info.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "org-row-actions";
    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "icon-btn danger-btn";
    rmBtn.textContent = "Remove";
    rmBtn.addEventListener("click", async () => {
      customSkills = customSkills.filter((s) => s.slug !== sk.slug);
      await chrome.storage.local.set({ [SKILLS_STORAGE_KEY]: customSkills });
      renderCustomSkillsUi();
      setStatus(els.skillsStatus, `Removed ${sk.label}.`);
    });
    actions.appendChild(rmBtn);
    row.appendChild(info);
    row.appendChild(actions);
    els.customSkillsList.appendChild(row);
  }
}

async function loadPersonalizationAndSkills() {
  const data = await chrome.storage.local.get([MEMORY_STORAGE_KEY, SKILLS_STORAGE_KEY]).catch(() => ({}));
  currentMemory = normalizeMemory(data?.[MEMORY_STORAGE_KEY]);
  customSkills = (Array.isArray(data?.[SKILLS_STORAGE_KEY]) ? data[SKILLS_STORAGE_KEY] : [])
    .map(normalizeSkill)
    .filter(Boolean);
  renderMemoryUi();
  renderCustomSkillsUi();
}

els.saveMemoryBtn.addEventListener("click", async () => {
  currentMemory = normalizeMemory({
    aboutMe: els.aboutMeInput.value,
    facts: currentMemory.facts,
  });
  await chrome.storage.local.set({ [MEMORY_STORAGE_KEY]: currentMemory });
  renderMemoryUi();
  setStatus(els.memoryStatus, "Profile & memory saved.");
});

els.addSkillBtn.addEventListener("click", async () => {
  const normalized = normalizeSkill({
    slug: els.skillSlugInput.value,
    description: els.skillLabelInput.value,
    prompt: els.skillPromptInput.value,
  });
  if (!normalized) {
    setStatus(els.skillsStatus, "Valid slug and non-empty prompt template are required.", true);
    return;
  }
  customSkills = [normalized, ...customSkills.filter((s) => s.slug !== normalized.slug)];
  await chrome.storage.local.set({ [SKILLS_STORAGE_KEY]: customSkills });
  els.skillSlugInput.value = "";
  els.skillLabelInput.value = "";
  els.skillPromptInput.value = "";
  renderCustomSkillsUi();
  setStatus(els.skillsStatus, `Saved ${normalized.label}.`);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "diaAgentSettings" in changes) {
    loadEndpointFields(changes.diaAgentSettings.newValue);
  }
  if (area === "local" && (MEMORY_STORAGE_KEY in changes || SKILLS_STORAGE_KEY in changes)) {
    loadPersonalizationAndSkills();
  }
  if (
    (area === "local" && ("diaAgentKeyVault" in changes || "diaAgentKeyMode" in changes)) ||
    (area === "session" && ("diaAgentUnlockedKey" in changes || "diaAgentKeyHint" in changes))
  ) {
    refreshVaultUi();
  }
});

const cleanSettings = await scrubLegacyPlaintextKey();
loadEndpointFields(cleanSettings);
await Promise.all([refreshNativeStatus(), loadPersonalizationAndSkills()]);
await refreshVaultUi();
