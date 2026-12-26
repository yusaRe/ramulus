import { useT } from "../i18n.tsx";

/** Keep the action's width while a detail or the next output page is in flight. */
export function ToolOutputButton({
  pending,
  onClick,
  children,
}: {
  pending: boolean | undefined;
  onClick: (() => void) | undefined;
  children: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className="btn xs ghost tool-output-button"
      disabled={pending}
      aria-busy={pending || undefined}
      aria-label={pending ? t("thread.loadingOutput") : undefined}
      onClick={onClick}
    >
      <span>{children}</span>
      {pending ? <span className="spin" aria-hidden="true" /> : null}
    </button>
  );
}
