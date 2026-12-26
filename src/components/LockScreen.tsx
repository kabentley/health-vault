import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  Loader2,
  Lock,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  checkVaultPath,
  createEncryptedVaultApi,
  forgetSavedPassphraseApi,
  migrateVaultApi,
  openEncryptedVaultApi,
  openPlaintextVaultApi,
  openVaultWithSavedApi,
} from "../api";
import type { VaultLockStatus, VaultMigrationResult, VaultPathCheck } from "../types";
import { formatBytes, formatDateTime } from "../utils/format";

interface LockScreenProps {
  initialStatus: VaultLockStatus;
  onUnlocked: (status: VaultLockStatus) => void;
}

type Mode = "unlock" | "migrate";

function scorePassphrase(pw: string): { label: string; color: string; width: string } {
  if (!pw) return { label: "", color: "#e2e8f0", width: "0%" };
  let score = 0;
  if (pw.length >= 8) score += 1;
  if (pw.length >= 14) score += 1;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score += 1;
  if (/\d/.test(pw) || /[^A-Za-z0-9]/.test(pw)) score += 1;
  if (score <= 1) return { label: "Weak", color: "#dc2626", width: "25%" };
  if (score === 2) return { label: "Fair", color: "#d97706", width: "50%" };
  if (score === 3) return { label: "Good", color: "#0284c7", width: "75%" };
  return { label: "Strong", color: "#059669", width: "100%" };
}

