import { saveDocumentOcr } from "../api";

export const OCR_SUPPORTED_EXTS = new Set([
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".tif",
  ".tiff",
  ".bmp",
  ".webp",
]);

export function isOcrSupportedExt(ext: string): boolean {
  return OCR_SUPPORTED_EXTS.has(ext.toLowerCase());
}

export interface BatchOcrDocInput {
  id: number;
  title: string;
  fileExt: string;
}

export interface BatchOcrErrorItem {
  docId: number;
  title: string;
  message: string;
}

export interface BatchOcrProgress {
  active: boolean;
  cancelling: boolean;
  processed: number;
  total: number;
  succeeded: number;
  noText: number;
  failed: number;
  currentDocId: number | null;
  currentTitle: string;
  currentDetail: string;
  recentErrors: BatchOcrErrorItem[];
}

export interface BatchOcrResult {
  total: number;
  processed: number;
  succeeded: number;
  noText: number;
  failed: number;
  cancelled: boolean;
  errors: BatchOcrErrorItem[];
}

export interface OcrWorkerLike {
  recognize: (image: string | Uint8Array) => Promise<{ data: { text: string } }>;
  terminate: () => Promise<unknown>;
}

export interface PdfDocLike {
  numPages: number;
  renderPageToPng: (pageNum: number, scale: number) => Promise<string>;
  destroy: () => Promise<void>;
}

export interface BatchOcrDeps {
  createWorker: () => Promise<OcrWorkerLike>;
  loadPdf: (url: string) => Promise<PdfDocLike>;
  fetchImageBytes: (url: string) => Promise<Uint8Array>;
  saveOcrText: (docId: number, text: string, pageCount?: number | null) => Promise<unknown>;
}

export interface RunBatchOcrOptions {
  signal: AbortSignal;
  maxPagesPerPdf?: number;
  pdfScale?: number;
  recycleEveryPages?: number;
  onProgress?: (progress: BatchOcrProgress) => void;
  onDocSaved?: (docId: number) => void;
  deps?: BatchOcrDeps;
}

