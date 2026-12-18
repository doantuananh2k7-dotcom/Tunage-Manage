import { sha256HexBytesSync } from "@/lib/sha256";
import {
  MAX_ATTACHMENT_BYTES,
  type MediaMimeType,
} from "../../shared/contracts";

/* ============================================================================
 * Layer 7 Cross-Device Media Processor (iOS Safari Standalone + Android Chrome)
 * - Friendly Vietnamese `.HEIC` / `.HEIF` decode fallback (checks MIME & ext)
 * - Resizes longest edge <= 1920px; prefers WebP (0.82) to preserve PNG alpha
 * - White #FFFFFF backing whenever falling back to JPEG or rendering 32px thumb
 *   so transparent PNG diagrams never turn solid black (#000000)
 * - Strict VRAM cleanup (`bitmap.close()` + `canvas.width = 0; canvas.height = 0`)
 * - PDF magic `%PDF-` + 10MB validation
 * ========================================================================== */

const MAX_IMAGE_EDGE_PX = 1920;
const MICRO_THUMB_EDGE_PX = 32;
const MAX_MICRO_THUMB_CHARS = 4096;
const PDF_MAGIC_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"

const HEIC_FRIENDLY_ERROR =
  "Thiết bị hiện tại không hỗ trợ giải mã trực tiếp định dạng ảnh .HEIC của iPhone. Vui lòng chọn ảnh JPG/PNG/WebP hoặc tài liệu PDF.";

export interface ProcessedMediaFile {
  readonly bytes: ArrayBuffer;
  readonly mimeType: MediaMimeType;
  readonly originalFileName: string;
  readonly byteSize: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly sha256Hex: string;
  readonly microThumbDataUrl: string | null;
}

function isHeicOrHeifFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  if (
    mime === "image/heic" ||
    mime === "image/heif" ||
    mime === "image/heic-sequence" ||
    mime === "image/heif-sequence"
  ) {
    return true;
  }
  return /\.hei[cf]$/i.test(file.name);
}

function isPdfFile(file: File): boolean {
  return (
    file.type.toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name)
  );
}

function isImageCandidate(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (mime.startsWith("image/")) return true;
  return /\.(jpe?g|png|webp|gif|bmp|avif|hei[cf])$/i.test(file.name);
}

function sanitizeFileName(rawName: string, targetExt: string): string {
  const cleaned = rawName
    .replace(/[\r\n\t\0]/g, " ")
    .replace(/[\\/]/g, "_")
    .trim();
  const base = cleaned.length > 0 ? cleaned : `tanage-media.${targetExt}`;
  const withoutExt = base.replace(/\.[^./\\]{1,10}$/, "");
  const normalizedBase =
    withoutExt.length > 0 ? withoutExt : `tanage-media-${Date.now()}`;
  const suffix = `.${targetExt}`;
  const maxBaseLen = Math.max(1, 180 - suffix.length);
  return `${normalizedBase.slice(0, maxBaseLen)}${suffix}`;
}

function extensionForMime(mimeType: MediaMimeType): string {
  switch (mimeType) {
    case "image/webp":
      return "webp";
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "application/pdf":
      return "pdf";
  }
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (
    typeof crypto !== "undefined" &&
    crypto.subtle &&
    typeof crypto.subtle.digest === "function"
  ) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      const view = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < view.length; i += 1) {
        hex += view[i]!.toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fallback to pure-TS FIPS 180-4 SHA-256 (e.g. insecure HTTP LAN)
    }
  }
  return sha256HexBytesSync(new Uint8Array(buffer));
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decodeImageBitmapSafe(file: File): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== "function") {
    throw new Error("Trình duyệt không hỗ trợ bộ giải mã ảnh createImageBitmap.");
  }

  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (primaryError) {
    // Some older browsers reject the options dictionary while still decoding raw file
    try {
      return await createImageBitmap(file);
    } catch {
      if (isHeicOrHeifFile(file)) {
        throw new Error(HEIC_FRIENDLY_ERROR);
      }
      if (primaryError instanceof Error && primaryError.message) {
        throw new Error(
          "Không thể giải mã tệp ảnh này. Vui lòng chọn ảnh JPG, PNG, WebP hoặc tài liệu PDF.",
        );
      }
      throw new Error(
        "Không thể giải mã tệp ảnh này. Vui lòng chọn ảnh JPG, PNG, WebP hoặc tài liệu PDF.",
      );
    }
  }
}

function buildMicroThumbDataUrl(bitmap: ImageBitmap): string | null {
  const longest = Math.max(bitmap.width, bitmap.height, 1);
  const scale = Math.min(1, MICRO_THUMB_EDGE_PX / longest);
  const thumbW = Math.max(1, Math.round(bitmap.width * scale));
  const thumbH = Math.max(1, Math.round(bitmap.height * scale));

  const thumbCanvas = document.createElement("canvas");
  thumbCanvas.width = thumbW;
  thumbCanvas.height = thumbH;

  try {
    const ctx = thumbCanvas.getContext("2d");
    if (!ctx) return null;

    // Mandatory white backing so transparent PNG diagrams never render black
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, thumbW, thumbH);
    ctx.drawImage(bitmap, 0, 0, thumbW, thumbH);

    const jpegDataUrl = thumbCanvas.toDataURL("image/jpeg", 0.55);
    if (
      jpegDataUrl.startsWith("data:image/") &&
      jpegDataUrl.length <= MAX_MICRO_THUMB_CHARS
    ) {
      return jpegDataUrl;
    }

    const lowQuality = thumbCanvas.toDataURL("image/jpeg", 0.35);
    return lowQuality.startsWith("data:image/") &&
      lowQuality.length <= MAX_MICRO_THUMB_CHARS
      ? lowQuality
      : null;
  } catch {
    return null;
  } finally {
    thumbCanvas.width = 0;
    thumbCanvas.height = 0;
  }
}

