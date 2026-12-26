import type { ReactNode } from "react";
import { useT } from "../i18n.tsx";

export function ThreadPanePending({ recovery }: { recovery?: ReactNode }) {
  return (
    <div className="conv">
      <div className="scroll-stage" data-shell-swipe="reading">
        <div className="scroll">
          <div className="col">{recovery ?? <ThreadLoading />}</div>
        </div>
      </div>
    </div>
  );
}

export function ThreadLoading({ label, compact = false }: { label?: string; compact?: boolean }) {
  const t = useT();
  return (
    <div
      className={`conv-loading thread-loading${compact ? " is-compact" : ""}`}
      role="status"
      aria-label={label ?? t("conv.loading")}
      aria-busy="true"
    >
      <div className="thread-skel" aria-hidden="true">
        <div className="thread-skel-user">
          <span className="thread-skel-bubble" />
        </div>
        <div className="thread-skel-prose">
          <span className="thread-skel-line is-w1" />
          <span className="thread-skel-line is-w2" />
          <span className="thread-skel-line is-w3" />
        </div>
        {!compact ? (
          <div className="thread-skel-prose is-second">
            <span className="thread-skel-line is-w4" />
            <span className="thread-skel-line is-w5" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