export const LockScreen: React.FC<LockScreenProps> = ({ initialStatus, onUnlocked }) => {
  const [mode, setMode] = useState<Mode>(
    initialStatus.legacyPlaintextPath && !initialStatus.hasSavedPassphrase ? "migrate" : "unlock"
  );
  const [vaultPath, setVaultPath] = useState(
    initialStatus.dbPath !== initialStatus.legacyPlaintextPath
      ? initialStatus.dbPath
      : initialStatus.defaultVaultPath
  );
  const [sourceDbPath, setSourceDbPath] = useState(
    initialStatus.legacyPlaintextPath || initialStatus.dbPath
  );
  const [targetDbPath, setTargetDbPath] = useState(initialStatus.defaultVaultPath);
  const [pathCheck, setPathCheck] = useState<VaultPathCheck | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [forceUnlock, setForceUnlock] = useState(false);
  const [rememberOnPc, setRememberOnPc] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [migrationResult, setMigrationResult] = useState<VaultMigrationResult | null>(null);

  useEffect(() => {
    document.title = "HealthVault — Unlock";
  }, []);

  useEffect(() => {
    const activePath = mode === "migrate" ? targetDbPath.trim() : vaultPath.trim();
    if (!activePath) {
      setPathCheck(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void checkVaultPath(activePath)
        .then((res) => {
          if (!cancelled) {
            setPathCheck(res);
            if (mode === "unlock" && res.hasSavedPassphrase) {
              setRememberOnPc(true);
            }
          }
        })
        .catch(() => {
          if (!cancelled) setPathCheck(null);
        });
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [mode, vaultPath, targetDbPath]);

  const isExisting = Boolean(pathCheck?.exists && (pathCheck?.fileSizeBytes ?? 0) > 0);
  const isExistingPlaintext = Boolean(isExisting && pathCheck?.isPlaintext);
  const strength = scorePassphrase(passphrase);

  const handleBrowse = async (which: "vault" | "source" | "target") => {
    if (!window.healthVault?.pickVaultPath) return;
    const picked = await window.healthVault.pickVaultPath(which === "target" ? "create" : "open");
    if (!picked) return;
    setError(null);
    if (which === "vault") setVaultPath(picked);
    else if (which === "source") setSourceDbPath(picked);
    else setTargetDbPath(picked);
  };

  const handleUnlockOrCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = vaultPath.trim();
    if (!trimmed) {
      setError("Choose a vault database path.");
      return;
    }
    if (isExistingPlaintext) {
      setBusy(true);
      try {
        const st = await openPlaintextVaultApi(trimmed);
        onUnlocked(st);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (passphrase.length < 4) {
      setError("Passphrase must be at least 4 characters.");
      return;
    }
    if (!isExisting && passphrase !== confirmPassphrase) {
      setError("Passphrases do not match.");
      return;
    }
    setBusy(true);
    try {
      const status = isExisting
        ? await openEncryptedVaultApi({
            dbPath: trimmed,
            passphrase,
            forceUnlock,
            rememberPassphrase: pathCheck?.canRememberPassphrase ? rememberOnPc : undefined,
          })
        : await createEncryptedVaultApi({
            dbPath: trimmed,
            passphrase,
            rememberPassphrase: pathCheck?.canRememberPassphrase ? rememberOnPc : undefined,
          });
      onUnlocked(status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockSaved = async () => {
    setError(null);
    setBusy(true);
    try {
      const status = await openVaultWithSavedApi({ dbPath: vaultPath.trim(), forceUnlock });
      onUnlocked(status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgetSaved = async () => {
    setError(null);
    await forgetSavedPassphraseApi(vaultPath.trim());
    setRememberOnPc(false);
    setPathCheck((prev) => (prev ? { ...prev, hasSavedPassphrase: false } : prev));
  };

  const handleMigrate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!sourceDbPath.trim() || !targetDbPath.trim()) {
      setError("Specify both source plaintext health.db and destination encrypted vault path.");
      return;
    }
    if (passphrase.length < 4) {
      setError("Passphrase must be at least 4 characters.");
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError("Passphrases do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await migrateVaultApi({
        sourceDbPath: sourceDbPath.trim(),
        targetDbPath: targetDbPath.trim(),
        passphrase,
        rememberPassphrase: pathCheck?.canRememberPassphrase ? rememberOnPc : undefined,
      });
      setMigrationResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleContinueLegacy = async () => {
    if (!initialStatus.legacyPlaintextPath) return;
    setError(null);
    setBusy(true);
    try {
      const status = await openPlaintextVaultApi(initialStatus.legacyPlaintextPath);
      onUnlocked(status);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lock-backdrop">
      <div className="lock-card">
        <div className="lock-header">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div className="lock-icon-box">
              <Lock size={22} />
            </div>
            <div>
              <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: "#fff" }}>
                HealthVault
              </h1>
              <div style={{ fontSize: 12, color: "#94a3b8" }}>
                Encrypted SQLite Medical Archive &amp; AI Analyst
              </div>
            </div>
          </div>

          <div className="lock-pills">
            <span>
              <ShieldCheck size={13} color="#2dd4bf" /> AES-256 SQLCipher 4
            </span>
            <span>
              <HardDrive size={13} color="#38bdf8" /> Dropbox-Safe DB
            </span>
            <span>
              <Sparkles size={13} color="#fbbf24" /> Local PHI Masking
            </span>
          </div>
        </div>

        <div className="lock-tabs">
          <button
            type="button"
            className={`lock-tab ${mode === "unlock" ? "active" : ""}`}
            onClick={() => {
              setMode("unlock");
              setError(null);
            }}
          >
            Unlock / Create Vault
          </button>
          <button
            type="button"
            className={`lock-tab ${mode === "migrate" ? "active" : ""}`}
            onClick={() => {
              setMode("migrate");
              setError(null);
            }}
          >
            Migrate Plaintext health.db
          </button>
        </div>

        {migrationResult ? (
          <div className="lock-body">
            <div className="success-banner" style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
              <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong>Encrypted vault created &amp; SHA-256 verified!</strong>
                <div style={{ fontSize: 12, marginTop: 6, lineHeight: 1.5 }}>
                  <div>
                    Vault file: <code className="mono">{migrationResult.targetDbPath}</code> (
                    {formatBytes(migrationResult.sizeBytes)})
                  </div>
                  <div>
                    Documents copied: <strong>{migrationResult.totalDocs}</strong> · Encrypted file
                    BLOBs: <strong>{migrationResult.blobsStored}</strong> · Verified SHA-256:{" "}
                    <strong>{migrationResult.blobsVerified}</strong>
                  </div>
                  {migrationResult.companionBlobsStored > 0 ? (
                    <div>
                      Companion imaging study folders packed &amp; encrypted:{" "}
                      <strong>{migrationResult.companionBlobsStored}</strong>
                    </div>
                  ) : null}
                  {migrationResult.missingSourceFiles.length > 0 ? (
                    <div style={{ color: "#b45309", marginTop: 4 }}>
                      Missing loose files skipped: {migrationResult.missingSourceFiles.length}
                    </div>
                  ) : null}
                  {migrationResult.hashMismatches.length > 0 ? (
                    <div style={{ color: "#b45309", marginTop: 4 }}>
                      Checksum differences noted: {migrationResult.hashMismatches.length}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <p style={{ fontSize: 12, color: "#475569", margin: "12px 0" }}>
              None of your original loose files or plaintext <code>health.db</code> were deleted or
              modified. Verify everything looks right inside the encrypted vault before cleaning up
              old files.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%", justifyContent: "center", padding: "10px 14px" }}
              onClick={() => onUnlocked(migrationResult.lockStatus)}
            >
              Open Encrypted HealthVault
            </button>
          </div>
        ) : mode === "unlock" ? (
          <form className="lock-body" onSubmit={(e) => void handleUnlockOrCreate(e)}>
            <div className="lock-field">
              <div className="lock-field-header">
                <label>Vault Database Path</label>
                {pathCheck ? (
                  <span
                    className={`badge ${
                      isExistingPlaintext
                        ? "badge-ocr"
                        : isExisting
                        ? "badge-teal"
                        : "badge-fhir"
                    }`}
                  >
                    <Database size={11} style={{ marginRight: 4 }} />
                    {isExistingPlaintext
                      ? `Plaintext (${formatBytes(pathCheck.fileSizeBytes)})`
                      : isExisting
                      ? `Encrypted (${formatBytes(pathCheck.fileSizeBytes)})`
                      : "New Encrypted Vault"}
                  </span>
                ) : null}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  value={vaultPath}
                  onChange={(e) => {
                    setVaultPath(e.target.value);
                    setError(null);
                  }}
                />
                {window.healthVault?.pickVaultPath ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleBrowse("vault")}
                  >
                    <FolderOpen size={14} />
                    Browse
                  </button>
                ) : null}
              </div>
            </div>

            {isExisting && pathCheck?.lockInfo ? (
              <div className="error-banner" style={{ background: "#fffbeb", borderColor: "#fcd34d", color: "#78350f" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div style={{ fontSize: 12 }}>
                    <div>
                      Vault appears open on <strong>{pathCheck.lockInfo.hostname}</strong> (PID{" "}
                      {pathCheck.lockInfo.pid}) since {formatDateTime(pathCheck.lockInfo.openedAt)}.
                    </div>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 6 }}>
                      <input
                        type="checkbox"
                        checked={forceUnlock}
                        onChange={(e) => setForceUnlock(e.target.checked)}
                      />
                      Force take over lock (use only if no other HealthVault window is open)
                    </label>
                  </div>
                </div>
              </div>
            ) : null}

            {!isExistingPlaintext ? (
              <>
                {isExisting && pathCheck?.hasSavedPassphrase ? (
                  <div className="lock-saved-box">
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ flex: 1, justifyContent: "center" }}
                      disabled={busy}
                      onClick={() => void handleUnlockSaved()}
                    >
                      {busy ? <Loader2 size={14} className="spin" /> : <Lock size={14} />}
                      Unlock with Saved Passphrase (DPAPI)
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void handleForgetSaved()}
                    >
                      Forget
                    </button>
                  </div>
                ) : null}

                <div className="lock-field">
                  <label>{isExisting ? "Passphrase" : "Choose Passphrase"}</label>
                  <div style={{ position: "relative", display: "flex" }}>
                    <input
                      type={showPassphrase ? "text" : "password"}
                      className="input"
                      style={{ width: "100%", paddingRight: 38 }}
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      placeholder={
                        isExisting ? "Enter vault passphrase" : "Create a strong passphrase"
                      }
                      autoFocus={!pathCheck?.hasSavedPassphrase}
                    />
                    <button
                      type="button"
                      className="lock-eye-btn"
                      onClick={() => setShowPassphrase((v) => !v)}
                      title={showPassphrase ? "Hide passphrase" : "Show passphrase"}
                    >
                      {showPassphrase ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                  {!isExisting && passphrase ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                      <div style={{ flex: 1, height: 4, borderRadius: 99, background: "#e2e8f0", overflow: "hidden" }}>
                        <div style={{ width: strength.width, height: "100%", background: strength.color, transition: "width 0.15s" }} />
                      </div>
                      <span style={{ fontSize: 11, fontWeight: 600, color: strength.color }}>
                        {strength.label}
                      </span>
                    </div>
                  ) : null}
                </div>

                {!isExisting ? (
                  <div className="lock-field">
                    <label>Confirm Passphrase</label>
                    <input
                      type={showPassphrase ? "text" : "password"}
                      className="input"
                      value={confirmPassphrase}
                      onChange={(e) => setConfirmPassphrase(e.target.value)}
                      placeholder="Re-enter passphrase"
                    />
                  </div>
                ) : null}

                {pathCheck?.canRememberPassphrase ? (
                  <label className="lock-remember">
                    <input
                      type="checkbox"
                      checked={rememberOnPc}
                      onChange={(e) => setRememberOnPc(e.target.checked)}
                    />
                    Remember passphrase on this PC (OS-encrypted via Windows DPAPI, never stored in Dropbox)
                  </label>
                ) : null}
              </>
            ) : null}

            {error ? <div className="error-banner">{error}</div> : null}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: "100%", justifyContent: "center", padding: "10px 14px" }}
              disabled={busy}
            >
              {busy ? <Loader2 size={14} className="spin" /> : <Lock size={14} />}
              {isExistingPlaintext
                ? "Open Unencrypted Database"
                : isExisting
                ? "Unlock Encrypted Vault"
                : "Create Encrypted Vault"}
            </button>

            {initialStatus.legacyPlaintextPath ? (
              <div className="lock-footer-row">
                <button
                  type="button"
                  className="tl-more-btn"
                  style={{ paddingLeft: 0 }}
                  onClick={() => void handleContinueLegacy()}
                >
                  Continue in legacy unencrypted mode
                </button>
              </div>
            ) : null}
          </form>
        ) : (
          <form className="lock-body" onSubmit={(e) => void handleMigrate(e)}>
            <div className="summary-callout" style={{ fontSize: 12 }}>
              <strong>Safe one-click migration:</strong> Copies all records, PDFs, imaging
              archives, and unpacked study folders (like <code>Spine MRI Nov 2019</code>) into a
              single AES-256 SQLCipher 4 file and verifies every SHA-256 checksum.{" "}
              <strong>No existing files are modified or deleted.</strong>
            </div>

            <div className="lock-field">
              <label>Source Plaintext Database</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  value={sourceDbPath}
                  onChange={(e) => setSourceDbPath(e.target.value)}
                />
                {window.healthVault?.pickVaultPath ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleBrowse("source")}
                  >
                    <FolderOpen size={14} />
                    Browse
                  </button>
                ) : null}
              </div>
            </div>

            <div className="lock-field">
              <label>New Encrypted Vault Path</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  value={targetDbPath}
                  onChange={(e) => setTargetDbPath(e.target.value)}
                />
                {window.healthVault?.pickVaultPath ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleBrowse("target")}
                  >
                    <FolderOpen size={14} />
                    Browse
                  </button>
                ) : null}
              </div>
            </div>

            <div className="lock-field">
              <label>Choose Encryption Passphrase</label>
              <div style={{ position: "relative", display: "flex" }}>
                <input
                  type={showPassphrase ? "text" : "password"}
                  className="input"
                  style={{ width: "100%", paddingRight: 38 }}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="Strong passphrase (remember to save it in your password manager)"
                />
                <button
                  type="button"
                  className="lock-eye-btn"
                  onClick={() => setShowPassphrase((v) => !v)}
                >
                  {showPassphrase ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              {passphrase ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                  <div style={{ flex: 1, height: 4, borderRadius: 99, background: "#e2e8f0", overflow: "hidden" }}>
                    <div style={{ width: strength.width, height: "100%", background: strength.color, transition: "width 0.15s" }} />
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 600, color: strength.color }}>
                    {strength.label}
                  </span>
                </div>
              ) : null}
            </div>

            <div className="lock-field">
              <label>Confirm Passphrase</label>
              <input
                type={showPassphrase ? "text" : "password"}
                className="input"
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
                placeholder="Re-enter passphrase"
              />
            </div>

            {pathCheck?.canRememberPassphrase ? (
              <label className="lock-remember">
                <input
                  type="checkbox"
                  checked={rememberOnPc}
                  onChange={(e) => setRememberOnPc(e.target.checked)}
                />
                Remember passphrase on this PC (OS-encrypted via Windows DPAPI)
              </label>
            ) : null}

            {error ? <div className="error-banner">{error}</div> : null}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: "100%", justifyContent: "center", padding: "10px 14px" }}
              disabled={busy}
            >
              {busy ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
              {busy ? "Encrypting & Packing All Documents (~15–30s)..." : "Migrate & Encrypt Vault"}
            </button>

            {initialStatus.legacyPlaintextPath ? (
              <div className="lock-footer-row">
                <button
                  type="button"
                  className="tl-more-btn"
                  style={{ paddingLeft: 0 }}
                  onClick={() => void handleContinueLegacy()}
                >
                  Skip for now — open legacy unencrypted health.db
                </button>
              </div>
            ) : null}
          </form>
        )}
      </div>
    </div>
  );
};
