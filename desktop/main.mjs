/**
 * Electron Main Process for Live Translator Desktop.
 * Embeds the unified Node.js backend, grants microphone/speaker permissions,
 * manages System Tray, and cleanly shuts down on exit.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  clipboard,
  ipcMain,
  nativeImage,
  session,
  shell,
} from "electron";
import { getLanUrls } from "../server/config-store.mjs";
import { createLiveTranslatorServer } from "../server/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICON_PATH = path.join(__dirname, "assets", "icon.png");

// Keep user data in OS AppData when installed; share repo /data in dev mode.
if (app.isPackaged) {
  process.env.LIVE_TRANSLATOR_DATA_DIR = app.getPath("userData");
}

let mainWindow = null;
let tray = null;
let backend = null;
let boundPort = 8000;
let isQuitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const deepLink = (argv || []).find((arg) => typeof arg === "string" && arg.startsWith("livetranslator://"));
    if (deepLink) {
      forwardAuthCallbackToRenderer(deepLink);
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function forwardAuthCallbackToRenderer(callbackUrl) {
  if (!mainWindow || !callbackUrl) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send("lt:auth-callback", callbackUrl);
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  if (url && url.startsWith("livetranslator://")) {
    forwardAuthCallbackToRenderer(url);
  }
});

async function startEmbeddedBackend() {
  const staticDir = path.join(__dirname, "..", "app", "static");
  backend = createLiveTranslatorServer({
    staticDir,
    onDesktopAuthCallback: (callbackUrl) => forwardAuthCallbackToRenderer(callbackUrl),
  });
  const preferredPort = Number(process.env.PORT || 8000);
  try {
    const res = await backend.start(preferredPort, "0.0.0.0");
    boundPort = res.port;
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      // Port 8000 is already occupied; pick an ephemeral local port instead of crashing.
      const res = await backend.start(0, "0.0.0.0");
      boundPort = res.port;
    } else {
      throw err;
    }
  }
  console.log(`[Electron] Embedded Node backend listening on http://127.0.0.1:${boundPort}`);
}

function configurePermissions() {
  const allowed = new Set([
    "media",
    "audioCapture",
    "speaker-selection",
    "clipboard-read",
    "clipboard-sanitized-write",
    "notifications",
  ]);
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return allowed.has(permission);
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(allowed.has(permission));
  });
}

function createWindow() {
  const iconImg = nativeImage.createFromPath(ICON_PATH);

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 920,
    minHeight: 620,
    title: "Live Translator",
    icon: iconImg.isEmpty() ? undefined : iconImg,
    autoHideMenuBar: true,
    backgroundColor: "#f6f8fe",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://localhost:${boundPort}`) || url.startsWith(`http://127.0.0.1:${boundPort}`)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 960,
          height: 520,
          autoHideMenuBar: true,
          icon: iconImg.isEmpty() ? undefined : iconImg,
        },
      };
    }
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${boundPort}/`);
}

function createTray() {
  const iconImg = nativeImage.createFromPath(ICON_PATH);
  if (iconImg.isEmpty()) return;
  tray = new Tray(iconImg.resize({ width: 16, height: 16 }));
  tray.setToolTip(`Live Translator (localhost:${boundPort})`);
  const lanUrls = getLanUrls(boundPort);
  const menuItems = [
    {
      label: "Mở Live Translator",
      click: () => {
        if (!mainWindow) createWindow();
        else {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
  ];
  if (lanUrls.length) {
    menuItems.push({
      label: `Sao chép địa chỉ LAN (${lanUrls[0]})`,
      click: () => clipboard.writeText(lanUrls[0]),
    });
  }
  menuItems.push(
    { type: "separator" },
    {
      label: "Thoát Live Translator",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    }
  );
  tray.setContextMenu(Menu.buildFromTemplate(menuItems));
  tray.on("double-click", () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

ipcMain.handle("lt:server-info", () => ({
  port: boundPort,
  localUrl: `http://127.0.0.1:${boundPort}`,
  lanUrls: getLanUrls(boundPort),
  isPackaged: app.isPackaged,
}));

ipcMain.handle("lt:open-external-auth", async (_event, authUrl) => {
  if (typeof authUrl === "string" && (authUrl.startsWith("https://") || authUrl.startsWith("http://"))) {
    await shell.openExternal(authUrl);
    return { ok: true };
  }
  return { ok: false };
});

app.whenReady().then(async () => {
  try {
    app.setAsDefaultProtocolClient("livetranslator");
  } catch {
    // ignore in non-packaged dev environments
  }
  configurePermissions();
  await startEmbeddedBackend();
  createWindow();
  createTray();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    isQuitting = true;
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on("before-quit", async (e) => {
  if (backend && !isQuitting) {
    e.preventDefault();
    isQuitting = true;
    try {
      await backend.stop();
    } catch {
      // ignore
    }
    backend = null;
    app.quit();
  } else if (backend) {
    const b = backend;
    backend = null;
    b.stop().catch(() => {});
  }
});
