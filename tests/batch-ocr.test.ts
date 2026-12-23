import { describe, expect, it, vi } from "vitest";
import { formatBatchOcrSummary, isOcrSupportedExt, runBatchOcr } from "../src/utils/batchOcr";

describe("batchOcr", () => {
  it("recognizes supported extensions", () => {
    expect(isOcrSupportedExt(".pdf")).toBe(true);
    expect(isOcrSupportedExt(".PNG")).toBe(true);
    expect(isOcrSupportedExt(".7z")).toBe(false);
  });

  it("processes PDF and image docs and saves OCR text", async () => {
    const saveOcrText = vi.fn().mockResolvedValue({});
    const terminate = vi.fn().mockResolvedValue(undefined);
    const recognize = vi.fn().mockResolvedValue({ data: { text: "Sample lab text" } });

    const res = await runBatchOcr(
      [
        { id: 1, title: "Lab.pdf", fileExt: ".pdf" },
        { id: 2, title: "Scan.png", fileExt: ".png" },
      ],
      {
        signal: new AbortController().signal,
        deps: {
          createWorker: async () => ({ recognize, terminate }),
          loadPdf: async () => ({
            numPages: 2,
            renderPageToPng: async (p) => `data:image/png;base64,page${p}`,
            destroy: async () => {},
          }),
          fetchImageBytes: async () => new Uint8Array([1, 2, 3]),
          saveOcrText,
        },
      }
    );

    expect(res.total).toBe(2);
    expect(res.processed).toBe(2);
    expect(res.succeeded).toBe(2);
    expect(res.failed).toBe(0);
    expect(saveOcrText).toHaveBeenCalledTimes(2);
    expect(saveOcrText.mock.calls[0][0]).toBe(1);
    expect(saveOcrText.mock.calls[0][1]).toContain("--- Page 1 (OCR) ---");
    expect(saveOcrText.mock.calls[0][1]).toContain("--- Page 2 (OCR) ---");
    expect(saveOcrText.mock.calls[0][2]).toBe(2);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(formatBatchOcrSummary(res)).toContain("Batch OCR complete: 2/2 processed (2 indexed).");
  });

  it("stops cleanly when aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await runBatchOcr([{ id: 1, title: "Lab.pdf", fileExt: ".pdf" }], {
      signal: controller.signal,
      deps: {
        createWorker: async () => ({
          recognize: async () => ({ data: { text: "" } }),
          terminate: async () => {},
        }),
        loadPdf: async () => ({
          numPages: 1,
          renderPageToPng: async () => "",
          destroy: async () => {},
        }),
        fetchImageBytes: async () => new Uint8Array(),
        saveOcrText: async () => {},
      },
    });
    expect(res.cancelled).toBe(true);
    expect(res.processed).toBe(0);
    expect(formatBatchOcrSummary(res)).toContain("OCR stopped");
  });
});
