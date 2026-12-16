const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("liveTranslatorDesktop", {
  isDesktop: true,
  platform: process.platform,
  getServerInfo: () => ipcRenderer.invoke("lt:server-info"),
  openExternalAuth: (url) => ipcRenderer.invoke("lt:open-external-auth", url),
  onAuthCallback: (cb) => {
    if (typeof cb !== "function") return;
    ipcRenderer.on("lt:auth-callback", (_event, url) => cb(url));
  },
});
