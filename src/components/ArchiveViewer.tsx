import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Contrast,
  FolderOpen,
  Loader2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { archiveFileUrl, extractDocumentArchive, getArchiveManifest } from "../api";
import type { ArchiveItem, ArchiveManifest } from "../types";
import { parseDicom, renderDicomToRgba, type DicomImage } from "../utils/dicom";
import { formatBytes } from "../utils/format";

interface ArchiveViewerProps {
  docId: number;
  filename: string;
  onReportIndexed?: () => void;
}

type ViewMode = "image" | "dicom" | "pdf";

export const ArchiveViewer: React.FC<ArchiveViewerProps> = ({
  docId,
  filename,
  onReportIndexed,
}) => {
  const [manifest, setManifest] = useState<ArchiveManifest | null>(null);
  const [loading, setLoading] = useState(true);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<ViewMode>("image");
  const [selectedSeries, setSelectedSeries] = useState<string>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [fitScreen, setFitScreen] = useState(true);
  const [zoom, setZoom] = useState(1.0);
  const [invert, setInvert] = useState(false);
  const [showReport, setShowReport] = useState(true);

  // DICOM state
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [dicomLoading, setDicomLoading] = useState(false);
  const [dicomError, setDicomError] = useState<string | null>(null);
  const [dicomImg, setDicomImg] = useState<DicomImage | null>(null);
  const [windowCenter, setWindowCenter] = useState(0);
  const [windowWidth, setWindowWidth] = useState(255);

  const pickInitialMode = (m: ArchiveManifest): ViewMode => {
    if (m.counts.images > 0) return "image";
    if (m.counts.dicoms > 0) return "dicom";
    return "pdf";
  };

  const runExtract = useCallback(
    async (force: boolean) => {
      setExtracting(true);
      setError(null);
      try {
        const m = await extractDocumentArchive(docId, force);
        setManifest(m);
        setMode(pickInitialMode(m));
        setSelectedSeries("all");
        setActiveIndex(0);
        if (m.reports.length > 0) {
          onReportIndexed?.();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setExtracting(false);
        setLoading(false);
      }
    },
    [docId, onReportIndexed]
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setManifest(null);
    setDicomImg(null);
    setInvert(false);
    setFitScreen(true);
    setZoom(1.0);

    void getArchiveManifest(docId)
      .then((res) => {
        if (cancelled) return;
        if (res.extracted && res.manifest) {
          setManifest(res.manifest);
          setMode(pickInitialMode(res.manifest));
          setSelectedSeries("all");
          setActiveIndex(0);
          setLoading(false);
        } else {
          void runExtract(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [docId, runExtract]);

  const modeItems = useMemo<ArchiveItem[]>(() => {
    if (!manifest) return [];
    return manifest.items.filter((it) => it.kind === mode);
  }, [manifest, mode]);

  const seriesList = useMemo<string[]>(() => {
    const s = new Set<string>();
    for (const it of modeItems) s.add(it.series);
    return Array.from(s);
  }, [modeItems]);

  const filteredItems = useMemo<ArchiveItem[]>(() => {
    if (selectedSeries === "all") return modeItems;
    return modeItems.filter((it) => it.series === selectedSeries);
  }, [modeItems, selectedSeries]);

  const currentItem = filteredItems[activeIndex] ?? filteredItems[0] ?? null;

  useEffect(() => {
    if (activeIndex >= filteredItems.length && filteredItems.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, filteredItems.length]);

  // Load DICOM binary when viewing a DICOM item
  useEffect(() => {
    if (!currentItem || currentItem.kind !== "dicom") {
      setDicomImg(null);
      setDicomError(null);
      return;
    }
    let cancelled = false;
    setDicomLoading(true);
    setDicomError(null);

    void fetch(archiveFileUrl(docId, currentItem.relPath))
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        const parsed = parseDicom(buf);
        setDicomImg(parsed);
        setWindowCenter(parsed.windowCenter);
        setWindowWidth(parsed.windowWidth);
      })
      .catch((err) => {
        if (!cancelled) setDicomError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDicomLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [docId, currentItem]);

  // Paint DICOM canvas whenever image or W/L/invert changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dicomImg) return;
    canvas.width = dicomImg.width;
    canvas.height = dicomImg.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rgba = renderDicomToRgba(dicomImg, { windowCenter, windowWidth, invert });
    const imgData = new ImageData(new Uint8ClampedArray(rgba), dicomImg.width, dicomImg.height);
    ctx.putImageData(imgData, 0, 0);
  }, [dicomImg, windowCenter, windowWidth, invert]);

  // Keyboard navigation Left/Right
  useEffect(() => {
    if (filteredItems.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if (e.key === "ArrowLeft") {
        setActiveIndex((i) => Math.max(0, i - 1));
      } else if (e.key === "ArrowRight") {
        setActiveIndex((i) => Math.min(filteredItems.length - 1, i + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredItems.length]);

  // Track viewport dimensions so small MRI slices (e.g. 128x128) scale UP to fill Fit mode
  const hasManifest = Boolean(manifest);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !hasManifest) return;
    const updateSize = () => {
      setViewportSize({ width: el.clientWidth, height: el.clientHeight });
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasManifest]);

  const dicomFitSize = useMemo(() => {
    if (!dicomImg || viewportSize.width <= 0 || viewportSize.height <= 0) return null;
    const availW = Math.max(100, viewportSize.width - 24);
    const availH = Math.max(100, viewportSize.height - 24);
    const scale = Math.min(availW / dicomImg.width, availH / dicomImg.height);
    return {
      width: Math.max(1, Math.round(dicomImg.width * scale)),
      height: Math.max(1, Math.round(dicomImg.height * scale)),
    };
  }, [dicomImg, viewportSize]);

  // Keep active filmstrip thumbnail scrolled into view
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [activeIndex, filteredItems.length, mode, selectedSeries]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!fitScreen && zoom > 1) return;
    if (filteredItems.length <= 1 || e.ctrlKey || e.metaKey) return;
    if (Math.abs(e.deltaY) < 10) return;
    e.preventDefault();
    setActiveIndex((i) => {
      const next = i + (e.deltaY > 0 ? 1 : -1);
      return Math.max(0, Math.min(filteredItems.length - 1, next));
    });
  };

  if (loading || extracting) {
    return (
      <div className="archive-status">
        <Loader2 size={22} className="spin" color="#0f766e" />
        <div>
          <div style={{ fontWeight: 700, marginBottom: 2 }}>
            {extracting ? `Extracting ${filename}...` : "Checking extracted imaging cache..."}
          </div>
          <div style={{ fontSize: 12, color: "#64748b" }}>
            Skipping legacy CD-ROM installers and extracting X-rays, DICOMs, and reports locally
            outside Dropbox.
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: 16 }}>
        <div className="error-banner" style={{ marginBottom: 10 }}>
          Failed to extract imaging archive: {error}
        </div>
        <button className="btn btn-primary" onClick={() => void runExtract(true)}>
          <RefreshCw size={14} /> Retry Extraction
        </button>
      </div>
    );
  }

  if (!manifest || manifest.items.length === 0) {
    return (
      <div className="empty-state" style={{ padding: 36 }}>
        No viewable images, DICOMs, or reports were found inside <code>{filename}</code>.
      </div>
    );
  }

  const isElectron = Boolean(window.healthVault?.openArchiveFolder);

  return (
    <div className="archive-viewer">
      <div className="archive-toolbar">
        <div className="pdf-toolbar-group">
          {manifest.counts.images > 0 ? (
            <button
              className={`btn btn-sm ${mode === "image" ? "btn-primary" : ""}`}
              onClick={() => {
                setMode("image");
                setSelectedSeries("all");
                setActiveIndex(0);
              }}
            >
              Previews ({manifest.counts.images})
            </button>
          ) : null}
          {manifest.counts.dicoms > 0 ? (
            <button
              className={`btn btn-sm ${mode === "dicom" ? "btn-primary" : ""}`}
              onClick={() => {
                setMode("dicom");
                setSelectedSeries("all");
                setActiveIndex(0);
              }}
            >
              Full-Res DICOM ({manifest.counts.dicoms})
            </button>
          ) : null}
          {manifest.counts.pdfs > 0 ? (
            <button
              className={`btn btn-sm ${mode === "pdf" ? "btn-primary" : ""}`}
              onClick={() => {
                setMode("pdf");
                setSelectedSeries("all");
                setActiveIndex(0);
              }}
            >
              PDFs ({manifest.counts.pdfs})
            </button>
          ) : null}
        </div>

        {seriesList.length > 1 ? (
          <select
            className="select"
            style={{ padding: "3px 8px", fontSize: 12 }}
            value={selectedSeries}
            onChange={(e) => {
              setSelectedSeries(e.target.value);
              setActiveIndex(0);
            }}
          >
            <option value="all">All Series ({modeItems.length})</option>
            {seriesList.map((s) => (
              <option key={s} value={s}>
                {s} ({modeItems.filter((it) => it.series === s).length})
              </option>
            ))}
          </select>
        ) : null}

        <div className="pdf-toolbar-group">
          <button
            className="btn btn-sm"
            disabled={activeIndex <= 0}
            onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
            title="Previous image (Left Arrow / Scroll Up)"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="pdf-page-total mono">
            {filteredItems.length > 0 ? `${activeIndex + 1} / ${filteredItems.length}` : "0"}
          </span>
          <button
            className="btn btn-sm"
            disabled={activeIndex >= filteredItems.length - 1}
            onClick={() => setActiveIndex((i) => Math.min(filteredItems.length - 1, i + 1))}
            title="Next image (Right Arrow / Scroll Down)"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="pdf-toolbar-group">
          <button
            className={`btn btn-sm ${fitScreen ? "btn-primary" : ""}`}
            onClick={() => setFitScreen((v) => !v)}
          >
            Fit
          </button>
          <button
            className="btn btn-sm"
            onClick={() => {
              setFitScreen(false);
              setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
            }}
            title="Zoom out"
          >
            <ZoomOut size={13} />
          </button>
          <span className="pdf-zoom-label mono">{Math.round(zoom * 100)}%</span>
          <button
            className="btn btn-sm"
            onClick={() => {
              setFitScreen(false);
              setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
            }}
            title="Zoom in"
          >
            <ZoomIn size={13} />
          </button>
          <button
            className={`btn btn-sm ${invert ? "btn-primary" : ""}`}
            onClick={() => setInvert((v) => !v)}
            title="Invert grayscale"
          >
            <Contrast size={13} />
            Invert
          </button>
        </div>

        <div className="pdf-toolbar-group" style={{ marginLeft: "auto" }}>
          {isElectron ? (
            <button
              className="btn btn-sm"
              onClick={() => void window.healthVault?.openArchiveFolder?.(docId)}
              title={
                manifest.sourceKind === "folder"
                  ? "Open study folder in Explorer"
                  : "Open extracted folder in Explorer"
              }
            >
              <FolderOpen size={13} />
              Folder
            </button>
          ) : null}
          <button
            className="btn btn-sm"
            onClick={() => void runExtract(true)}
            title={
              manifest.sourceKind === "folder"
                ? "Rescan imaging study folder"
                : "Re-extract archive from Dropbox source"
            }
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {mode === "dicom" && dicomImg ? (
        <div className="archive-wl-bar">
          <label>
            <span>Level (Brightness):</span>
            <input
              type="range"
              min={Math.floor(dicomImg.minPixel)}
              max={Math.ceil(dicomImg.maxPixel)}
              value={windowCenter}
              onChange={(e) => setWindowCenter(Number(e.target.value))}
            />
            <span className="mono">{Math.round(windowCenter)}</span>
          </label>
          <label>
            <span>Window (Contrast):</span>
            <input
              type="range"
              min={1}
              max={Math.max(10, Math.ceil(dicomImg.maxPixel - dicomImg.minPixel) * 2)}
              value={windowWidth}
              onChange={(e) => setWindowWidth(Number(e.target.value))}
            />
            <span className="mono">{Math.round(windowWidth)}</span>
          </label>
          <button
            className="btn btn-sm"
            onClick={() => {
              setWindowCenter(dicomImg.windowCenter);
              setWindowWidth(dicomImg.windowWidth);
              setInvert(false);
            }}
          >
            Reset W/L
          </button>
        </div>
      ) : null}

      {manifest.reports.length > 0 ? (
        <div className="archive-report-card">
          <button
            type="button"
            className="archive-report-toggle"
            onClick={() => setShowReport((v) => !v)}
          >
            <span>
              <strong>Radiology Report ({manifest.reports[0].name})</strong>
            </span>
            {showReport ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {showReport ? (
            <pre className="archive-report-text">{manifest.reports[0].text}</pre>
          ) : null}
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={`archive-viewport ${!fitScreen ? "zoomed" : ""}`}
        onWheel={handleWheel}
      >
        {currentItem?.kind === "image" ? (
          <img
            src={archiveFileUrl(docId, currentItem.relPath)}
            alt={currentItem.name}
            className={fitScreen ? "archive-img fit" : "archive-img"}
            style={{
              ...(fitScreen
                ? {}
                : {
                    width: `${Math.round(zoom * 100)}%`,
                    height: `${Math.round(zoom * 100)}%`,
                    maxWidth: "none",
                    maxHeight: "none",
                    objectFit: "contain",
                  }),
              filter: invert ? "invert(1)" : "none",
            }}
          />
        ) : currentItem?.kind === "dicom" ? (
          dicomLoading ? (
            <div className="pdf-status" style={{ color: "#e2e8f0" }}>
              <Loader2 size={18} className="spin" />
              <span>Decoding full-resolution DICOM ({formatBytes(currentItem.sizeBytes)})...</span>
            </div>
          ) : dicomError ? (
            <div style={{ padding: 16, display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
              <div className="error-banner">{dicomError}</div>
              {manifest.counts.images > 0 ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setMode("image");
                    setSelectedSeries("all");
                    setActiveIndex(0);
                  }}
                >
                  Switch to Previews ({manifest.counts.images})
                </button>
              ) : null}
            </div>
          ) : (
            <div className={`archive-dicom-wrap ${!fitScreen ? "zoomed" : ""}`}>
              <canvas
                ref={canvasRef}
                className={fitScreen ? "archive-img fit" : "archive-img"}
                style={
                  fitScreen
                    ? dicomFitSize
                      ? { width: dicomFitSize.width, height: dicomFitSize.height }
                      : {}
                    : {
                        width: dicomImg
                          ? Math.round((dicomFitSize?.width ?? dicomImg.width) * zoom)
                          : undefined,
                        height: dicomImg
                          ? Math.round((dicomFitSize?.height ?? dicomImg.height) * zoom)
                          : undefined,
                        maxWidth: "none",
                        maxHeight: "none",
                      }
                }
              />
              {dicomImg && fitScreen ? (
                <div className="archive-dicom-hud mono">
                  {dicomImg.modality || "DICOM"} · {dicomImg.width}×{dicomImg.height} ·{" "}
                  {dicomImg.bitsStored}-bit · {dicomImg.seriesDescription || currentItem.series} ·
                  W/L {Math.round(windowWidth)}/{Math.round(windowCenter)}
                </div>
              ) : null}
            </div>
          )
        ) : currentItem?.kind === "pdf" ? (
          <iframe
            title={currentItem.name}
            src={archiveFileUrl(docId, currentItem.relPath)}
            style={{ width: "100%", height: "100%", border: "none", background: "#fff" }}
          />
        ) : null}
      </div>

      {filteredItems.length > 1 ? (
        <div className="archive-filmstrip">
          {filteredItems.map((it, idx) => (
            <button
              key={it.relPath}
              ref={idx === activeIndex ? activeThumbRef : undefined}
              type="button"
              className={`archive-thumb ${idx === activeIndex ? "active" : ""}`}
              onClick={() => setActiveIndex(idx)}
              title={`${it.series} / ${it.name} (${formatBytes(it.sizeBytes)})`}
            >
              <span className="mono">{idx + 1}</span>
              <span className="archive-thumb-name">{it.name}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
};
