import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface ShellErrorBoundaryProps {
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface ShellErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorMessage: string;
}

export class ShellErrorBoundary extends Component<
  ShellErrorBoundaryProps,
  ShellErrorBoundaryState
> {
  public override state: ShellErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  public static getDerivedStateFromError(
    error: Error,
  ): ShellErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || "Đã phát sinh lỗi không mong muốn.",
    };
  }

  public override componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV) {
      console.error("[Tanage ShellErrorBoundary]", error, info.componentStack);
    }
  }

  public override componentDidUpdate(
    prevProps: ShellErrorBoundaryProps,
  ): void {
    if (
      this.state.hasError &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  private readonly handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  public override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <section
        role="alert"
        className="tanage-glass-card mx-1 my-4 rounded-3xl p-5"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-alert-coral/15 text-alert-coral">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-text-main">
              Phân hệ tạm gián đoạn
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-text-muted">
              Vỏ điều hướng và cơ chế cập nhật Tanage vẫn an toàn. Bạn có thể
              thử nạp lại màn hình này hoặc chuyển sang phân hệ khác.
            </p>
            <p className="mt-2 truncate rounded-xl bg-surface-subtle px-2.5 py-1.5 font-mono text-[11px] text-alert-coral">
              {this.state.errorMessage}
            </p>
            <button
              type="button"
              onClick={this.handleReset}
              className="tanage-chrome mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-2xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Thử tải lại phân hệ</span>
            </button>
          </div>
        </div>
      </section>
    );
  }
}
