import type { MessageKey } from "@ramulus/i18n/runtime";
import { useOptionalT } from "../i18n.tsx";

export function LoadingDots({ className }: { className?: string }) {
  return (
    <span className={className ? `loading-dots ${className}` : "loading-dots"} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

/** Describe the read to assistive technology without adding a caption to the placeholder. */
export function SurfacePending({
  variant = "pane",
  labelKey,
}: {
  variant?: "pane" | "inline" | "value" | "lines" | "list" | "sidebar";
  labelKey?: MessageKey;
}) {
  const t = useOptionalT();
  const label = t?.(labelKey ?? "common.loading");
  const rows = variant === "list" || variant === "sidebar";
  return (
    <span className="surface-pending" data-variant={variant} role="status" aria-busy="true">
      <progress className="sr-only" aria-label={label} />
      {rows ? (
        <span className="pending-rows" aria-hidden="true">
          {[1, 2, 3, 4, 5].map((row) => (
            <span className="pending-row" key={row}>
              <span className="pending-tile" />
              <span className="pending-lines" />
            </span>
          ))}
        </span>
      ) : variant === "lines" ? (
        <span className="pending-prose" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      ) : variant === "value" ? (
        <span className="pending-value" aria-hidden="true" />
      ) : (
        <LoadingDots />
      )}
    </span>
  );
}
