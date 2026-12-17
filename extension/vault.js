export const PBKDF2_ITERATIONS = 310_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;

function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function fromBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(passphrase, saltBytes, iterations, usage) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto API is unavailable.");
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltBytes,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export function maskKeyHint(key) {
  const clean = String(key || "").trim();
  if (!clean) return "";
  return clean.length >= 8 ? `••••${clean.slice(-4)}` : "saved";
}

export async function encryptSecret(plaintext, passphrase) {
  const secret = String(plaintext || "").trim();
  if (!secret) throw new Error("API key cannot be blank.");
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, "encrypt");
  const ctBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(secret),
  );

  return {
    v: 1,
    kdf: "PBKDF2-SHA256",
    iter: PBKDF2_ITERATIONS,
    alg: "AES-GCM",
    salt: toBase64(salt),
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptSecret(blob, passphrase) {
  if (
    !blob ||
    blob.v !== 1 ||
    blob.kdf !== "PBKDF2-SHA256" ||
    blob.alg !== "AES-GCM" ||
    typeof blob.salt !== "string" ||
    !blob.salt ||
    typeof blob.iv !== "string" ||
    !blob.iv ||
    typeof blob.ct !== "string" ||
    !blob.ct ||
    !Number.isInteger(blob.iter) ||
    blob.iter < MIN_PBKDF2_ITERATIONS ||
    blob.iter > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error("Wrong passphrase or corrupted key vault.");
  }
  if (typeof passphrase !== "string" || !passphrase) {
    throw new Error("Passphrase is required.");
  }

  try {
    const salt = fromBase64(blob.salt);
    const iv = fromBase64(blob.iv);
    const ct = fromBase64(blob.ct);
    const key = await deriveAesKey(passphrase, salt, blob.iter, "decrypt");
    const ptBuf = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ct,
    );
    return new TextDecoder().decode(ptBuf);
  } catch {
    throw new Error("Wrong passphrase or corrupted key vault.");
  }
}

export function redactSecret(text, secret) {
  const raw = String(text ?? "");
  const needle = typeof secret === "string" ? secret.trim() : "";
  if (!needle || needle.length < 4) return raw;
  return raw.split(needle).join("[redacted]");
}

export async function scrubLegacyPlaintextKey(storageLocal = globalThis.chrome?.storage?.local) {
  if (!storageLocal) return null;
  const { diaAgentSettings } = await storageLocal.get(["diaAgentSettings"]);
  if (diaAgentSettings && "apiKey" in diaAgentSettings) {
    const { apiKey: _dropped, ...clean } = diaAgentSettings;
    await storageLocal.set({ diaAgentSettings: clean });
    return clean;
  }
  return diaAgentSettings || null;
}

export async function unlockStoredVault(
  passphrase,
  storageLocal = globalThis.chrome?.storage?.local,
  storageSession = globalThis.chrome?.storage?.session,
) {
  if (!storageLocal || !storageSession) {
    throw new Error("Extension storage is unavailable.");
  }
  const { diaAgentKeyVault } = await storageLocal.get(["diaAgentKeyVault"]);
  if (!diaAgentKeyVault?.vault) {
    throw new Error("No encrypted key vault found on disk.");
  }
  const plaintext = await decryptSecret(diaAgentKeyVault.vault, passphrase);
  const keyHint = diaAgentKeyVault.keyHint || maskKeyHint(plaintext);
  await storageSession.set({
    diaAgentUnlockedKey: plaintext,
    diaAgentKeyHint: keyHint,
  });
  return { keyHint };
}

export async function lockStoredVault(storageSession = globalThis.chrome?.storage?.session) {
  if (!storageSession) return;
  await storageSession.remove(["diaAgentUnlockedKey", "diaAgentKeyHint"]);
}
