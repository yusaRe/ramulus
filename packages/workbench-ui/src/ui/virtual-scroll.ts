import { observeElementOffset } from "@tanstack/react-virtual";

/**
 * A kept viewport can scroll just before its observer detaches. Report the
 * position still on screen before the virtualizer writes its cached offset.
 * Collapsed panes have no usable geometry. Pinned tails have their own seed.
 */
export const observeReadingOffset: typeof observeElementOffset = (instance, notify) => {
  const element = instance.scrollElement;
  if (element && element.scrollTop !== instance.scrollOffset && element.clientHeight > 0) {
    notify(element.scrollTop, false);
  }
  return observeElementOffset(instance, notify);
};
