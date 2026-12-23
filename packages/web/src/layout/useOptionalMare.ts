import { useCallback, useRef, useSyncExternalStore } from "react";
import type { MareAppController, MareAppState } from "@mare-gui/contracts";
import { shallowEqual, useMareApp } from "../app/AppContext.js";

const NOOP_SUBSCRIBE = () => () => {};
const GET_NULL_STATE = (): MareAppState | null => null;

export { shallowEqual };

/**
 * Safely reads the enclosing MareAppController when mounted inside
 * `<MareAppProvider>`, returning `null` if rendered standalone (e.g. in tests).
 * Hook invocation order is identical in both branches.
 */
export function useOptionalMareApp(): MareAppController | null {
  try {
    return useMareApp();
  } catch {
    return null;
  }
}

/**
 * Fine-grained optional selector hook over `MareAppController`.
 * Safely returns `fallback` when `controller` is `null` (standalone/tests),
 * and skips re-renders whenever `isEqual(prevSelected, nextSelected)` holds
 * (preventing layout chrome from re-rendering on streaming `item/delta` updates).
 */
export function useOptionalMareSelector<T>(
  controller: MareAppController | null,
  selector: (state: MareAppState) => T,
  fallback: T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{
    hasValue: boolean;
    controller: MareAppController | null;
    selector: ((state: MareAppState) => T) | null;
    rawState: MareAppState | null;
    selected: T;
  }>({
    hasValue: false,
    controller: null,
    selector: null,
    rawState: null,
    selected: fallback,
  });

  const selectorRef = useRef(selector);
  const fallbackRef = useRef(fallback);
  const equalRef = useRef(isEqual);
  selectorRef.current = selector;
  fallbackRef.current = fallback;
  equalRef.current = isEqual;

  const getSnapshot = useCallback((): T => {
    if (!controller) {
      return fallbackRef.current;
    }
    const raw = controller.getState();
    const sel = selectorRef.current;
    const eq = equalRef.current;
    const cache = cacheRef.current;
    if (
      cache.hasValue &&
      cache.controller === controller &&
      cache.selector === sel &&
      Object.is(cache.rawState, raw)
    ) {
      return cache.selected;
    }
    const next = sel(raw);
    if (
      cache.hasValue &&
      cache.controller === controller &&
      eq(cache.selected, next)
    ) {
      cache.rawState = raw;
      cache.selector = sel;
      return cache.selected;
    }
    cache.hasValue = true;
    cache.controller = controller;
    cache.selector = sel;
    cache.rawState = raw;
    cache.selected = next;
    return next;
  }, [controller]);

  return useSyncExternalStore(
    controller ? controller.subscribe : NOOP_SUBSCRIBE,
    getSnapshot,
    getSnapshot,
  );
}

export function useOptionalMareState(
  controller: MareAppController | null,
): MareAppState | null {
  return useSyncExternalStore(
    controller ? controller.subscribe : NOOP_SUBSCRIBE,
    controller ? controller.getState : GET_NULL_STATE,
    controller ? controller.getState : GET_NULL_STATE,
  );
}
