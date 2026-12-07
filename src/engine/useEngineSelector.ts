import { useCallback, useRef, useSyncExternalStore } from 'react';
import type { EngineSnapshot } from './DojoEngine';

export interface SnapshotSubscribable {
  subscribe(listener: () => void): () => void;
  getSnapshot(): EngineSnapshot;
}

const noopSubscribe = () => () => {};

/**
 * Fine-grained subscription to a derived slice of the engine's snapshot.
 * Re-renders the calling component ONLY when the selected value changes
 * according to `isEqual` (default `Object.is`).
 */
export function useEngineSelector<T>(
  engine: SnapshotSubscribable | null,
  selector: (snap: EngineSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T | undefined {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{ hasValue: boolean; value: T | undefined }>({
    hasValue: false,
    value: undefined,
  });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!engine) return noopSubscribe();
      return engine.subscribe(() => {
        const next = selectorRef.current(engine.getSnapshot());
        if (
          !cacheRef.current.hasValue ||
          !isEqualRef.current(cacheRef.current.value as T, next)
        ) {
          cacheRef.current.hasValue = true;
          cacheRef.current.value = next;
          onStoreChange();
        }
      });
    },
    [engine],
  );

  const getSnapshot = useCallback((): T | undefined => {
    if (!engine) return undefined;
    const next = selectorRef.current(engine.getSnapshot());
    if (
      !cacheRef.current.hasValue ||
      !isEqualRef.current(cacheRef.current.value as T, next)
    ) {
      cacheRef.current.hasValue = true;
      cacheRef.current.value = next;
    }
    return cacheRef.current.value;
  }, [engine]);

  return useSyncExternalStore(subscribe, getSnapshot);
}
