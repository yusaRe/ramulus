import { Icon } from "../icons.tsx";
import { LoadingDots } from "./SurfacePending.tsx";
import { useDelayedPending } from "./use-delayed-pending.ts";

/** Keep the icon and label in the layout while a slow page is in flight. */
export function LoadMoreButton({
  label,
  icon,
  pending,
  disabled,
  onClick,
  className = "",
}: {
  label: string;
  icon?: "arrowUp" | "down";
  pending: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}) {
  const showDots = useDelayedPending(pending, 180);
  return (
    <button
      type="button"
      className={`btn page-load ${className}`.trim()}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      aria-label={showDots ? label : undefined}
      onClick={onClick}
    >
      {icon ? <Icon name={icon} cls="xs" /> : null}
      <span>{label}</span>
      {showDots ? <LoadingDots /> : null}
    </button>
  );
}
