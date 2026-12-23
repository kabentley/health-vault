/// <reference types="vite/client" />

interface HealthVaultDesktopApi {
  isElectron: true;
  pickDatabase: () => Promise<string | null>;
  revealDatabase: () => Promise<boolean>;
  revealDocument: (docId: number) => Promise<boolean>;
  openDocumentWindow: (docId: number, page?: number) => Promise<void>;
  openNativePdfWindow: (docId: number, page?: number) => Promise<void>;
  pickImportPdfs: () => Promise<import("./api").ImportBatchResult | null>;
}

interface Window {
  healthVault?: HealthVaultDesktopApi;
}
