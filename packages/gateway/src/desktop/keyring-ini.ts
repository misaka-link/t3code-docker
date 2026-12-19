import * as crypto from "node:crypto";

/**
 * Encrypts a UTF-8 string using Chromium/Electron's Linux `os_crypt` (`gnome_libsecret` v11) format:
 * `"v11" || AES-128-CBC(plaintext, PBKDF2-HMAC-SHA1(secret, "saltysalt", 1, 16), iv=16x0x20)`.
 */
export function encryptLibsecretOsCryptV11(plaintext: string, keyringSecret: string): string {
  const key = crypto.pbkdf2Sync(
    Buffer.from(keyringSecret, "utf8"),
    Buffer.from("saltysalt", "utf8"),
    1,
    16,
    "sha1",
  );
  const iv = Buffer.alloc(16, 0x20);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([
    Buffer.from("v11", "ascii"),
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return encrypted.toString("base64");
}

/**
 * Decrypts a base64-encoded Chromium/Electron Linux `os_crypt` v11 payload, or returns `null` if invalid.
 */
export function decryptLibsecretOsCryptV11(encodedBase64: string, keyringSecret: string): string | null {
  try {
    const raw = Buffer.from(encodedBase64, "base64");
    if (raw.length <= 3 || raw.subarray(0, 3).toString("ascii") !== "v11") {
      return null;
    }
    const key = crypto.pbkdf2Sync(
      Buffer.from(keyringSecret, "utf8"),
      Buffer.from("saltysalt", "utf8"),
      1,
      16,
      "sha1",
    );
    const iv = Buffer.alloc(16, 0x20);
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
    const decrypted = Buffer.concat([decipher.update(raw.subarray(3)), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

const OS_CRYPT_SCHEMA = "chrome_libsecret_os_crypt_password_v2";
const CONTROL_SCHEMA = "_chrome_dummy_schema_for_unlocking";

export function extractLibsecretFromKeyringIni(iniText: string): string | null {
  const itemSecrets = new Map<string, string>();
  const osCryptItemIds = new Set<string>();

  let section = "";
  let attributeItemId: string | undefined;
  let name = "";
  let value = "";
  for (const rawLine of iniText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1]!;
      attributeItemId = /^(\d+):attribute\d+$/.exec(section)?.[1];
      name = value = "";
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = line.slice(0, eqIdx).trim();
    const v = line.slice(eqIdx + 1).trim();

    if (/^\d+$/.test(section) && k === "secret" && v) {
      itemSecrets.set(section, v);
    } else if (attributeItemId) {
      if (k === "name") name = v;
      if (k === "value") value = v;
      if (name === "xdg:schema" && value === OS_CRYPT_SCHEMA) {
        osCryptItemIds.add(attributeItemId);
      }
    }
  }

  for (const id of osCryptItemIds) {
    const secret = itemSecrets.get(id);
    if (secret) return secret;
  }
  return null;
}

function desktopItems(secret: string, maxId: number, includeControl: boolean): string {
  const lines: string[] = [];
  if (includeControl) {
    const id = ++maxId;
    lines.push(
      `[${id}]`,
      "item-type=0",
      "display-name=Chrome Safe Storage Control",
      "secret=The meaning of life",
      "mtime=0",
      "ctime=0",
      "",
      `[${id}:attribute0]`,
      "name=explanation",
      "type=string",
      "value=Chrome Safe Storage Control",
      "",
      `[${id}:attribute1]`,
      "name=xdg:schema",
      "type=string",
      `value=${CONTROL_SCHEMA}`,
      "",
    );
  }
  for (const app of ["t3code", "t3-code", "t3-code-nightly"]) {
    const id = ++maxId;
    lines.push(
      `[${id}]`,
      "item-type=0",
      "display-name=Chromium Safe Storage",
      `secret=${secret}`,
      "mtime=0",
      "ctime=0",
      "",
      `[${id}:attribute0]`,
      "name=application",
      "type=string",
      `value=${app}`,
      "",
      `[${id}:attribute1]`,
      "name=xdg:schema",
      "type=string",
      `value=${OS_CRYPT_SCHEMA}`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

export function buildPreseededKeyringIni(secret: string): string {
  return [
    "[keyring]",
    "display-name=login",
    "ctime=0",
    "mtime=0",
    "lock-on-idle=false",
    "lock-after=false",
    "",
    desktopItems(secret, 0, true),
  ].join("\n");
}

export function isBinaryOrUnsupportedKeyring(raw: Buffer): boolean {
  if (raw.includes(0) || raw.subarray(0, 12).toString("utf8") === "GnomeKeyring") return true;
  const text = raw.toString("utf8").trim();
  return text !== "" && !/^[ \t]*\[keyring\][ \t]*\r?$/m.test(text);
}

export interface MergeDesktopKeyringResult {
  readonly action: "noop" | "write" | "skip-unsupported";
  readonly content?: string;
  readonly secret: string | null;
}

export function mergeDesktopKeyringIni(
  existingRaw: Buffer | null,
  generatedSecret: string,
): MergeDesktopKeyringResult {
  const text = existingRaw?.toString("utf8") ?? "";
  if (!text.trim()) {
    return { action: "write", content: buildPreseededKeyringIni(generatedSecret), secret: generatedSecret };
  }
  if (existingRaw && isBinaryOrUnsupportedKeyring(existingRaw)) {
    return { action: "skip-unsupported", secret: null };
  }
  const secret = extractLibsecretFromKeyringIni(text);
  if (secret !== null) return { action: "noop", secret };

  let maxId = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\[(\d+)\]$/.exec(rawLine.trim());
    if (match) {
      maxId = Math.max(maxId, Number(match[1]));
    }
  }
  const separator = /\n\r?\n$/.test(text) ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const items = desktopItems(generatedSecret, maxId, !text.includes(CONTROL_SCHEMA));
  return { action: "write", content: text + separator + items, secret: generatedSecret };
}
