import type { StorageLike } from "../src/auth/cryptoVault";
import type {
  LifecycleDocumentLike,
  LifecycleWindowLike,
  StorageEnv,
} from "../src/auth/appLock";

export class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  keys(): string[] {
    return [...this.map.keys()];
  }
}

export function createMemoryStorageEnv(): {
  readonly env: StorageEnv;
  readonly local: MemoryStorage;
  readonly session: MemoryStorage;
} {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  return {
    env: { localStorage: local, sessionStorage: session },
    local,
    session,
  };
}

export class MockEventTarget
  implements LifecycleWindowLike, LifecycleDocumentLike
{
  visibilityState: "visible" | "hidden" = "visible";
  readonly registeredTypes: string[] = [];
  private readonly listeners = new Map<
    string,
    Set<EventListenerOrEventListenerObject>
  >();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    this.registeredTypes.push(type);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const evt = { type } as Event;
    for (const listener of set) {
      if (typeof listener === "function") {
        listener(evt);
      } else {
        listener.handleEvent(evt);
      }
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}
