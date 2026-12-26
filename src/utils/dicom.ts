import { Decoder as JpegLosslessDecoder } from "jpeg-lossless-decoder-js";

export interface DicomImage {
  width: number;
  height: number;
  bitsAllocated: number;
  bitsStored: number;
  pixelRepresentation: number;
  photometric: string;
  samplesPerPixel: number;
  rescaleSlope: number;
  rescaleIntercept: number;
  windowCenter: number;
  windowWidth: number;
  minPixel: number;
  maxPixel: number;
  modality: string;
  seriesDescription: string;
  studyDescription: string;
  instanceNumber: number | null;
  pixelData: Uint8Array | Uint16Array | Int16Array;
}

const LONG_EXPLICIT_VRS = new Set(["OB", "OW", "OF", "OD", "OL", "SQ", "UC", "UR", "UT", "UN"]);
const JPEG_LOSSLESS_SYNTAXES = new Set(["1.2.840.10008.1.2.4.57", "1.2.840.10008.1.2.4.70"]);

/**
 * Extracts the first compressed image frame from DICOM encapsulated pixel data
 * starting right after the (7FE0,0010) tag header. Skips item 0 (Basic Offset Table)
 * and reassembles subsequent fragments until (FFFE,E0DD).
 */
export function extractEncapsulatedFrame(
  buffer: ArrayBuffer,
  view: DataView,
  startOffset: number
): Uint8Array {
  const chunks: Uint8Array[] = [];
  let pos = startOffset;
  let itemIndex = 0;

  while (pos + 8 <= buffer.byteLength) {
    const group = view.getUint16(pos, true);
    const elem = view.getUint16(pos + 2, true);
    const len = view.getUint32(pos + 4, true);
    pos += 8;
    if (group === 0xfffe && elem === 0xe0dd) break;
    if (group === 0xfffe && elem === 0xe000) {
      if (pos + len > buffer.byteLength) {
        throw new Error("Encapsulated DICOM fragment exceeds file length.");
      }
      if (itemIndex >= 1 && len > 0) {
        chunks.push(new Uint8Array(buffer, pos, len));
      }
      pos += len;
      itemIndex += 1;
    } else {
      break;
    }
  }

  if (chunks.length === 0) {
    throw new Error("Encapsulated DICOM contains no compressed image frame.");
  }
  if (chunks.length === 1) return chunks[0];

  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readAscii(view: DataView, offset: number, length: number): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, Math.max(0, length));
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out.trim();
}

function parseFirstNumber(raw: string, fallback: number): number {
  const part = raw.split("\\")[0]?.trim();
  if (!part) return fallback;
  const n = Number(part);
  return Number.isFinite(n) ? n : fallback;
}

function skipUndefinedSequence(
  view: DataView,
  startOffset: number,
  endOffset: number,
  isExplicitVr: boolean
): number {
  let pos = startOffset;
  let depth = 1;
  while (pos + 8 <= endOffset && depth > 0) {
    const group = view.getUint16(pos, true);
    const elem = view.getUint16(pos + 2, true);
    if (group === 0xfffe) {
      const len = view.getUint32(pos + 4, true);
      pos += 8;
      if (elem === 0xe0dd || elem === 0xe00d) {
        depth -= 1;
      } else if (elem === 0xe000) {
        if (len === 0xffffffff) {
          depth += 1;
        } else {
          pos += len;
        }
      }
      continue;
    }

    let len = 0;
    if (isExplicitVr) {
      const vr = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5));
      if (LONG_EXPLICIT_VRS.has(vr)) {
        if (pos + 12 > endOffset) break;
        len = view.getUint32(pos + 8, true);
        pos += 12;
      } else {
        len = view.getUint16(pos + 6, true);
        pos += 8;
      }
    } else {
      len = view.getUint32(pos + 4, true);
      pos += 8;
    }

    if (len === 0xffffffff) {
      depth += 1;
    } else {
      pos += len;
    }
  }
  return pos;
}

/**
 * Pure TypeScript parser for uncompressed Little-Endian DICOM files (Explicit & Implicit VR).
 * Handles 8-bit grayscale, 16-bit/12-bit unsigned/signed grayscale (e.g., X-rays, MRIs, CTs).
 */
