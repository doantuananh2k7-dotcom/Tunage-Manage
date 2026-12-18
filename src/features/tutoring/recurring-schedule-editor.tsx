import { useEffect, useMemo, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { cn } from "@/lib/cn";
import { getDayOfWeekShortLabel } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { normalizeRecurringSlots } from "@/lib/tutoring-schedule";
import type {
  DayOfWeek,
  TutoringRecurringSlot,
  TutoringSessionMode,
} from "@/types/domain";

const WEEKDAYS: readonly DayOfWeek[] = [1, 2, 3, 4, 5, 6, 7] as const;
const DURATION_OPTIONS = [60, 90, 120] as const;

export interface RecurringScheduleEditorProps {
  readonly slots: readonly TutoringRecurringSlot[];
  readonly onChange: (next: readonly TutoringRecurringSlot[]) => void;
  readonly title?: string;
  readonly helperText?: string;
}

function hasCustomPerDaySettings(slots: readonly TutoringRecurringSlot[]): boolean {
  if (slots.length < 2) return false;
  const first = slots[0]!;
  return slots.some(
    (s) =>
      s.startTimeHm !== first.startTimeHm ||
      s.durationMin !== first.durationMin ||
      s.mode !== first.mode,
  );
}

/**
 * Reusable weekly recurring tutoring schedule editor.
 * Fast single-time configuration by default, with 1-tap toggle to customize
 * distinct time / duration / Online-Offline mode per weekday (e.g. T3 18:30, T7 09:00).
 */
export function RecurringScheduleEditor({
  slots,
  onChange,
  title = "Lịch dạy cố định hàng tuần (tùy chọn)",
  helperText = "Lưu lịch cố định để app chỉ tự xếp ca trong tuần hiện tại (T2–CN).",
}: RecurringScheduleEditorProps) {
  const normalized = useMemo(() => normalizeRecurringSlots(slots), [slots]);

  const [defaultTime, setDefaultTime] = useState(
    () => normalized[0]?.startTimeHm ?? "18:30",
  );
  const [defaultDuration, setDefaultDuration] = useState(
    () => normalized[0]?.durationMin ?? 90,
  );
  const [defaultMode, setDefaultMode] = useState<TutoringSessionMode>(
    () => normalized[0]?.mode ?? "Offline",
  );
  const [perDayCustom, setPerDayCustom] = useState(() =>
    hasCustomPerDaySettings(normalized),
  );

  // Sync defaults & custom mode when external slots are hydrated (e.g., opening Edit Class)
  useEffect(() => {
    if (normalized.length > 0) {
      setDefaultTime(normalized[0]!.startTimeHm);
      setDefaultDuration(normalized[0]!.durationMin);
      setDefaultMode(normalized[0]!.mode);
      if (hasCustomPerDaySettings(normalized)) {
        setPerDayCustom(true);
      }
    } else {
      setPerDayCustom(false);
    }
  }, [normalized]);

  const selectedDaySet = useMemo(
    () => new Set(normalized.map((s) => s.dayOfWeek)),
    [normalized],
  );

  const toggleDay = (dow: DayOfWeek) => {
    haptics.tick();
    if (selectedDaySet.has(dow)) {
      onChange(normalized.filter((s) => s.dayOfWeek !== dow));
      return;
    }
    const added: TutoringRecurringSlot = {
      dayOfWeek: dow,
      startTimeHm: defaultTime,
      durationMin: defaultDuration,
      mode: defaultMode,
    };
    onChange(normalizeRecurringSlots([...normalized, added]));
  };

  const applySharedField = (
    patch: Partial<Pick<TutoringRecurringSlot, "startTimeHm" | "durationMin" | "mode">>,
  ) => {
    if (patch.startTimeHm !== undefined) setDefaultTime(patch.startTimeHm);
    if (patch.durationMin !== undefined) setDefaultDuration(patch.durationMin);
    if (patch.mode !== undefined) setDefaultMode(patch.mode);

    if (normalized.length === 0) return;
    onChange(
      normalizeRecurringSlots(
        normalized.map((s) => ({
          ...s,
          ...patch,
        })),
      ),
    );
  };

  const updateSingleDaySlot = (
    dow: DayOfWeek,
    patch: Partial<Pick<TutoringRecurringSlot, "startTimeHm" | "durationMin" | "mode">>,
  ) => {
    onChange(
      normalizeRecurringSlots(
        normalized.map((s) => (s.dayOfWeek === dow ? { ...s, ...patch } : s)),
      ),
    );
  };

  return (
    <div className="space-y-2.5 rounded-2xl border border-border-glass bg-surface-subtle/50 p-3.5">
      <div>
        <p className="text-[13px] font-bold text-text-main">{title}</p>
        {helperText && (
          <p className="mt-0.5 text-[11px] leading-snug text-text-muted">
            {helperText}
          </p>
        )}
      </div>

      {/* 7-Day Selector */}
      <div className="grid grid-cols-7 gap-1">
        {WEEKDAYS.map((dow) => {
          const selected = selectedDaySet.has(dow);
          return (
            <button
              key={dow}
              type="button"
              onClick={() => toggleDay(dow)}
              className={cn(
                "tanage-chrome min-h-[38px] rounded-xl border text-[12px] font-bold transition-colors",
                selected
                  ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                  : "border-border-glass bg-surface-solid text-text-main",
              )}
            >
              {getDayOfWeekShortLabel(dow)}
            </button>
          );
        })}
      </div>

      {normalized.length > 0 && (
        <div className="space-y-2.5 pt-1">
          {!perDayCustom ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="block text-[12px] font-semibold text-text-muted">
                    Giờ dạy {normalized.length > 1 ? "(chung)" : ""}
                  </label>
                  <input
                    type="time"
                    value={defaultTime}
                    onChange={(e) =>
                      applySharedField({ startTimeHm: e.target.value })
                    }
                    className="tanage-tabular min-h-[44px] w-full rounded-xl border border-border-glass bg-canvas px-3 text-base font-medium text-text-main"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[12px] font-semibold text-text-muted">
                    Hình thức
                  </label>
                  <div className="grid grid-cols-2 gap-1">
                    {(["Offline", "Online"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          haptics.tick();
                          applySharedField({ mode: m });
                        }}
                        className={cn(
                          "tanage-chrome min-h-[44px] rounded-xl border text-[12px] font-bold",
                          defaultMode === m
                            ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                            : "border-border-glass bg-surface-solid text-text-main",
                        )}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] font-semibold text-text-muted">
                    Thời lượng:
                  </span>
                  {DURATION_OPTIONS.map((dur) => (
                    <button
                      key={dur}
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        applySharedField({ durationMin: dur });
                      }}
                      className={cn(
                        "tanage-chrome min-h-[32px] rounded-lg border px-2.5 text-[12px] font-bold",
                        defaultDuration === dur
                          ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                          : "border-border-glass bg-surface-solid text-text-main",
                      )}
                    >
                      {dur}p
                    </button>
                  ))}
                </div>

                {normalized.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      setPerDayCustom(true);
                    }}
                    className="tanage-chrome inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-border-glass bg-surface-solid px-2.5 text-[11px] font-bold text-primary dark:text-accent-lime"
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                    <span>Chỉnh giờ từng thứ</span>
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-text-muted">
                  Khung giờ riêng theo từng thứ
                </span>
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setPerDayCustom(false);
                    applySharedField({
                      startTimeHm: defaultTime,
                      durationMin: defaultDuration,
                      mode: defaultMode,
                    });
                  }}
                  className="text-[11px] font-bold text-primary dark:text-accent-lime"
                >
                  Gộp chung 1 khung giờ
                </button>
              </div>

              <div className="space-y-1.5">
                {normalized.map((slot) => (
                  <div
                    key={slot.dayOfWeek}
                    className="flex items-center gap-1.5 rounded-xl border border-border-glass bg-surface-solid p-2"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-lime/20 font-mono text-[12px] font-extrabold text-primary dark:text-accent-lime">
                      {getDayOfWeekShortLabel(slot.dayOfWeek)}
                    </span>

                    <input
                      type="time"
                      aria-label={`Giờ dạy ${getDayOfWeekShortLabel(slot.dayOfWeek)}`}
                      value={slot.startTimeHm}
                      onChange={(e) =>
                        updateSingleDaySlot(slot.dayOfWeek, {
                          startTimeHm: e.target.value,
                        })
                      }
                      className="tanage-tabular min-h-[36px] min-w-0 flex-1 rounded-lg border border-border-glass bg-canvas px-2 text-sm font-semibold text-text-main"
                    />

                    <select
                      aria-label={`Thời lượng ${getDayOfWeekShortLabel(slot.dayOfWeek)}`}
                      value={slot.durationMin}
                      onChange={(e) =>
                        updateSingleDaySlot(slot.dayOfWeek, {
                          durationMin: Number.parseInt(e.target.value, 10) || 90,
                        })
                      }
                      className="min-h-[36px] shrink-0 rounded-lg border border-border-glass bg-canvas px-1.5 text-[12px] font-bold text-text-main"
                    >
                      {DURATION_OPTIONS.map((dur) => (
                        <option key={dur} value={dur}>
                          {dur}p
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => {
                        haptics.tick();
                        updateSingleDaySlot(slot.dayOfWeek, {
                          mode: slot.mode === "Offline" ? "Online" : "Offline",
                        });
                      }}
                      className={cn(
                        "tanage-chrome min-h-[36px] shrink-0 rounded-lg border px-2 text-[11px] font-bold",
                        slot.mode === "Online"
                          ? "border-primary/40 bg-primary/15 text-primary dark:border-accent-lime/40 dark:bg-accent-lime/15 dark:text-accent-lime"
                          : "border-border-glass bg-surface-subtle text-text-main",
                      )}
                    >
                      {slot.mode}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
