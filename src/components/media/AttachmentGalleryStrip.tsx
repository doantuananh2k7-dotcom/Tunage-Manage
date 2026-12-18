import { useState } from "react";
import { Paperclip } from "lucide-react";
import { AttachmentItemCard } from "@/components/media/AttachmentItemCard";
import { MediaLightboxModal } from "@/components/media/MediaLightboxModal";
import { MediaPickerBar } from "@/components/media/MediaPickerBar";
import type { MediaParentModule } from "@/db/tanage-db";
import { cn } from "@/lib/cn";
import { useParentAttachmentsQuery } from "@/queries/use-media-queries";
import type { HydratedMediaAttachment } from "@/queries/use-media-queries";

export interface AttachmentGalleryStripProps {
  readonly parentModule: MediaParentModule;
  readonly parentEntityId: string;
  readonly label?: string;
  readonly compact?: boolean;
  readonly className?: string;
}

/**
 * Reusable Strictly Personal Attachment Gallery Strip:
 * Combines `MediaPickerBar`, list of `AttachmentItemCard`s, and `MediaLightboxModal`
 * for any of the 6 isolated personal parent modules across all 4 pillars.
 */
export function AttachmentGalleryStrip({
  parentModule,
  parentEntityId,
  label = "Tệp đính kèm cá nhân",
  compact = false,
  className,
}: AttachmentGalleryStripProps) {
  const { data: items = [] } = useParentAttachmentsQuery(
    parentModule,
    parentEntityId,
  );
  const [previewItem, setPreviewItem] =
    useState<HydratedMediaAttachment | null>(null);

  return (
    <div
      data-base-ui-swipe-ignore=""
      className={cn(
        "space-y-2.5 rounded-2xl border border-border-glass/80 bg-canvas/45",
        compact ? "p-2.5" : "p-3",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-text-muted">
          <Paperclip
            className="h-3.5 w-3.5 text-primary dark:text-accent-lime"
            aria-hidden="true"
          />
          <span>
            {label}
            {items.length > 0 ? ` (${items.length})` : ""}
          </span>
        </span>
      </div>

      {items.length > 0 && (
        <div className="space-y-2">
          {items.map((item) => (
            <AttachmentItemCard
              key={item.record.id}
              item={item}
              onOpenPreview={setPreviewItem}
            />
          ))}
        </div>
      )}

      <MediaPickerBar
        parentModule={parentModule}
        parentEntityId={parentEntityId}
        compact={compact}
      />

      <MediaLightboxModal
        item={previewItem}
        onClose={() => setPreviewItem(null)}
      />
    </div>
  );
}
