const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("liveTranslatorDesktop", {
  isDesktop: true,
  platform: process.platform,
  getServerInfo: () => ipcRenderer.invoke("lt:server-info"),
});