async function createDefaultDeps(): Promise<BatchOcrDeps> {
  const [{ createWorker }, { loadPdfDocument, renderPdfPageToPng }] = await Promise.all([
    import("tesseract.js"),
    import("./pdfLoader"),
  ]);

  return {
    createWorker: async () => {
      const worker = await createWorker("eng");
      return {
        recognize: (image) => worker.recognize(image as Parameters<typeof worker.recognize>[0]),
        terminate: () => worker.terminate(),
      };
    },
    loadPdf: async (url) => {
      const pdfDoc = await loadPdfDocument(url);
      return {
        numPages: pdfDoc.numPages,
        renderPageToPng: async (pageNum, scale) => {
          const page = await pdfDoc.getPage(pageNum);
          try {
            return await renderPdfPageToPng(page, scale);
          } finally {
            page.cleanup();
          }
        },
        destroy: () => pdfDoc.destroy(),
      };
    },
    fetchImageBytes: async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Failed to fetch image (HTTP ${res.status})`);
      return new Uint8Array(await res.arrayBuffer());
    },
    saveOcrText: (docId, text, pageCount) => saveDocumentOcr(docId, text, pageCount),
  };
}

export function formatBatchOcrSummary(result: BatchOcrResult): string {
  const prefix = result.cancelled ? "OCR stopped (resumable)" : "Batch OCR complete";
  const parts = [`${result.succeeded} indexed`];
  if (result.noText > 0) parts.push(`${result.noText} no text`);
  if (result.failed > 0) parts.push(`${result.failed} failed`);
  return `${prefix}: ${result.processed}/${result.total} processed (${parts.join(", ")}).`;
}

export async function runBatchOcr(
  docs: BatchOcrDocInput[],
  options: RunBatchOcrOptions
): Promise<BatchOcrResult> {
  const {
    signal,
    maxPagesPerPdf = 20,
    pdfScale = 1.8,
    recycleEveryPages = 40,
    onProgress,
    onDocSaved,
  } = options;

  const total = docs.length;
  const errors: BatchOcrErrorItem[] = [];
  let processed = 0;
  let succeeded = 0;
  let noText = 0;
  let failed = 0;
  let cancelled = false;
  let pagesSinceRecycle = 0;
  let worker: OcrWorkerLike | null = null;

  const emit = (
    active: boolean,
    currentDocId: number | null,
    currentTitle: string,
    currentDetail: string
  ) => {
    onProgress?.({
      active,
      cancelling: signal.aborted && active,
      processed,
      total,
      succeeded,
      noText,
      failed,
      currentDocId,
      currentTitle,
      currentDetail,
      recentErrors: errors.slice(-20),
    });
  };

  if (total === 0) {
    return { total: 0, processed: 0, succeeded: 0, noText: 0, failed: 0, cancelled: false, errors: [] };
  }

  const deps = options.deps ?? (await createDefaultDeps());

  const ensureWorker = async (): Promise<OcrWorkerLike> => {
    if (worker && pagesSinceRecycle >= recycleEveryPages) {
      await worker.terminate().catch(() => {});
      worker = null;
      pagesSinceRecycle = 0;
    }
    if (!worker) {
      emit(true, null, "Initializing OCR engine…", "Loading local Tesseract worker");
      worker = await deps.createWorker();
      pagesSinceRecycle = 0;
    }
    return worker;
  };

  try {
    for (const doc of docs) {
      if (signal.aborted) {
        cancelled = true;
        break;
      }

      const ext = doc.fileExt.toLowerCase();
      const fileUrl = `/api/documents/${doc.id}/file`;
      emit(true, doc.id, doc.title, "Loading document…");

      try {
        if (!isOcrSupportedExt(ext)) {
          throw new Error(`OCR is not supported for ${ext || "this"} file type.`);
        }

        if (ext === ".pdf") {
          let pdfDoc: PdfDocLike | null = null;
          try {
            pdfDoc = await deps.loadPdf(fileUrl);
            const pageCount = pdfDoc.numPages;
            const pagesToProcess = Math.min(pageCount, maxPagesPerPdf);
            const parts: string[] = [];

            for (let i = 1; i <= pagesToProcess; i++) {
              if (signal.aborted) {
                cancelled = true;
                break;
              }
              emit(true, doc.id, doc.title, `Page ${i}/${pagesToProcess}`);
              const ocrWorker = await ensureWorker();
              const pngDataUrl = await pdfDoc.renderPageToPng(i, pdfScale);
              const res = await ocrWorker.recognize(pngDataUrl);
              pagesSinceRecycle += 1;
              const text = res.data.text.trim();
              if (text) {
                parts.push(`--- Page ${i} (OCR) ---\n${text}`);
              }
            }

            if (cancelled) {
              break;
            }

            const combined = parts.join("\n\n").trim();
            await deps.saveOcrText(doc.id, combined, pageCount);
            if (combined.length > 0) {
              succeeded += 1;
            } else {
              noText += 1;
            }
            onDocSaved?.(doc.id);
          } finally {
            if (pdfDoc) {
              await pdfDoc.destroy().catch(() => {});
            }
          }
        } else {
          emit(true, doc.id, doc.title, "Recognizing image…");
          const ocrWorker = await ensureWorker();
          const imgBytes = await deps.fetchImageBytes(fileUrl);
          const res = await ocrWorker.recognize(imgBytes);
          pagesSinceRecycle += 1;
          const text = res.data.text.trim();
          await deps.saveOcrText(doc.id, text, 1);
          if (text.length > 0) {
            succeeded += 1;
          } else {
            noText += 1;
          }
          onDocSaved?.(doc.id);
        }
      } catch (err) {
        if (signal.aborted) {
          cancelled = true;
          break;
        }
        failed += 1;
        errors.push({
          docId: doc.id,
          title: doc.title,
          message: err instanceof Error ? err.message : String(err),
        });
      }

      processed += 1;
      emit(true, doc.id, doc.title, "Done");
    }
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
      worker = null;
    }
    emit(false, null, "", "");
  }

  return {
    total,
    processed,
    succeeded,
    noText,
    failed,
    cancelled,
    errors,
  };
}
