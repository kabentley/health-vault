const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("healthVault", {
  isElectron: true,
  getPathForFile: (file) =>
    webUtils && typeof webUtils.getPathForFile === "function" ? webUtils.getPathForFile(file) : "",
  pickDatabase: () => ipcRenderer.invoke("vault:pickDatabase"),
  pickVaultPath: (mode) => ipcRenderer.invoke("vault:pickVaultPath", mode),
  pickBackupFolder: () => ipcRenderer.invoke("vault:pickBackupFolder"),
  exportAllZip: () => ipcRenderer.invoke("vault:exportAllZip"),
  importAppleHealth: () => ipcRenderer.invoke("vault:importAppleHealth"),
  importAppleHealthPath: (filePath) => ipcRenderer.invoke("vault:importAppleHealthPath", filePath),
  trashLooseFiles: (paths) => ipcRenderer.invoke("vault:trashLooseFiles", paths),
  revealDatabase: () => ipcRenderer.invoke("vault:revealDatabase"),
  revealDocument: (docId) => ipcRenderer.invoke("docs:reveal", docId),
  openArchiveFolder: (docId) => ipcRenderer.invoke("vault:openArchiveFolder", docId),
  openDocumentWindow: (docId, page) => ipcRenderer.invoke("window:openDocument", docId, page),
  openNativePdfWindow: (docId, page) => ipcRenderer.invoke("window:openNativePdf", docId, page),
  pickImportPdfs: () => ipcRenderer.invoke("import:pickPdfs"),
  importPaths: (paths) => ipcRenderer.invoke("import:importPaths", paths),
});
