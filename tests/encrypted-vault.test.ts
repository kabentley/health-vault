import AdmZip from "adm-zip";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { configureAiSettingsStore } from "../server/aiSettings";
import {
  cleanupEphemeralImaging,
  extractArchiveForDocument,
  getEphemeralImagingRoot,
  hasCompanionImagingForDoc,
  resolveArchiveFilePath,
} from "../server/archiveExtractor";
import {
  closeVault,
  createEncryptedVault,
  HEALTH_VAULT_SCHEMA_SQL,
  InvalidPassphraseError,
  isPlaintextSqliteFile,
  isVaultEncrypted,
  openEncryptedVault,
  rekeyVault,
  VaultLockedByOtherProcessError,
  withWriteDb,
} from "../server/db";
import { importFileIntoEncryptedVault } from "../server/importVault";
import {
  forgetSavedPassphrase,
  getSavedPassphrase,
  hasSavedPassphrase,
  savePassphrase,
} from "../server/passphraseStore";
import { exportVaultDocumentsAsZip, verifyVaultIntegrity } from "../server/vaultExport";
import { migratePlaintextToEncrypted } from "../server/vaultMigration";

const tempDirs: string[] = [];

afterEach(() => {
  closeVault();
  cleanupEphemeralImaging();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("SQLCipher 4 encrypted HealthVault", () => {
  it("encrypts database bytes, enforces passphrase, handles lockfiles, and rekeys", () => {
    const tmp = makeTempDir("hv-enc-");
    const dbPath = path.join(tmp, "health-vault.db");

    createEncryptedVault(dbPath, "super-secret-pass");
    expect(isVaultEncrypted()).toBe(true);
    expect(isPlaintextSqliteFile(dbPath)).toBe(false);

    withWriteDb((db) => {
      db.prepare(
        `INSERT INTO documents (
          sha256, source_path, source_origin, filename, file_ext, file_size,
          category, doc_type, title, ingested_at
        ) VALUES ('aabbccdd', '', 'vault_import', 'secret-lab.pdf', '.pdf', 42, 'clinical', 'lab', 'TOP_SECRET_MARKER_XYZ', '2026-01-01')`
      ).run();
    });
    closeVault();

    const rawBytes = fs.readFileSync(dbPath);
    expect(rawBytes.subarray(0, 16).toString("ascii")).not.toBe("SQLite format 3\0");
    expect(rawBytes.includes(Buffer.from("TOP_SECRET_MARKER_XYZ"))).toBe(false);

    expect(() => openEncryptedVault(dbPath, "wrong-pass")).toThrow(InvalidPassphraseError);

    openEncryptedVault(dbPath, "super-secret-pass");
    // Lockfile blocks a second opener unless forceUnlock is true
    expect(() => openEncryptedVault(dbPath, "super-secret-pass")).toThrow(
      VaultLockedByOtherProcessError
    );

    rekeyVault("new-stronger-pass");
    closeVault();

    expect(() => openEncryptedVault(dbPath, "super-secret-pass")).toThrow(InvalidPassphraseError);
    openEncryptedVault(dbPath, "new-stronger-pass");
    expect(isVaultEncrypted()).toBe(true);
  });

  it("migrates plaintext DB + PDF + companion imaging folder, verifies SHA-256, and wipes temp on lock", async () => {
    const tmp = makeTempDir("hv-mig-");
    const looseDir = path.join(tmp, "loose");
    const studyDir = path.join(looseDir, "Spine Study 2019");
    fs.mkdirSync(path.join(studyDir, "data", "images"), { recursive: true });
    fs.mkdirSync(path.join(studyDir, "data", "VIEWER"), { recursive: true });

    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const pdfPath = path.join(looseDir, "lab.pdf");
    fs.writeFileSync(pdfPath, pdfBytes);
    const pdfSha = crypto.createHash("sha256").update(pdfBytes).digest("hex");

    const docxBytes = Buffer.from("PK\x03\x04fake-docx");
    const docxPath = path.join(studyDir, "Study Result.docx");
    fs.writeFileSync(docxPath, docxBytes);
    const docxSha = crypto.createHash("sha256").update(docxBytes).digest("hex");

    fs.writeFileSync(path.join(studyDir, "DICOMDIR"), "DICM");
    fs.writeFileSync(
      path.join(studyDir, "data", "images", "EXP0000.jpg"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    );
    fs.writeFileSync(path.join(studyDir, "data", "VIEWER", "installer.exe"), "MZ");

    // Build synthetic plaintext source DB
    const srcDbPath = path.join(tmp, "health.db");
    const srcDb = new Database(srcDbPath);
    srcDb.exec(HEALTH_VAULT_SCHEMA_SQL);
    srcDb
      .prepare(
        `INSERT INTO documents (
          id, sha256, source_path, source_origin, filename, file_ext, file_size,
          category, doc_type, doc_date, title, ingested_at
        ) VALUES (1, ?, ?, 'dropbox', 'lab.pdf', '.pdf', ?, 'clinical', 'lab', '2025-01-01', 'Sample Lab', '2025-01-01')`
      )
      .run(pdfSha, pdfPath, pdfBytes.length);
    srcDb
      .prepare(
        `INSERT INTO documents (
          id, sha256, source_path, source_origin, filename, file_ext, file_size,
          category, doc_type, doc_date, title, ingested_at
        ) VALUES (2, ?, ?, 'dropbox', 'Study Result.docx', '.docx', ?, 'clinical', 'imaging', '2019-11-25', 'Spine Study', '2025-01-01')`
      )
      .run(docxSha, docxPath, docxBytes.length);
    srcDb.close();

    const targetVaultPath = path.join(tmp, "health-vault.db");
    const res = await migratePlaintextToEncrypted({
      sourceDbPath: srcDbPath,
      targetDbPath: targetVaultPath,
      passphrase: "migrate-password",
    });

    expect(res.ok).toBe(true);
    expect(res.totalDocs).toBe(2);
    expect(res.blobsStored).toBe(2);
    expect(res.blobsVerified).toBe(2);
    expect(res.companionBlobsStored).toBe(1);
    expect(res.missingSourceFiles).toHaveLength(0);
    expect(res.hashMismatches).toHaveLength(0);

    // Original loose files remain untouched
    expect(fs.existsSync(pdfPath)).toBe(true);
    expect(fs.existsSync(srcDbPath)).toBe(true);

    // Companion imaging works from encrypted DB BLOB via ephemeral extraction
    expect(hasCompanionImagingForDoc(2, ".docx", "")).toBe(true);
    const manifest = await extractArchiveForDocument(2);
    expect(manifest.counts.images).toBe(1);
    expect(manifest.items[0].name).toBe("EXP0000.jpg");
    const resolvedImg = resolveArchiveFilePath(2, manifest.items[0].relPath);
    expect(fs.existsSync(resolvedImg.fullPath)).toBe(true);

    // Export all documents as decrypted ZIP
    const zipPath = path.join(tmp, "export.zip");
    const zipRes = exportVaultDocumentsAsZip(zipPath);
    expect(zipRes.filesExported).toBe(2);
    expect(zipRes.companionArchivesExported).toBe(1);
    const zip = new AdmZip(zipPath);
    expect(zip.getEntries().some((e) => e.entryName.endsWith("lab.pdf"))).toBe(true);

    // Closing vault immediately wipes ephemeral decrypted imaging folder
    const ephRoot = getEphemeralImagingRoot();
    expect(fs.existsSync(ephRoot)).toBe(true);
    closeVault();
    expect(fs.existsSync(ephRoot)).toBe(false);
  });

  it("imports files directly into document_blobs and deduplicates by SHA-256", async () => {
    const tmp = makeTempDir("hv-imp-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "import-pass");

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const r1 = await importFileIntoEncryptedVault("scan-note.png", imgBytes);
    expect(r1.status).toBe("imported");
    expect(r1.needsVisionOcr).toBe(true);

    const r2 = await importFileIntoEncryptedVault("scan-note-dup.png", imgBytes);
    expect(r2.status).toBe("duplicate");
    expect(r2.existingDocId).toBe(r1.docId);

    const check = verifyVaultIntegrity();
    expect(check.ok).toBe(true);
    expect(check.blobsVerified).toBe(1);
  });

  it("stores and forgets passphrases using the configured DPAPI protector", () => {
    const tmp = makeTempDir("hv-pw-");
    configureAiSettingsStore({
      dataDir: tmp,
      secretProtector: {
        isAvailable: () => true,
        encrypt: (p) => `ENC:${Buffer.from(p, "utf8").toString("base64")}`,
        decrypt: (e) => Buffer.from(e.replace(/^ENC:/, ""), "base64").toString("utf8"),
      },
    });
    const fakeVault = path.join(tmp, "v.db");
    expect(hasSavedPassphrase(fakeVault)).toBe(false);
    savePassphrase(fakeVault, "my-secret");
    expect(hasSavedPassphrase(fakeVault)).toBe(true);
    expect(getSavedPassphrase(fakeVault)).toBe("my-secret");
    const raw = fs.readFileSync(path.join(tmp, "saved-passphrases.json"), "utf8");
    expect(raw).not.toContain("my-secret");
    forgetSavedPassphrase(fakeVault);
    expect(hasSavedPassphrase(fakeVault)).toBe(false);
  });
});
