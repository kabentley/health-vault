import type {
  AiAskRequest,
  AiAskResponse,
  AiSettingsPatch,
  AiSettingsPublic,
  ArchiveManifest,
  ArchiveManifestResponse,
  BackupEntry,
  BiomarkerSummary,
  ChatMessage,
  ChatSession,
  DoctorPrepResponse,
  DocumentAiExtractResult,
  DocumentDetailResponse,
  DocumentListItem,
  DocumentMetadataPatch,
  LabRow,
  LooseFilesAudit,
  MaskPreviewResult,
  OllamaModelInfo,
  OverviewResponse,
  TimelineResponse,
  VaultIntegrityResult,
  VaultLockStatus,
  VaultMigrationResult,
  VaultPathCheck,
  VaultStatusResponse,
  VitalMetricMeta,
  VitalsSeriesResponse,
  WorkoutsResponse,
} from "./types";

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

export function getOverview(): Promise<OverviewResponse> {
  return fetchJson("/api/overview");
}

export function getBiomarkers(q = "", abnormalOnly = false): Promise<BiomarkerSummary[]> {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (abnormalOnly) params.set("abnormalOnly", "true");
  return fetchJson(`/api/labs/biomarkers?${params.toString()}`);
}

export function getLabSeries(name: string): Promise<{ canonical_name: string; rows: LabRow[] }> {
  return fetchJson(`/api/labs/series?name=${encodeURIComponent(name)}`);
}

export function getVitalMetrics(): Promise<VitalMetricMeta[]> {
  return fetchJson("/api/vitals/metrics");
}

export function getVitalSeries(metric: string, range: string): Promise<VitalsSeriesResponse> {
  return fetchJson(`/api/vitals/series?metric=${encodeURIComponent(metric)}&range=${encodeURIComponent(range)}`);
}

export function getWorkouts(activity = "", year = "", limit = 150): Promise<WorkoutsResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (activity) params.set("activity", activity);
  if (year) params.set("year", year);
  return fetchJson(`/api/workouts?${params.toString()}`);
}

export function getDocuments(
  q = "",
  category = "all",
  docType = "",
  limit = 150,
  needsOcr = false
): Promise<{
  rows: DocumentListItem[];
  docTypes: Array<{ doc_type: string; count: number }>;
  needsOcrCount: number;
}> {
  const params = new URLSearchParams({ category, limit: String(limit) });
  if (q) params.set("q", q);
  if (docType) params.set("doc_type", docType);
  if (needsOcr) params.set("needs_ocr", "true");
  return fetchJson(`/api/documents?${params.toString()}`);
}

export function getDocumentDetail(id: number): Promise<DocumentDetailResponse> {
  return fetchJson(`/api/documents/${id}`);
}

export async function saveDocumentOcr(
  id: number,
  text: string,
  pageCount?: number | null
): Promise<{
  ok: boolean;
  id: number;
  ocr_char_count: number;
  extraction_status: string;
  needs_vision_ocr: number;
  page_count: number;
}> {
  const res = await fetch(`/api/documents/${id}/ocr`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, pageCount: pageCount ?? null }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as {
    ok: boolean;
    id: number;
    ocr_char_count: number;
    extraction_status: string;
    needs_vision_ocr: number;
    page_count: number;
  };
}

