export function cn(
  ...classes: Array<string | false | null | undefined>
): string {
  return classes.filter(Boolean).join(" ");
}

/**
 * Merges a static CDS base class string with a `@base-ui/react` `className`
 * prop that may be either a string or a `(state) => string | undefined` fn.
 */
export function mergeBaseClassName<TState>(
  baseClass: string,
  userClassName?: string | ((state: TState) => string | undefined),
): string | ((state: TState) => string | undefined) {
  if (typeof userClassName === "function") {
    return (state: TState) => cn(baseClass, userClassName(state));
  }
  return cn(baseClass, userClassName);
}
