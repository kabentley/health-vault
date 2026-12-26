/// <reference types="vite/client" />

interface ExportZipResult {
  path: string;
  filesExported: number;
  companionArchivesExported: number;
  zipSizeBytes: number;
}

interface HealthVaultDesktopApi {
  isElectron: true;
  getPathForFile?: (file: File) => string;
  pickDatabase: () => Promise<string | null>;
  pickVaultPath?: (mode: "open" | "create") => Promise<string | null>;
  pickBackupFolder?: () => Promise<string | null>;
  exportAllZip?: () => Promise<ExportZipResult | null>;
  importAppleHealth?: () => Promise<{
    cancelled: boolean;
    result?: import("./types").AppleHealthImportResult;
  }>;
  importAppleHealthPath?: (filePath: string) => Promise<import("./types").AppleHealthImportResult>;
  trashLooseFiles?: (paths: string[]) => Promise<import("./types").TrashLooseFilesResult>;
  revealDatabase: () => Promise<boolean>;
  revealDocument: (docId: number) => Promise<boolean>;
  openArchiveFolder?: (docId: number) => Promise<boolean>;
  openDocumentWindow: (docId: number, page?: number) => Promise<void>;
  openNativePdfWindow: (docId: number, page?: number) => Promise<void>;
  pickImportPdfs: () => Promise<import("./api").ImportBatchResult | null>;
  importPaths?: (paths: string[]) => Promise<import("./api").ImportBatchResult>;
}

interface Window {
  healthVault?: HealthVaultDesktopApi;
}
