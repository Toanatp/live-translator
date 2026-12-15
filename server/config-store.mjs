/**
 * Configuration, data directory, and secure API key resolution for
 * standalone Node.js and packaged Electron Desktop builds.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * Resolve writable user data directory.
 * - Uses LIVE_TRANSLATOR_DATA_DIR if explicitly provided (e.g. Electron userData).
 * - Otherwise uses <repo>/data in development so existing conversations.db is reused.
 */
export function getDataDir() {
  const custom = process.env.LIVE_TRANSLATOR_DATA_DIR;
  if (custom && custom.trim()) {
    fs.mkdirSync(custom, { recursive: true });
    return custom;
  }
  const devDir = path.join(ROOT_DIR, "data");
  fs.mkdirSync(devDir, { recursive: true });
  return devDir;
}

export function getDbPath() {
  if (process.env.LIVE_TRANSLATOR_DB_PATH) {
    return process.env.LIVE_TRANSLATOR_DB_PATH;
  }
  return path.join(getDataDir(), "conversations.db");
}

function getConfigPath() {
  return path.join(getDataDir(), "config.json");
}

function readConfigJson() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeConfigJson(data) {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2), "utf8");
}

function readEnvFileKey(envPath) {
  if (!fs.existsSync(envPath)) return "";
  try {
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:GOOGLE_API_KEY|GEMINI_API_KEY)\s*=\s*(.+?)\s*$/);
      if (m) {
        return m[1].replace(/^['"]|['"]$/g, "").trim();
      }
    }
  } catch {
    // ignore
  }
  return "";
}

/**
 * Fallback: decrypt the Windows DPAPI secret created by the local launcher
 * (`%LOCALAPPDATA%\LiveTranslator-Toanatp\gemini.dpapi`) so the user's PC works
 * immediately with zero re-configuration.
 */
function readWindowsDpapiKey() {
  if (process.platform !== "win32") return "";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dpapiFile = path.join(localAppData, "LiveTranslator-Toanatp", "gemini.dpapi");
  if (!fs.existsSync(dpapiFile)) return "";
  const ps =
    "$s = Get-Content -LiteralPath $env:LT_DPAPI_FILE | ConvertTo-SecureString; " +
    "$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); " +
    "try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } " +
    "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }";
  const cleanEnv = { ...process.env, LT_DPAPI_FILE: dpapiFile };
  delete cleanEnv.PSModulePath;
  for (const shell of ["powershell.exe", "pwsh.exe"]) {
    try {
      const out = execFileSync(
        shell,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
        {
          env: cleanEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5000,
          windowsHide: true,
        }
      );
      if (out && out.trim()) return out.trim();
    } catch {
      // try next shell
    }
  }
  return "";
}

let cachedApiKey = null;
let dpapiChecked = false;

export function resolveApiKey() {
  if (cachedApiKey) return cachedApiKey;
  const fromEnv = (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || "").trim();
  if (fromEnv) {
    cachedApiKey = fromEnv;
    return cachedApiKey;
  }
  const fromConfig = (readConfigJson().googleApiKey || "").trim();
  if (fromConfig) {
    cachedApiKey = fromConfig;
    return cachedApiKey;
  }
  const fromAppEnv = readEnvFileKey(path.join(ROOT_DIR, "app", ".env"));
  if (fromAppEnv) {
    cachedApiKey = fromAppEnv;
    return cachedApiKey;
  }
  const fromRootEnv = readEnvFileKey(path.join(ROOT_DIR, ".env"));
  if (fromRootEnv) {
    cachedApiKey = fromRootEnv;
    return cachedApiKey;
  }
  if (!dpapiChecked) {
    dpapiChecked = true;
    const fromDpapi = readWindowsDpapiKey();
    if (fromDpapi) {
      cachedApiKey = fromDpapi;
      return cachedApiKey;
    }
  }
  return "";
}

export function saveApiKey(apiKey) {
  const trimmed = (apiKey || "").trim();
  const cfg = readConfigJson();
  if (trimmed) {
    cfg.googleApiKey = trimmed;
    cachedApiKey = trimmed;
  } else {
    delete cfg.googleApiKey;
    cachedApiKey = null;
  }
  writeConfigJson(cfg);
  return Boolean(trimmed);
}

export function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}
