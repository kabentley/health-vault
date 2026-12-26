import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export type PdfJsAssetKind = "wasmUrl" | "cMapUrl" | "standardFontDataUrl" | "iccUrl";

const KIND_TO_SUBDIR: Record<PdfJsAssetKind, string> = {
  wasmUrl: "wasm",
  cMapUrl: "cmaps",
  standardFontDataUrl: "standard_fonts",
  iccUrl: "iccs",
};

function resolvePdfJsRoot(): string {
  try {
    const req = createRequire(import.meta.url);
    return path.dirname(req.resolve("pdfjs-dist/package.json"));
  } catch {
    return path.resolve(process.cwd(), "node_modules/pdfjs-dist");
  }
}

export function isValidPdfJsAssetKind(kind: string): kind is PdfJsAssetKind {
  return Object.prototype.hasOwnProperty.call(KIND_TO_SUBDIR, kind);
}

export async function getPdfJsAssetDirs(): Promise<{
  cmapsDir: string;
  standardFontsDir: string;
}> {
  const root = resolvePdfJsRoot();
  return {
    cmapsDir: path.join(root, "cmaps"),
    standardFontsDir: path.join(root, "standard_fonts"),
  };
}

export async function readPdfJsAsset(kind: PdfJsAssetKind, filename: string): Promise<Buffer> {
  if (!isValidPdfJsAssetKind(kind)) {
    throw new Error(`Invalid pdfjs asset kind: ${String(kind)}`);
  }
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    path.basename(filename) !== filename ||
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\")
  ) {
    throw new Error(`Invalid pdfjs asset filename: ${String(filename)}`);
  }

  const pdfjsRoot = resolvePdfJsRoot();
  const subdir = KIND_TO_SUBDIR[kind];
  const baseDir = path.resolve(pdfjsRoot, subdir);
  const targetPath = path.resolve(baseDir, filename);

  if (!targetPath.startsWith(baseDir + path.sep)) {
    throw new Error(`Blocked pdfjs asset path traversal: ${filename}`);
  }

  return fs.promises.readFile(targetPath);
}
