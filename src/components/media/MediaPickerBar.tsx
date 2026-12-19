import { useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { Camera, Loader2, Paperclip } from "lucide-react";
import { toast } from "sonner";
import { grantFilePickerGrace } from "@/auth/appLock";
import type { MediaParentModule } from "@/db/tanage-db";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { mediaUploadEngine } from "@/media/media-upload-engine";

export interface MediaPickerBarProps {
  readonly parentModule: MediaParentModule;
  readonly parentEntityId: string;
  readonly compact?: boolean;
  readonly className?: string;
}

const FILE_PICKER_ACCEPT =
  "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,application/pdf";

/**
 * Mobile-Ergonomic Media Picker Bar (iOS Safari Standalone & Samsung One UI):
 * - Separates direct Camera capture (`accept="image/*" capture="environment"`)
 *   from Photos/Files multi-picker (`multiple`, NO `capture`)
 * - Minimum 44x44px touch targets for both buttons
 */
export function MediaPickerBar({
  parentModule,
  parentEntityId,
  compact = false,
  className,
}: MediaPickerBarProps) {
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const handleFilesSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const fileList = event.currentTarget.files;
    const files = fileList ? Array.from(fileList) : [];
    // Always reset so selecting the exact same file/photo again triggers onChange
    event.currentTarget.value = "";
    if (files.length === 0 || isProcessing) return;

    setIsProcessing(true);
    haptics.tick();
    try {
      const result = await mediaUploadEngine.enqueueFilesForParent(
        parentModule,
        parentEntityId,
        files,
      );

      if (result.added.length > 0) {
        haptics.success();
        toast.success(
          result.added.length === 1
            ? `Đã đính kèm "${result.added[0]!.originalFileName}"`
            : `Đã đính kèm ${result.added.length} tệp cá nhân`,
          { duration: 2400 },
        );
      }

      for (const errMsg of result.errors) {
        haptics.warning();
        toast.error(errMsg, { duration: 5000 });
      }
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div
      data-base-ui-swipe-ignore=""
      className={cn("flex flex-wrap items-center gap-2", className)}
    >
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={(e) => void handleFilesSelected(e)}
        className="hidden"
        aria-hidden="true"
      />
      <input
        ref={fileInputRef}
        type="file"
        accept={FILE_PICKER_ACCEPT}
        multiple
        onChange={(e) => void handleFilesSelected(e)}
        className="hidden"
        aria-hidden="true"
      />

      <button
        type="button"
        disabled={isProcessing}
        onClick={() => {
          haptics.tick();
          grantFilePickerGrace();
          cameraInputRef.current?.click();
        }}
        className={cn(
          "tanage-chrome inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle font-semibold text-text-main transition-transform active:scale-95 disabled:opacity-50",
          compact ? "px-3 text-[11px]" : "flex-1 px-3.5 text-xs",
        )}
      >
        {isProcessing ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary dark:text-accent-lime" />
        ) : (
          <Camera className="h-4 w-4 text-primary dark:text-accent-lime" />
        )}
        <span>Chụp ảnh</span>
      </button>

      <button
        type="button"
        disabled={isProcessing}
        onClick={() => {
          haptics.tick();
          grantFilePickerGrace();
          fileInputRef.current?.click();
        }}
        className={cn(
          "tanage-chrome inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-2xl border border-border-glass bg-surface-subtle font-semibold text-text-main transition-transform active:scale-95 disabled:opacity-50",
          compact ? "px-3 text-[11px]" : "flex-1 px-3.5 text-xs",
        )}
      >
        <Paperclip className="h-4 w-4 text-highlight-gold" />
        <span>Chọn Ảnh / PDF</span>
      </button>
    </div>
  );
}
