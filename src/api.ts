import type {
  BiomarkerSummary,
  DoctorPrepResponse,
  DocumentDetailResponse,
  DocumentListItem,
  LabRow,
  OverviewResponse,
  TimelineResponse,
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
  limit = 150
): Promise<{ rows: DocumentListItem[]; docTypes: Array<{ doc_type: string; count: number }> }> {
  const params = new URLSearchParams({ category, limit: String(limit) });
  if (q) params.set("q", q);
  if (docType) params.set("doc_type", docType);
  return fetchJson(`/api/documents?${params.toString()}`);
}

export function getDocumentDetail(id: number): Promise<DocumentDetailResponse> {
  return fetchJson(`/api/documents/${id}`);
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
  existingDocId?: number;
  existingFilename?: string;
  error?: string;
}

export interface ImportBatchResult {
  imported: ImportFileResult[];
  duplicates: ImportFileResult[];
  errors: ImportFileResult[];
}

export async function importPdfFile(
  file: File,
  target: "manual" | "quest" = "manual"
): Promise<ImportFileResult> {
  const res = await fetch(
    `/api/import/pdf?filename=${encodeURIComponent(file.name)}&target=${target}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: file,
    }
  );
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
    existingDocId: data?.existingDocId,
    existingFilename: data?.existingFilename,
    error: data?.error,
  };
}
