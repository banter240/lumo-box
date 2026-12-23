/**
 * Type-only shim for the react-redux `Selector` type used by the vendored
 * selectors. The box has no React store; the shape is what upstream types
 * its selectors with.
 */
export type Selector<
  TState = unknown,
  TResult = TState,
  TParams extends unknown[] = unknown[],
> = (state: TState, ...params: TParams) => TResult;
