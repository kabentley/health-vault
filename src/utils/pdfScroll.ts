export const PAGE_GAP_PX = 14;
export const RENDER_OVERSCAN_PAGES = 2;

export interface PageSize {
  width: number;
  height: number;
}

export interface PageLayoutItem {
  page: number;
  top: number;
  width: number;
  height: number;
}

export interface PageLayoutsResult {
  items: PageLayoutItem[];
  totalHeight: number;
}

export interface VisiblePagesResult {
  activePage: number;
  renderStart: number;
  renderEnd: number;
}

export function computePageLayouts(
  numPages: number,
  defaultSize: PageSize,
  measuredSizes: ReadonlyMap<number, PageSize>,
  scale: number,
  gapPx: number = PAGE_GAP_PX
): PageLayoutsResult {
  if (numPages <= 0) {
    return { items: [], totalHeight: 0 };
  }
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const safeGap = Math.max(0, gapPx);
  const fallbackW = Math.max(100, defaultSize.width || 612);
  const fallbackH = Math.max(100, defaultSize.height || 792);

  const items: PageLayoutItem[] = new Array(numPages);
  let cursorY = 0;

  for (let page = 1; page <= numPages; page++) {
    const raw = measuredSizes.get(page);
    const width = Math.max(1, Math.round((raw?.width || fallbackW) * safeScale));
    const height = Math.max(1, Math.round((raw?.height || fallbackH) * safeScale));
    items[page - 1] = {
      page,
      top: cursorY,
      width,
      height,
    };
    cursorY += height + (page < numPages ? safeGap : 0);
  }

  return { items, totalHeight: cursorY };
}

function findFirstIndexEndingAfter(items: readonly PageLayoutItem[], y: number): number {
  let lo = 0;
  let hi = items.length - 1;
  let ans = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = items[mid];
    if (item.top + item.height > y) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

export function computeVisiblePages(
  items: readonly PageLayoutItem[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number = RENDER_OVERSCAN_PAGES
): VisiblePagesResult {
  const n = items.length;
  if (n === 0) {
    return { activePage: 1, renderStart: 1, renderEnd: 0 };
  }

  const safeTop = Math.max(0, scrollTop);
  const safeHeight = Math.max(1, viewportHeight);
  const viewBottom = safeTop + safeHeight;
  const safeOverscan = Math.max(0, Math.trunc(overscan));

  const firstIdx = findFirstIndexEndingAfter(items, safeTop);
  let lastIdx = firstIdx;
  while (lastIdx + 1 < n && items[lastIdx + 1].top < viewBottom) {
    lastIdx += 1;
  }

  const anchorY = safeTop + Math.min(safeHeight * 0.3, 180);
  const activeIdx = findFirstIndexEndingAfter(items, anchorY);

  const renderStart = Math.max(1, items[firstIdx].page - safeOverscan);
  const renderEnd = Math.min(n, items[lastIdx].page + safeOverscan);

  return {
    activePage: items[activeIdx].page,
    renderStart,
    renderEnd,
  };
}

export function getPageScrollTop(items: readonly PageLayoutItem[], pageNum: number): number {
  if (items.length === 0) return 0;
  const clamped = Math.max(1, Math.min(items.length, Math.trunc(pageNum)));
  return items[clamped - 1].top;
}
