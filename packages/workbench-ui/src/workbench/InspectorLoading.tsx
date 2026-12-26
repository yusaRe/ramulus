import { useDelayedPending } from "../ui/use-delayed-pending.ts";

/** Show feedback for a slow first read without flashing on a warm or fast local read. */
export function InspectorLoading({
  label,
  inline,
  reconnecting,
}: {
  label: string;
  inline?: boolean;
  reconnecting?: boolean;
}) {
  if (!useDelayedPending(true)) return null;
  if (inline) return <span className="spin" role="status" aria-label={label} />;
  return (
    <div className="inspector-loading" role="status" aria-label={label}>
      {reconnecting ? label : <span className="skel" aria-hidden="true" />}
    </div>
  );
}
