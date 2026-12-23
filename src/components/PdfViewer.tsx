import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  Maximize2,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { TextLayer, loadPdfDocument } from "../utils/pdfLoader";
import {
  PAGE_GAP_PX,
  RENDER_OVERSCAN_PAGES,
  computePageLayouts,
  computeVisiblePages,
  getPageScrollTop,
  type PageSize,
} from "../utils/pdfScroll";
import {
  findMatchingPagesInIndexedText,
  findTextHighlightsOnPage,
  hasIndexedPageMarkers,
  type PdfHighlightRect,
  type PdfPageMatch,
  type PdfTextSpan,
} from "../utils/pdfSearch";

interface PdfViewerProps {
  docId: number;
  url: string;
  indexedText?: string | null;
  targetPage?: number | null;
  targetPageToken?: number;
  standalone?: boolean;
  onPageChange?: (page: number) => void;
}

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  page: number;
  width: number;
  height: number;
  scale: number;
  searchQuery: string;
  activeLocalMatchIdx: number | null;
  activeHighlightRef: React.RefObject<HTMLDivElement | null>;
  onMeasured: (page: number, width: number, height: number) => void;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(
  ({
    pdfDoc,
    page,
    width,
    height,
    scale,
    searchQuery,
    activeLocalMatchIdx,
    activeHighlightRef,
    onMeasured,
  }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const textLayerRef = useRef<HTMLDivElement | null>(null);
    const [highlights, setHighlights] = useState<PdfHighlightRect[]>([]);
    const [renderError, setRenderError] = useState<string | null>(null);

    useEffect(() => {
      let cancelled = false;
      let renderTask: pdfjsLib.RenderTask | null = null;
      let textLayer: pdfjsLib.TextLayer | null = null;

      void (async () => {
        let pdfPage: pdfjsLib.PDFPageProxy | null = null;
        try {
          pdfPage = await pdfDoc.getPage(page);
          if (cancelled) return;

          const baseVp = pdfPage.getViewport({ scale: 1 });
          onMeasured(page, baseVp.width, baseVp.height);

          const viewport = pdfPage.getViewport({ scale });
          const dpr = Math.min(window.devicePixelRatio || 1, 2);

          const canvas = canvasRef.current;
          if (!canvas) return;
          canvas.width = Math.ceil(viewport.width * dpr);
          canvas.height = Math.ceil(viewport.height * dpr);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;

          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          setRenderError(null);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, viewport.width, viewport.height);

          renderTask = pdfPage.render({ canvasContext: ctx, viewport });
          await renderTask.promise;
          if (cancelled) return;

          const layerEl = textLayerRef.current;
          if (layerEl) {
            const textContent = await pdfPage.getTextContent();
            if (cancelled) return;
            layerEl.replaceChildren();
            layerEl.style.setProperty("--scale-factor", String(scale));
            textLayer = new TextLayer({
              textContentSource: textContent,
              container: layerEl,
              viewport,
            });
            await textLayer.render();
            if (cancelled) return;
            const endOfContent = document.createElement("div");
            endOfContent.className = "endOfContent";
            layerEl.append(endOfContent);

            if (searchQuery) {
              setHighlights(
                findTextHighlightsOnPage(
                  textContent.items as PdfTextSpan[],
                  viewport.transform,
                  scale,
                  searchQuery
                )
              );
            } else {
              setHighlights([]);
            }
          }
        } catch (err) {
          if (cancelled) return;
          const name = err instanceof Error ? err.name : "";
          const msg = err instanceof Error ? err.message : String(err);
          if (
            name === "RenderingCancelledException" ||
            name === "AbortException" ||
            msg.toLowerCase().includes("cancel")
          ) {
            return;
          }
          setRenderError(msg);
        } finally {
          pdfPage?.cleanup();
        }
      })();

      return () => {
        cancelled = true;
        renderTask?.cancel();
        textLayer?.cancel();
      };
    }, [pdfDoc, page, scale, onMeasured]);

    // Update search highlights independently without re-rendering canvas
    useEffect(() => {
      if (!searchQuery) {
        setHighlights([]);
        return;
      }
      let cancelled = false;
      void (async () => {
        let pdfPage: pdfjsLib.PDFPageProxy | null = null;
        try {
          pdfPage = await pdfDoc.getPage(page);
          if (cancelled) return;
          const viewport = pdfPage.getViewport({ scale });
          const content = await pdfPage.getTextContent();
          if (cancelled) return;
          setHighlights(
            findTextHighlightsOnPage(
              content.items as PdfTextSpan[],
              viewport.transform,
              scale,
              searchQuery
            )
          );
        } catch {
          if (!cancelled) setHighlights([]);
        } finally {
          pdfPage?.cleanup();
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [pdfDoc, page, scale, searchQuery]);

    // Free GPU/RAM canvas buffer when page scrolls out of overscan window
    useEffect(() => {
      return () => {
        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      };
    }, []);

    return (
      <div
        className="pdf-page-container"
        style={{
          width,
          height,
          ["--scale-factor" as string]: String(scale),
          ["--user-unit" as string]: "1",
        }}
        onMouseDown={() => {
          textLayerRef.current?.classList.add("selecting");
        }}
      >
        <canvas ref={canvasRef} className="pdf-canvas" />
        {renderError ? (
          <div className="error-banner" style={{ position: "absolute", inset: 12 }}>
            Page {page}: {renderError}
          </div>
        ) : null}
        {highlights.length > 0 ? (
          <div className="pdf-highlights-layer" aria-hidden="true">
            {highlights.map((h, idx) => {
              const isActive =
                activeLocalMatchIdx !== null && h.matchIndex === activeLocalMatchIdx;
              const isFirstForActive =
                isActive && highlights.findIndex((x) => x.matchIndex === activeLocalMatchIdx) === idx;
              return (
                <div
                  key={`${h.matchIndex}-${idx}`}
                  ref={isFirstForActive ? activeHighlightRef : undefined}
                  className={isActive ? "pdf-highlight pdf-highlight-active" : "pdf-highlight"}
                  style={{
                    left: h.left,
                    top: h.top,
                    width: h.width,
                    height: h.height,
                  }}
                />
              );
            })}
          </div>
        ) : null}
        <div ref={textLayerRef} className="textLayer" />
      </div>
    );
  }
);

export const PdfViewer: React.FC<PdfViewerProps> = ({
  docId,
  url,
  indexedText,
  targetPage,
  targetPageToken,
  standalone = false,
  onPageChange,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeHighlightRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const targetPageRef = useRef<number | null | undefined>(targetPage);
  const livePageTextCacheRef = useRef<Map<number, string>>(new Map());
  const pageNumRef = useRef(1);
  const prevScaleRef = useRef<number | null>(null);
  const anchorPageRef = useRef<{ page: number; frac: number } | null>(null);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageNum, setPageNum] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [numPages, setNumPages] = useState(0);
  const [defaultPageSize, setDefaultPageSize] = useState<PageSize>({ width: 612, height: 792 });
  const [measuredSizes, setMeasuredSizes] = useState<Map<number, PageSize>>(() => new Map());
  const [fitWidth, setFitWidth] = useState(true);
  const [scale, setScale] = useState(1.0);
  const [containerWidth, setContainerWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const [scrollTop, setScrollTop] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [pageMatches, setPageMatches] = useState<PdfPageMatch[]>([]);
  const [searchingPdf, setSearchingPdf] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [selectedText, setSelectedText] = useState("");
  const [copiedSelection, setCopiedSelection] = useState(false);

  const handleMeasured = useCallback((page: number, width: number, height: number) => {
    setMeasuredSizes((prev) => {
      const existing = prev.get(page);
      if (
        existing &&
        Math.abs(existing.width - width) < 1 &&
        Math.abs(existing.height - height) < 1
      ) {
        return prev;
      }
      const next = new Map(prev);
      next.set(page, { width, height });
      return next;
    });
  }, []);

  useEffect(() => {
    pageNumRef.current = pageNum;
    setPageInput(String(pageNum));
    onPageChange?.(pageNum);
  }, [pageNum, onPageChange]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  // Track text selection inside any mounted PDF TextLayer
  useEffect(() => {
    const onMouseUp = () => {
      scrollContainerRef.current?.querySelectorAll(".textLayer.selecting").forEach((el) => {
        el.classList.remove("selecting");
      });
    };
    const onSelectionChange = () => {
      const container = scrollContainerRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed) {
        setSelectedText("");
        return;
      }
      const text = sel.toString();
      if (!text) {
        setSelectedText("");
        return;
      }
      const anchor = sel.anchorNode;
      const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement;
      const inTextLayer = Boolean(anchorEl?.closest(".textLayer") && container.contains(anchorEl));
      setSelectedText(inTextLayer ? text : "");
    };
    window.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  // Debounce search query
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(searchQuery.trim()), 180);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Track container width & height (debounced to prevent scrollbar jitter)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const apply = () => {
      const nextW = Math.max(0, Math.floor(el.clientWidth - 36));
      const nextH = Math.max(120, el.clientHeight);
      setContainerWidth((prev) => (Math.abs(prev - nextW) >= 4 ? nextW : prev));
      setViewportHeight((prev) => (Math.abs(prev - nextH) >= 4 ? nextH : prev));
    };
    apply();
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(apply, 140);
    });
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [loading]);

  // Load PDF document
  useEffect(() => {
    let cancelled = false;
    let loaded: pdfjsLib.PDFDocumentProxy | null = null;
    targetPageRef.current = targetPage;
    livePageTextCacheRef.current.clear();
    prevScaleRef.current = null;
    anchorPageRef.current = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setNumPages(0);
    setMeasuredSizes(new Map());
    setPageMatches([]);
    setActiveMatchIdx(0);
    setScrollTop(0);
    setPageNum(1);
    setPageInput("1");

    void (async () => {
      try {
        loaded = await loadPdfDocument(url);
        if (cancelled) {
          void loaded.destroy().catch(() => {});
          return;
        }
        const firstPage = await loaded.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        firstPage.cleanup();
        if (cancelled) {
          void loaded.destroy().catch(() => {});
          return;
        }
        setDefaultPageSize({ width: vp.width, height: vp.height });
        setMeasuredSizes(new Map([[1, { width: vp.width, height: vp.height }]]));
        setPdfDoc(loaded);
        setNumPages(loaded.numPages);
        const desired =
          targetPageRef.current && targetPageRef.current >= 1
            ? Math.min(loaded.numPages, Math.trunc(targetPageRef.current))
            : 1;
        setPageNum(desired);
        setPageInput(String(desired));
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (loaded) {
        void loaded.destroy().catch(() => {});
      }
    };
  }, [url]);

  const effectiveScale = useMemo(() => {
    if (fitWidth && containerWidth > 0 && defaultPageSize.width > 0) {
      return Math.max(0.4, Math.min(3.5, Number((containerWidth / defaultPageSize.width).toFixed(3))));
    }
    return scale;
  }, [fitWidth, containerWidth, defaultPageSize.width, scale]);

  const layouts = useMemo(
    () =>
      computePageLayouts(numPages, defaultPageSize, measuredSizes, effectiveScale, PAGE_GAP_PX),
    [numPages, defaultPageSize, measuredSizes, effectiveScale]
  );

  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;

  const visible = useMemo(
    () => computeVisiblePages(layouts.items, scrollTop, viewportHeight, RENDER_OVERSCAN_PAGES),
    [layouts.items, scrollTop, viewportHeight]
  );

  const scrollToPage = useCallback((target: number) => {
    const items = layoutsRef.current.items;
    if (items.length === 0) return;
    const clamped = Math.max(1, Math.min(items.length, Math.trunc(target)));
    const top = getPageScrollTop(items, clamped);
    setPageNum(clamped);
    setScrollTop(top);
    const sc = scrollContainerRef.current;
    if (sc) sc.scrollTop = top;
  }, []);

  // Preserve reading position when zoom / Fit-Width scale changes
  useEffect(() => {
    const prev = prevScaleRef.current;
    prevScaleRef.current = effectiveScale;
    if (prev === null || Math.abs(prev - effectiveScale) < 0.001) return;
    const anchor = anchorPageRef.current;
    const sc = scrollContainerRef.current;
    if (!sc || !anchor || layouts.items.length === 0) return;
    const item = layouts.items[Math.max(0, Math.min(layouts.items.length - 1, anchor.page - 1))];
    const nextTop = item.top + item.height * anchor.frac;
    sc.scrollTop = nextTop;
    setScrollTop(nextTop);
  }, [effectiveScale, layouts.items]);

  const captureZoomAnchor = useCallback(() => {
    const sc = scrollContainerRef.current;
    const items = layoutsRef.current.items;
    if (!sc || items.length === 0) return;
    const item = items[Math.max(0, Math.min(items.length - 1, pageNumRef.current - 1))];
    const frac = item.height > 0 ? Math.max(0, Math.min(1, (sc.scrollTop - item.top) / item.height)) : 0;
    anchorPageRef.current = { page: item.page, frac };
  }, []);

  // Native rAF-throttled scroll listener for continuous multi-page tracking
  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const sc = scrollContainerRef.current;
      if (!sc) return;
      const nextTop = sc.scrollTop;
      setScrollTop(nextTop);
      const vis = computeVisiblePages(
        layoutsRef.current.items,
        nextTop,
        sc.clientHeight,
        RENDER_OVERSCAN_PAGES
      );
      if (vis.activePage !== pageNumRef.current) {
        setPageNum(vis.activePage);
      }
    });
  }, []);

  // Jump when targetPage prop updates (e.g., AI citation or lab row click)
  const initialJumpDoneRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pdfDoc || layouts.items.length === 0) return;
    const key = `${url}:${targetPage ?? ""}:${targetPageToken ?? ""}`;
    if (targetPage && targetPage >= 1) {
      if (initialJumpDoneRef.current !== key) {
        initialJumpDoneRef.current = key;
        requestAnimationFrame(() => scrollToPage(targetPage));
      }
    }
  }, [pdfDoc, url, layouts.items.length, targetPage, targetPageToken, scrollToPage]);

  // Keyboard navigation (Arrows, PageUp/PageDown, Ctrl+F)
  useEffect(() => {
    if (!pdfDoc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (numPages <= 1 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
      ) {
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        scrollToPage(pageNumRef.current - 1);
      } else if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        scrollToPage(pageNumRef.current + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pdfDoc, numPages, scrollToPage]);

  // Build flat match occurrences list for stepping
  const allOccurrences = useMemo(() => {
    const out: Array<{ page: number; localIndex: number }> = [];
    for (const pm of pageMatches) {
      for (let i = 0; i < pm.count; i++) {
        out.push({ page: pm.page, localIndex: i });
      }
    }
    return out;
  }, [pageMatches]);

  const activeOccurrence = allOccurrences[activeMatchIdx] ?? null;

  // Compute matching pages when search query changes
  useEffect(() => {
    if (!debouncedQuery || !pdfDoc) {
      setPageMatches([]);
      setSearchingPdf(false);
      setActiveMatchIdx(0);
      return;
    }

    let cancelled = false;
    setSearchingPdf(true);

    const applyMatches = (matches: PdfPageMatch[]) => {
      if (cancelled) return;
      setPageMatches(matches);
      if (matches.length === 0) {
        setActiveMatchIdx(0);
        return;
      }
      const flat: Array<{ page: number; localIndex: number }> = [];
      for (const pm of matches) {
        for (let i = 0; i < pm.count; i++) flat.push({ page: pm.page, localIndex: i });
      }
      const cur = pageNumRef.current;
      const startIdx = Math.max(0, flat.findIndex((o) => o.page >= cur));
      setActiveMatchIdx(startIdx);
      const targetPg = flat[startIdx].page;
      if (targetPg !== cur) {
        scrollToPage(targetPg);
      }
    };

    void (async () => {
      try {
        if (hasIndexedPageMarkers(indexedText)) {
          applyMatches(findMatchingPagesInIndexedText(indexedText, debouncedQuery));
          return;
        }
        const synthesized: string[] = [];
        for (let p = 1; p <= pdfDoc.numPages; p++) {
          if (cancelled) return;
          let text = livePageTextCacheRef.current.get(p);
          if (text === undefined) {
            const pg = await pdfDoc.getPage(p);
            const tc = await pg.getTextContent();
            pg.cleanup();
            text = (tc.items as PdfTextSpan[]).map((it) => it.str || "").join(" ");
            livePageTextCacheRef.current.set(p, text);
          }
          if (text.trim()) synthesized.push(`--- Page ${p} ---\n${text}`);
        }
        applyMatches(findMatchingPagesInIndexedText(synthesized.join("\n\n"), debouncedQuery));
      } finally {
        if (!cancelled) setSearchingPdf(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, pdfDoc, indexedText, scrollToPage]);

  const handleStepMatch = useCallback(
    (delta: 1 | -1) => {
      if (allOccurrences.length === 0) return;
      const nextIdx = (activeMatchIdx + delta + allOccurrences.length) % allOccurrences.length;
      setActiveMatchIdx(nextIdx);
      const nextOcc = allOccurrences[nextIdx];
      if (nextOcc && nextOcc.page !== pageNumRef.current) {
        scrollToPage(nextOcc.page);
      }
    },
    [allOccurrences, activeMatchIdx, scrollToPage]
  );

  // Scroll active highlight into view when stepping matches
  useEffect(() => {
    if (!activeOccurrence) return;
    const raf = requestAnimationFrame(() => {
      activeHighlightRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeOccurrence, activeMatchIdx]);

  const handleCopySelection = async () => {
    if (!selectedText) return;
    try {
      await navigator.clipboard.writeText(selectedText);
      setCopiedSelection(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedSelection(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handlePopOut = () => {
    if (window.healthVault?.openDocumentWindow) {
      void window.healthVault.openDocumentWindow(docId, pageNum);
    } else {
      window.open(`/?viewerDocId=${docId}&viewerPage=${pageNum}`, "_blank", "noopener");
    }
  };

  const handleOpenPdfWindow = () => {
    if (window.healthVault?.openNativePdfWindow) {
      void window.healthVault.openNativePdfWindow(docId, pageNum);
    } else {
      window.open(`${url}#page=${pageNum}`, "_blank", "noopener");
    }
  };

  const commitPageInput = () => {
    const parsed = Number(pageInput);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= numPages) {
      scrollToPage(parsed);
    } else {
      setPageInput(String(pageNum));
    }
  };

  return (
    <div className="pdf-viewer" tabIndex={-1}>
      <div className="pdf-toolbar">
        <div className="pdf-toolbar-group">
          <button
            className="btn btn-sm"
            disabled={pageNum <= 1 || numPages === 0}
            onClick={() => scrollToPage(pageNum - 1)}
            title="Previous page (Left arrow / PageUp)"
          >
            <ChevronLeft size={14} />
          </button>
          <input
            className="pdf-page-input mono"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={commitPageInput}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitPageInput();
            }}
            aria-label="Current page number"
          />
          <span className="pdf-page-total mono">/ {numPages || "—"}</span>
          <button
            className="btn btn-sm"
            disabled={pageNum >= numPages || numPages === 0}
            onClick={() => scrollToPage(pageNum + 1)}
            title="Next page (Right arrow / PageDown)"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="pdf-toolbar-group">
          <button
            className={`btn btn-sm ${fitWidth ? "btn-primary" : ""}`}
            onClick={() => {
              captureZoomAnchor();
              setFitWidth((v) => !v);
            }}
            title="Toggle fit to width"
          >
            Fit
          </button>
          <button
            className="btn btn-sm"
            onClick={() => {
              captureZoomAnchor();
              const base = effectiveScale;
              setFitWidth(false);
              setScale(Math.max(0.5, Number((base - 0.15).toFixed(2))));
            }}
            title="Zoom out"
          >
            <ZoomOut size={14} />
          </button>
          <span className="pdf-zoom-label mono">{Math.round(effectiveScale * 100)}%</span>
          <button
            className="btn btn-sm"
            onClick={() => {
              captureZoomAnchor();
              const base = effectiveScale;
              setFitWidth(false);
              setScale(Math.min(3.5, Number((base + 0.15).toFixed(2))));
            }}
            title="Zoom in"
          >
            <ZoomIn size={14} />
          </button>
        </div>

        <div className="pdf-search-box">
          <Search size={13} color="#64748b" />
          <input
            ref={searchInputRef}
            placeholder="Find in PDF (Ctrl+F)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                handleStepMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchingPdf ? <Loader2 size={12} className="spin" /> : null}
          {debouncedQuery && !searchingPdf ? (
            <span className="pdf-match-count mono">
              {allOccurrences.length > 0 ? `${activeMatchIdx + 1}/${allOccurrences.length}` : "0"}
            </span>
          ) : null}
          {allOccurrences.length > 0 ? (
            <>
              <button
                className="pdf-icon-btn"
                onClick={() => handleStepMatch(-1)}
                title="Previous match (Shift+Enter)"
              >
                <ChevronUp size={13} />
              </button>
              <button
                className="pdf-icon-btn"
                onClick={() => handleStepMatch(1)}
                title="Next match (Enter)"
              >
                <ChevronDown size={13} />
              </button>
            </>
          ) : null}
          {searchQuery ? (
            <button
              className="pdf-icon-btn"
              onClick={() => {
                setSearchQuery("");
                setDebouncedQuery("");
              }}
              title="Clear search"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>

        <div className="pdf-toolbar-group" style={{ marginLeft: "auto" }}>
          {selectedText ? (
            <button
              className="btn btn-sm"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleCopySelection()}
              title="Copy selected PDF text"
            >
              {copiedSelection ? <Check size={13} /> : <Copy size={13} />}
              {copiedSelection ? "Copied" : "Copy"}
            </button>
          ) : null}
          {!standalone ? (
            <button
              className="btn btn-sm"
              onClick={handlePopOut}
              title="Pop out inspector window"
            >
              <Maximize2 size={13} />
            </button>
          ) : null}
          <button
            className="btn btn-sm"
            onClick={handleOpenPdfWindow}
            title="Open in native PDF window"
          >
            <ExternalLink size={13} />
          </button>
        </div>
      </div>

      <div ref={scrollContainerRef} className="pdf-viewport" onScroll={handleScroll}>
        {loading ? (
          <div className="pdf-status">
            <Loader2 size={20} className="spin" />
            <span>Loading PDF...</span>
          </div>
        ) : error ? (
          <div className="error-banner" style={{ margin: 16 }}>
            Failed to load PDF preview: {error}
          </div>
        ) : pdfDoc ? (
          <div className="pdf-pages-stack" style={{ height: layouts.totalHeight }}>
            {layouts.items.map((item) => {
              const shouldRender =
                item.page >= visible.renderStart && item.page <= visible.renderEnd;
              const activeLocal =
                activeOccurrence && activeOccurrence.page === item.page
                  ? activeOccurrence.localIndex
                  : null;
              return (
                <div
                  key={item.page}
                  className="pdf-page-slot"
                  style={{ top: item.top, height: item.height }}
                >
                  {shouldRender ? (
                    <PdfPageCanvas
                      pdfDoc={pdfDoc}
                      page={item.page}
                      width={item.width}
                      height={item.height}
                      scale={effectiveScale}
                      searchQuery={debouncedQuery}
                      activeLocalMatchIdx={activeLocal}
                      activeHighlightRef={activeHighlightRef}
                      onMeasured={handleMeasured}
                    />
                  ) : (
                    <div
                      className="pdf-page-placeholder"
                      style={{ width: item.width, height: item.height }}
                    >
                      <span className="mono">Page {item.page}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
};
