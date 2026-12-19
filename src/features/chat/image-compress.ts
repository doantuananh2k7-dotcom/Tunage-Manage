import { CHAT_IMAGE_MAX_BASE64_CHARS } from "../../../shared/contracts";
import type { ChatImageAttachment } from "../../../shared/contracts";

/* ============================================================================
 * Tanage TA-Bot — iOS-Safari-Safe Image Compressor (`compressImageForChat`)
 *
 * Strict Memory & Compatibility Invariants:
 * 1. Reject files > 12MB upfront before decoding.
 * 2. Scale longest edge <= 1280px, paint #FFFFFF backing (prevents black PNG alpha).
 * 3. Encode JPEG at quality 0.78; auto-drop to 0.62 if > ~500KB (~685k base64 chars).
 * 4. ALWAYS release GPU Canvas VRAM (`canvas.width = 0; canvas.height = 0;`) and
 *    revoke `URL.revokeObjectURL(objectUrl)` inside `finally` to prevent iOS Safari
 *    tab crashes under low RAM.
 * ========================================================================== */

export const MAX_CHAT_IMAGE_INPUT_BYTES = 12 * 1024 * 1024; // 12MB
export const CHAT_IMAGE_MAX_EDGE_PX = 1280;
export const CHAT_IMAGE_PRIMARY_QUALITY = 0.78;
export const CHAT_IMAGE_FALLBACK_QUALITY = 0.62;
export const CHAT_IMAGE_SOFT_BASE64_THRESHOLD = 685_000; // ~500KB binary

export interface CompressedChatImage extends ChatImageAttachment {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly approxBytes: number;
  readonly fileName: string;
}

function loadImageElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(
        new Error(
          "Không thể đọc ảnh này. Vui lòng chọn ảnh định dạng JPG, PNG hoặc WebP.",
        ),
      );
    img.src = objectUrl;
  });
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

export async function compressImageForChat(
  file: File,
): Promise<CompressedChatImage> {
  if (file.size <= 0) {
    throw new Error("Tệp ảnh rỗng, vui lòng chọn ảnh khác.");
  }
  if (file.size > MAX_CHAT_IMAGE_INPUT_BYTES) {
    throw new Error(
      "Ảnh vượt quá giới hạn tối đa 12MB. Vui lòng chọn ảnh dung lượng nhỏ hơn.",
    );
  }

  const mime = (file.type || "").toLowerCase();
  const isImageByName = /\.(jpe?g|png|webp|gif|bmp|avif|hei[cf])$/i.test(
    file.name || "",
  );
  if (mime && !mime.startsWith("image/") && !isImageByName) {
    throw new Error("Chỉ hỗ trợ tệp hình ảnh (JPG, PNG, WebP).");
  }

  const objectUrl = URL.createObjectURL(file);
  const canvas = document.createElement("canvas");
  let bitmap: ImageBitmap | null = null;

  try {
    let source: CanvasImageSource;
    let srcWidth: number;
    let srcHeight: number;

    if (typeof createImageBitmap === "function") {
      try {
        bitmap = await createImageBitmap(file, {
          imageOrientation: "from-image",
        });
      } catch {
        try {
          bitmap = await createImageBitmap(file);
        } catch {
          bitmap = null;
        }
      }
    }

    if (bitmap) {
      source = bitmap;
      srcWidth = Math.max(1, bitmap.width);
      srcHeight = Math.max(1, bitmap.height);
    } else {
      const img = await loadImageElement(objectUrl);
      source = img;
      srcWidth = Math.max(1, img.naturalWidth || img.width);
      srcHeight = Math.max(1, img.naturalHeight || img.height);
    }

    const longest = Math.max(srcWidth, srcHeight);
    const scale =
      longest > CHAT_IMAGE_MAX_EDGE_PX ? CHAT_IMAGE_MAX_EDGE_PX / longest : 1;
    let targetW = Math.max(1, Math.round(srcWidth * scale));
    let targetH = Math.max(1, Math.round(srcHeight * scale));

    const drawToJpegDataUrl = (
      width: number,
      height: number,
      quality: number,
    ): string => {
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Không thể khởi tạo bộ xử lý ảnh trên trình duyệt.");
      }
      // White backing prevents transparent PNG pixels from rendering black in JPEG
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);
      return canvas.toDataURL("image/jpeg", quality);
    };

    let dataUrl = drawToJpegDataUrl(
      targetW,
      targetH,
      CHAT_IMAGE_PRIMARY_QUALITY,
    );
    let base64Data = stripDataUrlPrefix(dataUrl);

    if (base64Data.length > CHAT_IMAGE_SOFT_BASE64_THRESHOLD) {
      dataUrl = drawToJpegDataUrl(
        targetW,
        targetH,
        CHAT_IMAGE_FALLBACK_QUALITY,
      );
      base64Data = stripDataUrlPrefix(dataUrl);
    }

    if (base64Data.length > CHAT_IMAGE_MAX_BASE64_CHARS) {
      targetW = Math.max(1, Math.round(targetW * 0.72));
      targetH = Math.max(1, Math.round(targetH * 0.72));
      dataUrl = drawToJpegDataUrl(targetW, targetH, 0.54);
      base64Data = stripDataUrlPrefix(dataUrl);
    }

    if (base64Data.length > CHAT_IMAGE_MAX_BASE64_CHARS) {
      throw new Error(
        "Ảnh sau khi nén vẫn vượt giới hạn ~1.1MB. Vui lòng cắt gọn hoặc chọn ảnh nhẹ hơn.",
      );
    }

    return {
      mimeType: "image/jpeg",
      base64Data,
      dataUrl,
      width: targetW,
      height: targetH,
      approxBytes: Math.round((base64Data.length * 3) / 4),
      fileName: file.name || "tanage-image.jpg",
    };
  } finally {
    // MANDATORY iOS Safari VRAM/RAM cleanup
    canvas.width = 0;
    canvas.height = 0;
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // Ignore already-closed bitmap
      }
    }
    URL.revokeObjectURL(objectUrl);
  }
}