async function processPdfFile(file: File): Promise<ProcessedMediaFile> {
  if (file.size <= 0) {
    throw new Error("Tệp PDF rỗng (0 byte), không thể đính kèm.");
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      "Tệp PDF vượt quá giới hạn tối đa 10 MB. Vui lòng nén nhỏ tệp trước khi tải lên.",
    );
  }

  const bytes = await file.arrayBuffer();
  const header = new Uint8Array(bytes, 0, Math.min(5, bytes.byteLength));
  const validMagic =
    header.length === 5 &&
    PDF_MAGIC_BYTES.every((byte, idx) => header[idx] === byte);

  if (!validMagic) {
    throw new Error(
      "Tệp không có chữ ký định dạng PDF hợp lệ (%PDF-). Vui lòng kiểm tra lại tệp.",
    );
  }

  const sha256Hex = await computeSha256Hex(bytes);
  return {
    bytes,
    mimeType: "application/pdf",
    originalFileName: sanitizeFileName(file.name, "pdf"),
    byteSize: bytes.byteLength,
    width: null,
    height: null,
    sha256Hex,
    microThumbDataUrl: null,
  };
}

async function encodeImageCanvas(
  bitmap: ImageBitmap,
  targetW: number,
  targetH: number,
): Promise<{ readonly blob: Blob; readonly mimeType: MediaMimeType }> {
  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;

  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Không thể khởi tạo ngữ cảnh đồ họa 2D để nén ảnh.");
    }

    // Pass 1: Prefer WebP (0.82) — preserves alpha transparency for PNG diagrams
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const webpQualities = [0.82, 0.68, 0.52] as const;
    for (const q of webpQualities) {
      const webpBlob = await canvasToBlob(canvas, "image/webp", q);
      if (webpBlob && webpBlob.type === "image/webp") {
        if (webpBlob.size <= MAX_ATTACHMENT_BYTES) {
          return { blob: webpBlob, mimeType: "image/webp" };
        }
        // WebP supported but still > 10MB: try lower quality step
        continue;
      }
      // Browser does not support image/webp encoding — break to JPEG fallback
      break;
    }

    // Pass 2: Fallback to JPEG — MUST paint white #FFFFFF backing before drawImage
    // so transparent PNG diagrams with black strokes never turn solid black (#000000)
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    ctx.restore();

    const jpegQualities = [0.84, 0.7, 0.54] as const;
    for (const q of jpegQualities) {
      const jpegBlob = await canvasToBlob(canvas, "image/jpeg", q);
      if (jpegBlob && jpegBlob.size <= MAX_ATTACHMENT_BYTES) {
        return { blob: jpegBlob, mimeType: "image/jpeg" };
      }
    }

    throw new Error(
      "Ảnh sau khi nén vẫn vượt quá giới hạn tối đa 10 MB. Vui lòng chọn ảnh có độ phân giải thấp hơn.",
    );
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function processPickedMediaFile(
  file: File,
): Promise<ProcessedMediaFile> {
  if (isPdfFile(file)) {
    return processPdfFile(file);
  }

  if (!isImageCandidate(file)) {
    throw new Error(
      `Định dạng tệp "${file.name}" không được hỗ trợ. Chỉ chấp nhận ảnh JPG, PNG, WebP (hoặc ảnh chụp iPhone) và tài liệu PDF.`,
    );
  }

  const bitmap = await decodeImageBitmapSafe(file);

  try {
    const srcW = Math.max(1, bitmap.width);
    const srcH = Math.max(1, bitmap.height);
    const longest = Math.max(srcW, srcH);
    const scale = longest > MAX_IMAGE_EDGE_PX ? MAX_IMAGE_EDGE_PX / longest : 1;
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const [{ blob, mimeType }, microThumbDataUrl] = await Promise.all([
      encodeImageCanvas(bitmap, targetW, targetH),
      Promise.resolve(buildMicroThumbDataUrl(bitmap)),
    ]);

    const bytes = await blob.arrayBuffer();
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        "Dung lượng ảnh sau khi xử lý không hợp lệ hoặc vượt quá 10 MB.",
      );
    }

    const sha256Hex = await computeSha256Hex(bytes);
    const originalFileName = sanitizeFileName(
      file.name,
      extensionForMime(mimeType),
    );

    return {
      bytes,
      mimeType,
      originalFileName,
      byteSize: bytes.byteLength,
      width: targetW,
      height: targetH,
      sha256Hex,
      microThumbDataUrl,
    };
  } finally {
    try {
      bitmap.close();
    } catch {
      // Ignore already-closed bitmap
    }
  }
}
