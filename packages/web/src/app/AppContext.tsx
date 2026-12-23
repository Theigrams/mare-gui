import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { MareAppController, MareAppState } from "@mare-gui/contracts";

const MareAppContext = createContext<MareAppController | null>(null);

export interface MareAppProviderProps {
  controller: MareAppController;
  children: ReactNode;
}

export function MareAppProvider({ controller, children }: MareAppProviderProps) {
  return (
    <MareAppContext.Provider value={controller}>
      {children}
    </MareAppContext.Provider>
  );
}

export function useMareApp(): MareAppController {
  const ctx = useContext(MareAppContext);
  if (!ctx) {
    throw new Error("useMareApp must be used inside <MareAppProvider>");
  }
  return ctx;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Fine-grained subscription hook over `MareAppController` built on `useSyncExternalStore`.
 * Caches the previous selected snapshot so components skip re-renders whenever
 * `isEqual(prevSelected, nextSelected)` holds (e.g. during rapid `item/delta` streaming).
 */
export function useMareSelector<T>(
  controller: MareAppController,
  selector: (state: MareAppState) => T,
  isEqual?: (a: T, b: T) => boolean,
): T;
export function useMareSelector<T>(
  selector: (state: MareAppState) => T,
  isEqual?: (a: T, b: T) => boolean,
): T;
export function useMareSelector<T>(
  controllerOrSelector: MareAppController | ((state: MareAppState) => T),
  selectorOrIsEqual?:
    | ((state: MareAppState) => T)
    | ((a: T, b: T) => boolean),
  maybeIsEqual?: (a: T, b: T) => boolean,
): T {
  const contextController = useContext(MareAppContext);
  const isControllerFirst = typeof controllerOrSelector !== "function";
  const controller = isControllerFirst
    ? controllerOrSelector
    : contextController;
  if (!controller) {
    throw new Error(
      "useMareSelector must be passed a controller or used inside <MareAppProvider>",
    );
  }
  const selector = (
    isControllerFirst ? selectorOrIsEqual : controllerOrSelector
  ) as (state: MareAppState) => T;
  const equalityFn =
    ((isControllerFirst ? maybeIsEqual : selectorOrIsEqual) as
      | ((a: T, b: T) => boolean)
      | undefined) ?? Object.is;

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
    selected: undefined as T,
  });

  const selectorRef = useRef(selector);
  const equalRef = useRef(equalityFn);
  selectorRef.current = selector;
  equalRef.current = equalityFn;

  const getSnapshot = useCallback((): T => {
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

  return useSyncExternalStore(controller.subscribe, getSnapshot, getSnapshot);
}

export function useMareState(): MareAppState {
  const controller = useMareApp();
  return useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
}
