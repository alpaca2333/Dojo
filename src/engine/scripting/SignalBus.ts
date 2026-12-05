export type SignalListener<T = unknown> = (payload: T) => void;

/**
 * Lightweight, zero-dependency typed pub/sub event bus inspired by Godot Signals.
 * Attached to each Entity as well as the DojoWorld level for decoupled gameplay communication.
 */
export class SignalBus {
  private readonly map = new Map<string, Set<SignalListener<unknown>>>();

  public on<T = unknown>(
    eventName: string,
    listener: SignalListener<T>,
  ): () => void {
    let set = this.map.get(eventName);
    if (!set) {
      set = new Set();
      this.map.set(eventName, set);
    }
    const wrapped = listener as SignalListener<unknown>;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
      if (set && set.size === 0) {
        this.map.delete(eventName);
      }
    };
  }

  public once<T = unknown>(
    eventName: string,
    listener: SignalListener<T>,
  ): () => void {
    const off = this.on<T>(eventName, (payload) => {
      off();
      listener(payload);
    });
    return off;
  }

  public off<T = unknown>(
    eventName: string,
    listener: SignalListener<T>,
  ): void {
    const set = this.map.get(eventName);
    if (!set) return;
    set.delete(listener as SignalListener<unknown>);
    if (set.size === 0) {
      this.map.delete(eventName);
    }
  }

  public emit<T = unknown>(eventName: string, payload?: T): void {
    const set = this.map.get(eventName);
    if (!set || set.size === 0) return;
    // Iterate snapshot so listeners unsubscribing inside callbacks are safe
    const snapshot = Array.from(set);
    for (let i = 0; i < snapshot.length; i++) {
      snapshot[i](payload);
    }
  }

  public clear(): void {
    this.map.clear();
  }
}
