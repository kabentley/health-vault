import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

export const { TextLayer } = pdfjsLib;

export async function loadPdfDocument(url: string): Promise<pdfjsLib.PDFDocumentProxy> {
  const task = pdfjsLib.getDocument({
    url,
    cMapUrl: "/api/pdfjs/cMapUrl/",
    cMapPacked: true,
    standardFontDataUrl: "/api/pdfjs/standardFontDataUrl/",
    wasmUrl: "/api/pdfjs/wasmUrl/",
  });
  return task.promise;
}

export async function renderPdfPageToPng(
  page: pdfjsLib.PDFPageProxy,
  scale: number
): Promise<string> {
  const vp = page.getViewport({ scale });
  const off = document.createElement("canvas");
  off.width = Math.ceil(vp.width);
  off.height = Math.ceil(vp.height);
  try {
    const ctx = off.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize 2D canvas context for PDF page rendering.");
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, off.width, off.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return off.toDataURL("image/png");
  } finally {
    off.width = 0;
    off.height = 0;
  }
}
