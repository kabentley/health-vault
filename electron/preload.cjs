const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("healthVault", {
  isElectron: true,
  pickDatabase: () => ipcRenderer.invoke("vault:pickDatabase"),
  revealDatabase: () => ipcRenderer.invoke("vault:revealDatabase"),
  revealDocument: (docId) => ipcRenderer.invoke("docs:reveal", docId),
  openDocumentWindow: (docId, page) => ipcRenderer.invoke("window:openDocument", docId, page),
  openNativePdfWindow: (docId, page) => ipcRenderer.invoke("window:openNativePdf", docId, page),
  pickImportPdfs: () => ipcRenderer.invoke("import:pickPdfs"),
});