export function parseDicom(buffer: ArrayBuffer): DicomImage {
  if (buffer.byteLength < 132) {
    throw new Error("File is too small to be a valid DICOM image.");
  }
  const view = new DataView(buffer);
  const magic = readAscii(view, 128, 4);
  if (magic !== "DICM") {
    throw new Error("Missing DICM preamble header.");
  }

  let pos = 132;
  let transferSyntax = "1.2.840.10008.1.2.1";
  let metaEnd = buffer.byteLength;

  // 1. Parse Group 0002 File Meta Information (always Explicit VR Little Endian)
  while (pos + 8 <= buffer.byteLength && pos < metaEnd) {
    const group = view.getUint16(pos, true);
    if (group !== 0x0002) break;
    const elem = view.getUint16(pos + 2, true);
    const vr = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5));
    let valOffset = pos + 8;
    let valLen = 0;
    if (LONG_EXPLICIT_VRS.has(vr)) {
      if (pos + 12 > buffer.byteLength) break;
      valLen = view.getUint32(pos + 8, true);
      valOffset = pos + 12;
    } else {
      valLen = view.getUint16(pos + 6, true);
    }
    if (valOffset + valLen > buffer.byteLength) break;

    if (elem === 0x0000 && valLen === 4) {
      const groupLen = view.getUint32(valOffset, true);
      metaEnd = valOffset + 4 + groupLen;
    } else if (elem === 0x0010) {
      transferSyntax = readAscii(view, valOffset, valLen);
    }
    pos = valOffset + valLen;
  }

  let isExplicitVr = true;
  let isJpegLossless = false;
  if (transferSyntax === "1.2.840.10008.1.2") {
    isExplicitVr = false;
  } else if (transferSyntax === "1.2.840.10008.1.2.1") {
    isExplicitVr = true;
  } else if (JPEG_LOSSLESS_SYNTAXES.has(transferSyntax)) {
    isExplicitVr = true;
    isJpegLossless = true;
  } else if (transferSyntax.startsWith("1.2.840.10008.1.2.4.")) {
    throw new Error(
      `Compressed DICOM (${transferSyntax}) is not decoded inline. Use the Previews tab to view rendered slices.`
    );
  } else {
    throw new Error(`Unsupported DICOM transfer syntax: ${transferSyntax}`);
  }

  // 2. Parse dataset tags
  let rows = 0;
  let cols = 0;
  let bitsAllocated = 8;
  let bitsStored = 8;
  let pixelRepresentation = 0;
  let samplesPerPixel = 1;
  let photometric = "MONOCHROME2";
  let rescaleSlope = 1;
  let rescaleIntercept = 0;
  let windowCenterRaw = "";
  let windowWidthRaw = "";
  let modality = "";
  let seriesDescription = "";
  let studyDescription = "";
  let instanceNumber: number | null = null;
  let pixelOffset = -1;
  let pixelLength = 0;

  while (pos + 8 <= buffer.byteLength) {
    const group = view.getUint16(pos, true);
    const elem = view.getUint16(pos + 2, true);
    let vr = "";
    let valOffset = pos + 8;
    let valLen = 0;

    if (isExplicitVr && group !== 0xfffe) {
      vr = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5));
      if (LONG_EXPLICIT_VRS.has(vr)) {
        if (pos + 12 > buffer.byteLength) break;
        valLen = view.getUint32(pos + 8, true);
        valOffset = pos + 12;
      } else {
        valLen = view.getUint16(pos + 6, true);
      }
    } else {
      valLen = view.getUint32(pos + 4, true);
      valOffset = pos + 8;
    }

    if (group === 0x7fe0 && elem === 0x0010) {
      pixelOffset = valOffset;
      pixelLength = valLen === 0xffffffff ? buffer.byteLength - valOffset : valLen;
      break;
    }

    if (valLen === 0xffffffff) {
      pos = skipUndefinedSequence(view, valOffset, buffer.byteLength, isExplicitVr);
      continue;
    }

    if (valOffset + valLen > buffer.byteLength) break;

    if (group === 0x0008) {
      if (elem === 0x0060) modality = readAscii(view, valOffset, valLen);
      else if (elem === 0x1030) studyDescription = readAscii(view, valOffset, valLen);
      else if (elem === 0x103e) seriesDescription = readAscii(view, valOffset, valLen);
    } else if (group === 0x0020 && elem === 0x0013) {
      const n = Number.parseInt(readAscii(view, valOffset, valLen), 10);
      if (Number.isInteger(n)) instanceNumber = n;
    } else if (group === 0x0028) {
      if (elem === 0x0002 && valLen >= 2) samplesPerPixel = view.getUint16(valOffset, true);
      else if (elem === 0x0004) photometric = readAscii(view, valOffset, valLen).toUpperCase();
      else if (elem === 0x0010 && valLen >= 2) rows = view.getUint16(valOffset, true);
      else if (elem === 0x0011 && valLen >= 2) cols = view.getUint16(valOffset, true);
      else if (elem === 0x0100 && valLen >= 2) bitsAllocated = view.getUint16(valOffset, true);
      else if (elem === 0x0101 && valLen >= 2) bitsStored = view.getUint16(valOffset, true);
      else if (elem === 0x0103 && valLen >= 2) pixelRepresentation = view.getUint16(valOffset, true);
      else if (elem === 0x1050) windowCenterRaw = readAscii(view, valOffset, valLen);
      else if (elem === 0x1051) windowWidthRaw = readAscii(view, valOffset, valLen);
      else if (elem === 0x1052) rescaleIntercept = parseFirstNumber(readAscii(view, valOffset, valLen), 0);
      else if (elem === 0x1053) rescaleSlope = parseFirstNumber(readAscii(view, valOffset, valLen), 1);
    }

    pos = valOffset + valLen;
  }

  if (rows <= 0 || cols <= 0 || pixelOffset < 0) {
    throw new Error("DICOM file is missing image dimensions or uncompressed pixel data.");
  }

  const pixelCount = rows * cols * Math.max(1, samplesPerPixel);
  const bytesNeeded = bitsAllocated === 16 ? pixelCount * 2 : pixelCount;

  let pixelData: Uint8Array | Uint16Array | Int16Array;
  if (isJpegLossless) {
    const frameBytes = extractEncapsulatedFrame(buffer, view, pixelOffset);
    const decoder = new JpegLosslessDecoder();
    const numBytes = bitsAllocated === 16 ? 2 : 1;
    const decoded = decoder.decode(
      frameBytes.buffer,
      frameBytes.byteOffset,
      frameBytes.byteLength,
      numBytes
    );
    if (decoded.byteLength < bytesNeeded) {
      throw new Error(
        `Decoded JPEG-Lossless DICOM buffer is truncated (expected ${bytesNeeded} bytes, got ${decoded.byteLength}).`
      );
    }
    if (bitsAllocated === 16) {
      pixelData =
        pixelRepresentation === 1
          ? new Int16Array(decoded.buffer, decoded.byteOffset, pixelCount)
          : new Uint16Array(decoded.buffer, decoded.byteOffset, pixelCount);
    } else {
      pixelData = new Uint8Array(decoded.buffer, decoded.byteOffset, pixelCount);
    }
  } else {
    const available = Math.min(pixelLength, buffer.byteLength - pixelOffset);
    if (available < bytesNeeded) {
      throw new Error(`DICOM pixel buffer is truncated (expected ${bytesNeeded} bytes, got ${available}).`);
    }
    if (bitsAllocated === 16) {
      const rawSlice = buffer.slice(pixelOffset, pixelOffset + bytesNeeded);
      pixelData = pixelRepresentation === 1 ? new Int16Array(rawSlice) : new Uint16Array(rawSlice);
    } else {
      pixelData = new Uint8Array(buffer, pixelOffset, bytesNeeded);
    }
  }

  let minRaw = Infinity;
  let maxRaw = -Infinity;
  const sampleStep = Math.max(1, Math.floor(pixelData.length / 200_000));
  for (let i = 0; i < pixelData.length; i += sampleStep) {
    const v = pixelData[i] * rescaleSlope + rescaleIntercept;
    if (v < minRaw) minRaw = v;
    if (v > maxRaw) maxRaw = v;
  }
  if (!Number.isFinite(minRaw) || !Number.isFinite(maxRaw) || maxRaw <= minRaw) {
    minRaw = 0;
    maxRaw = bitsAllocated === 16 ? 4095 : 255;
  }

  const defaultWidth = Math.max(1, maxRaw - minRaw);
  const defaultCenter = minRaw + defaultWidth / 2;

  return {
    width: cols,
    height: rows,
    bitsAllocated,
    bitsStored,
    pixelRepresentation,
    photometric,
    samplesPerPixel,
    rescaleSlope,
    rescaleIntercept,
    windowCenter: windowCenterRaw ? parseFirstNumber(windowCenterRaw, defaultCenter) : defaultCenter,
    windowWidth: windowWidthRaw ? Math.max(1, parseFirstNumber(windowWidthRaw, defaultWidth)) : defaultWidth,
    minPixel: minRaw,
    maxPixel: maxRaw,
    modality,
    seriesDescription,
    studyDescription,
    instanceNumber,
    pixelData,
  };
}

export function renderDicomToRgba(
  img: DicomImage,
  opts?: { windowCenter?: number; windowWidth?: number; invert?: boolean }
): Uint8ClampedArray {
  const wc = opts?.windowCenter ?? img.windowCenter;
  const ww = Math.max(1, opts?.windowWidth ?? img.windowWidth);
  const minVal = wc - ww / 2;
  const maxVal = wc + ww / 2;
  const span = maxVal - minVal;
  const invert = (img.photometric === "MONOCHROME1") !== Boolean(opts?.invert);
  const count = img.width * img.height;
  const out = new Uint8ClampedArray(count * 4);
  const slope = img.rescaleSlope;
  const intercept = img.rescaleIntercept;
  const pixels = img.pixelData;

  for (let i = 0; i < count; i++) {
    const val = pixels[i] * slope + intercept;
    let norm: number;
    if (val <= minVal) norm = 0;
    else if (val >= maxVal) norm = 255;
    else norm = ((val - minVal) / span) * 255;
    const gray = invert ? 255 - norm : norm;
    const idx = i * 4;
    out[idx] = gray;
    out[idx + 1] = gray;
    out[idx + 2] = gray;
    out[idx + 3] = 255;
  }
  return out;
}