export async function updateDocumentMetadata(
  id: number,
  patch: DocumentMetadataPatch
): Promise<{ ok: boolean; doc: DocumentDetailResponse["doc"] }> {
  const res = await fetch(`/api/documents/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as { ok: boolean; doc: DocumentDetailResponse["doc"] };
}

export function getVaultStatus(): Promise<VaultStatusResponse> {
  return fetchJson("/api/vault/status");
}

export function getVaultBackups(): Promise<{ backups: BackupEntry[] }> {
  return fetchJson("/api/vault/backups");
}

export async function createVaultBackup(): Promise<{ ok: boolean } & BackupEntry> {
  const res = await fetch("/api/vault/backup", { method: "POST" });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as { ok: boolean } & BackupEntry;
}

export function getAiSettings(): Promise<AiSettingsPublic> {
  return fetchJson("/api/ai/settings");
}

export async function saveAiSettings(patch: AiSettingsPatch): Promise<AiSettingsPublic> {
  const res = await fetch("/api/ai/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as AiSettingsPublic;
}

export async function listOllamaModels(baseUrl?: string): Promise<OllamaModelInfo[]> {
  const qs = baseUrl ? `?baseUrl=${encodeURIComponent(baseUrl)}` : "";
  const res = await fetchJson<{ models: OllamaModelInfo[] }>(`/api/ai/ollama-models${qs}`);
  return res.models ?? [];
}

export async function listOpenAiModels(): Promise<Array<{ id: string; created: number }>> {
  const res = await fetchJson<{ models: Array<{ id: string; created: number }> }>(
    "/api/ai/openai-models"
  );
  return res.models ?? [];
}

export async function testAiConnection(): Promise<{ ok: boolean; message: string }> {
  const res = await fetch("/api/ai/test", { method: "POST" });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as { ok: boolean; message: string };
}

export async function previewAiMask(req: AiAskRequest): Promise<MaskPreviewResult> {
  const res = await fetch("/api/ai/preview-mask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as MaskPreviewResult;
}

export async function askAi(req: AiAskRequest): Promise<AiAskResponse> {
  const res = await fetch("/api/ai/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const body = await res.text();
    let msg = body;
    try {
      const parsed = JSON.parse(body) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return (await res.json()) as AiAskResponse;
}

export async function listAiChats(): Promise<ChatSession[]> {
  const res = await fetchJson<{ sessions: ChatSession[] }>("/api/ai/chats");
  return res.sessions ?? [];
}

export async function getAiChatMessages(sessionId: number): Promise<ChatMessage[]> {
  const res = await fetchJson<{ messages: ChatMessage[] }>(`/api/ai/chats/${sessionId}/messages`);
  return res.messages ?? [];
}

export async function deleteAiChat(sessionId: number): Promise<{ ok: boolean }> {
  const res = await fetch(`/api/ai/chats/${sessionId}`, { method: "DELETE" });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return (await res.json()) as { ok: boolean };
}

export async function extractDocumentWithAi(
  id: number,
  options?: { piiMaskingEnabled?: boolean; piiStrictMode?: boolean }
): Promise<DocumentAiExtractResult> {
  const res = await fetch(`/api/documents/${id}/ai-extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options ?? {}),
  });
  if (!res.ok) {
    const body = await res.text();
    let msg = body;
    try {
      const parsed = JSON.parse(body) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return (await res.json()) as DocumentAiExtractResult;
}

export function getArchiveManifest(docId: number): Promise<ArchiveManifestResponse> {
  return fetchJson(`/api/documents/${docId}/archive/manifest`);
}

export async function extractDocumentArchive(
  docId: number,
  force = false
): Promise<ArchiveManifest> {
  const res = await fetch(`/api/documents/${docId}/archive/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ force }),
  });
  if (!res.ok) {
    const body = await res.text();
    let msg = body;
    try {
      const parsed = JSON.parse(body) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return (await res.json()) as ArchiveManifest;
}

export function archiveFileUrl(docId: number, relPath: string): string {
  return `/api/documents/${docId}/archive/file?path=${encodeURIComponent(relPath)}`;
}

export function getTimeline(category = "", q = "", limit = 350): Promise<TimelineResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (category) params.set("category", category);
  if (q) params.set("q", q);
  return fetchJson(`/api/timeline?${params.toString()}`);
}

export function getDoctorPrep(): Promise<DoctorPrepResponse> {
  return fetchJson("/api/doctor-prep");
}

export interface SyncStatusResponse {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastExitCode: number | null;
  lastOutput: string;
}

export async function triggerSync(): Promise<{ ok: boolean; started: boolean; status: SyncStatusResponse }> {
  const res = await fetch("/api/sync", { method: "POST" });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return (await res.json()) as { ok: boolean; started: boolean; status: SyncStatusResponse };
}

export function getSyncStatus(): Promise<SyncStatusResponse> {
  return fetchJson("/api/sync/status");
}

export interface ImportFileResult {
  ok?: boolean;
  filename: string;
  status: "imported" | "duplicate" | "error";
  savedPath?: string;
  sha256?: string;
  docId?: number;
  needsVisionOcr?: boolean;
  title?: string;
  category?: string;
  docType?: string;
  provider?: string | null;
  facility?: string | null;
  docDate?: string | null;
  existingDocId?: number;
  existingFilename?: string;
  error?: string;
}

export interface ImportBatchResult {
  imported: ImportFileResult[];
  duplicates: ImportFileResult[];
  errors: ImportFileResult[];
  healthImports?: import("./types").AppleHealthImportResult[];
}

export async function importPdfFile(
  file: File,
  target: "manual" | "quest" = "manual",
  encryptedMode = false
): Promise<ImportFileResult> {
  const endpoint = encryptedMode
    ? `/api/import/vault?filename=${encodeURIComponent(file.name)}`
    : `/api/import/pdf?filename=${encodeURIComponent(file.name)}&target=${target}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  const text = await res.text();
  let data: Partial<ImportFileResult> | null = null;
  try {
    data = JSON.parse(text) as Partial<ImportFileResult>;
  } catch {
    data = null;
  }
  if (!res.ok) {
    return {
      ok: false,
      filename: data?.filename || file.name,
      status: "error",
      error: data?.error || `HTTP ${res.status}: ${text || "Import failed"}`,
    };
  }
  return {
    ok: data?.status !== "error",
    filename: data?.filename || file.name,
    status: data?.status || "imported",
    savedPath: data?.savedPath,
    sha256: data?.sha256,
    docId: data?.docId,
    needsVisionOcr: data?.needsVisionOcr,
    title: data?.title,
    category: data?.category,
    docType: data?.docType,
    provider: data?.provider,
    facility: data?.facility,
    docDate: data?.docDate,
    existingDocId: data?.existingDocId,
    existingFilename: data?.existingFilename,
    error: data?.error,
  };
}

async function postJson<T>(url: string, body: unknown = {}): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: { error?: string } | null = null;
  try {
    parsed = JSON.parse(text) as { error?: string };
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new Error(parsed?.error || `HTTP ${res.status}: ${text}`);
  }
  return parsed as T;
}

export function getVaultLockStatus(): Promise<VaultLockStatus> {
  return fetchJson("/api/vault/lock-status");
}

export function checkVaultPath(filePath: string): Promise<VaultPathCheck> {
  return fetchJson(`/api/vault/check-path?path=${encodeURIComponent(filePath)}`);
}

export function openEncryptedVaultApi(params: {
  dbPath: string;
  passphrase: string;
  forceUnlock?: boolean;
  rememberPassphrase?: boolean;
}): Promise<VaultLockStatus> {
  return postJson("/api/vault/open", params);
}

export function openVaultWithSavedApi(params: {
  dbPath: string;
  forceUnlock?: boolean;
}): Promise<VaultLockStatus> {
  return postJson("/api/vault/open-saved", params);
}

export function openPlaintextVaultApi(dbPath: string): Promise<VaultLockStatus> {
  return postJson("/api/vault/open-plaintext", { dbPath });
}

export function createEncryptedVaultApi(params: {
  dbPath: string;
  passphrase: string;
  rememberPassphrase?: boolean;
}): Promise<VaultLockStatus> {
  return postJson("/api/vault/create", params);
}

export function migrateVaultApi(params: {
  sourceDbPath: string;
  targetDbPath: string;
  passphrase: string;
  rememberPassphrase?: boolean;
}): Promise<VaultMigrationResult> {
  return postJson("/api/vault/migrate", params);
}

export function lockVaultApi(): Promise<{ ok: boolean } & VaultLockStatus> {
  return postJson("/api/vault/lock", {});
}

export function forgetSavedPassphraseApi(dbPath: string): Promise<VaultLockStatus> {
  return postJson("/api/vault/forget-passphrase", { dbPath });
}

export function rekeyVaultApi(params: {
  currentPassphrase: string;
  newPassphrase: string;
  rememberPassphrase?: boolean;
}): Promise<{ ok: boolean } & VaultLockStatus> {
  return postJson("/api/vault/rekey", params);
}

export function compactVaultApi(): Promise<{
  ok: boolean;
  sizeBeforeBytes: number;
  sizeAfterBytes: number;
}> {
  return postJson("/api/vault/compact", {});
}

export function verifyVaultIntegrityApi(): Promise<VaultIntegrityResult> {
  return postJson("/api/vault/verify", {});
}

export function getLooseFilesAudit(): Promise<LooseFilesAudit> {
  return fetchJson("/api/vault/loose-files-audit");
}

export async function saveBackupSettingsApi(
  secondaryBackupDir: string | null
): Promise<{ ok: boolean; secondaryBackupDir: string | null }> {
  const res = await fetch("/api/vault/backup-settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secondaryBackupDir }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as { ok: boolean; secondaryBackupDir: string | null };
}
