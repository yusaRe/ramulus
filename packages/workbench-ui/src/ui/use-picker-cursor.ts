import { useState } from "react";
import { useDeviceEnvironment } from "../shell/environment.ts";

/** Keep selection separate from navigation. Touch and pen start without a
 * cursor so Enter cannot activate a hidden default search result. */
export function usePickerCursor<T extends string | number | null>(initial: T, idle: T) {
  const { input } = useDeviceEnvironment();
  const direct = input.lastInput === "touch" || input.lastInput === "pen";
  const [cursor, setCursor] = useState<T>();
  const [previous, setPrevious] = useState({ initial, direct });
  if (initial !== previous.initial || direct !== previous.direct) {
    setPrevious({ initial, direct });
    // Keep the first arrow-key move when switching to a hardware keyboard.
    if (direct || initial !== previous.initial) setCursor(undefined);
  }
  return [cursor ?? (direct ? idle : initial), setCursor] as const;
}
