import { withoutStoredAgentProfiles } from './stored-agent-profiles';
import { isRoomView, readRoomView } from '@beeline/api-contract/phone';
import { currentSurfaceStamp, nextSurfaceStamp } from './surface-clock';

export const CONTRACT_VERSION = 'room-surfaces-2';

type SurfaceCacheStorage = {
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
};

export type SurfaceCacheAddress = {
  readonly relayOrigin: string;
  readonly viewerPubkey: string;
  readonly endpoint: string;
  readonly params?: Readonly<Record<string, string | number | undefined>>;
};

export function surfaceCacheKey(address: SurfaceCacheAddress): string {
  const origin = new URL(address.relayOrigin).origin;
  const params = Object.entries(address.params ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([CONTRACT_VERSION, origin, address.viewerPubkey, address.endpoint, params]);
}

export class SurfaceResponseCache {
  constructor(
    private readonly storage: SurfaceCacheStorage,
    private readonly normalize: (value: unknown) => unknown = (value) => value,
  ) {}

  async read<T>(
    address: SurfaceCacheAddress,
    guard: (value: unknown) => value is T,
  ): Promise<T | null> {
    const value = await this.storage.get(surfaceCacheKey(address));
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as unknown;
      const normalized = this.normalize(parsed);
      const decoded = decodeStored(normalized, guard);
      if (decoded === null) {
        await this.storage.remove(surfaceCacheKey(address));
        return null;
      }
      if (normalized !== parsed) {
        await this.storage.set(surfaceCacheKey(address), JSON.stringify(normalized));
      }
      return decoded;
    } catch {
      await this.storage.remove(surfaceCacheKey(address));
      return null;
    }
  }

  async write<T>(
    address: SurfaceCacheAddress,
    value: T,
    guard: (value: unknown) => value is T,
  ): Promise<void> {
    const normalized = this.normalize(value);
    if (!guard(normalized)) throw new Error('refusing to cache an invalid surface response');
    await this.writeValidated(address, normalized);
  }

  writeValidated(address: SurfaceCacheAddress, value: unknown): Promise<void> {
    return this.storage.set(surfaceCacheKey(address), JSON.stringify(withoutStoredAgentProfiles(value)));
  }

  async remove(address: SurfaceCacheAddress): Promise<void> {
    await this.storage.remove(surfaceCacheKey(address));
  }
}

type Guard<T> = (value: unknown) => value is T;
function decodeStored<T>(value: unknown, guard: Guard<T>): T | null {
  if (guard === isRoomView) return readRoomView(value) as T | null;
  return guard(value) ? value : null;
}
/** The projection a surface reads, selected from the stored value and the time it was stored. */
type Select = (address: SurfaceCacheAddress, value: unknown, stamp: number) => unknown;
type Observer = (address: SurfaceCacheAddress, value: unknown, stamp: number) => void;
const MAX_HOT_SURFACES = 128;
const MAX_INACTIVE_ROOMS = 3;

/** Parse a stored surface JSON string, skipping oversized payloads when a
 * synchronous byte ceiling is provided so tap handlers never stall. */
export function parseStoredSurface(encoded: string | null, maxSyncBytes?: number): unknown {
  if (encoded === null) return undefined;
  if (maxSyncBytes !== undefined && encoded.length > maxSyncBytes) return undefined;
  try {
    return JSON.parse(encoded) as unknown;
  } catch {
    return undefined;
  }
}
type DeferWrite = (key: string, work: () => Promise<void>) => Promise<void>;
type StoreOptions = {
  readonly metadataOnly?: boolean;
  readonly authoritative?: boolean;
};
type Records = {
  store(address: SurfaceCacheAddress, value: unknown, stamp: number, options?: StoreOptions): unknown;
  snapshot(address: SurfaceCacheAddress, value: unknown): unknown;
  subscribe(listener: (scope: string, roomId: string) => void): () => void;
  matches(address: SurfaceCacheAddress, scope: string, roomId: string): boolean;
  evict?(address: SurfaceCacheAddress, retained: Iterable<readonly [SurfaceCacheAddress, unknown]>): void;
  purge?(address: SurfaceCacheAddress): void;
};

/** Validated projections shared by mounted routes and restored from durable storage on a miss. */
export class SurfaceRegistry {
  private readonly values = new Map<string, { value: unknown; guard?: Guard<unknown> }>();
  private readonly addresses = new Map<string, SurfaceCacheAddress>();
  private readonly removedKeys = new Set<string>();
  private readonly reads = new Map<string, Promise<unknown | null>>();
  private readonly fetches = new Map<string, Promise<unknown | null>>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly revisions = new Map<string, number>();
  /** When each hot value was stored; a value restored from storage is older than any. */
  private readonly stamps = new Map<string, number>();
  private readonly selected = new Map<string, { value: unknown; projection: unknown }>();
  private readonly observers = new Map<string, Set<Observer>>();
  private epoch = 0;

  constructor(
    private readonly durable: SurfaceResponseCache,
    private readonly normalize: (value: unknown) => unknown = (value) => value,
    private readonly select: Select = (_address, value) => value,
    private readonly deferWrite: DeferWrite = (_key, work) => work(),
    private readonly records?: Records,
    private readonly maxInactiveRooms = MAX_INACTIVE_ROOMS,
  ) {
    records?.subscribe((scope, roomId) => {
      for (const key of [...this.values.keys()]) {
        const address = this.addresses.get(key);
        if (!address || !records.matches(address, scope, roomId)) continue;
        this.selected.delete(key);
        this.notify(key);
      }
    });
  }

  stampOf(address: SurfaceCacheAddress): number | undefined {
    return this.stamps.get(surfaceCacheKey(address));
  }

  isRemoved(address: SurfaceCacheAddress): boolean {
    return this.removedKeys.has(surfaceCacheKey(address));
  }

  /** Read the durable copy directly without promoting it into RAM or evicting
   * warm rooms. Fenced by epoch, revision, and explicit removals/revocations. */
  async readDurable<T>(address: SurfaceCacheAddress, guard: Guard<T>): Promise<T | null> {
    const key = surfaceCacheKey(address);
    if (this.removedKeys.has(key)) return null;
    const epoch = this.epoch;
    const revision = this.revisions.get(key) ?? 0;
    const value = await this.durable.read(address, guard);
    if (this.epoch !== epoch || this.removedKeys.has(key) || (this.revisions.get(key) ?? 0) !== revision) {
      return null;
    }
    return value;
  }

  peek<T>(address: SurfaceCacheAddress, guard: Guard<T>): T | null {
    const key = surfaceCacheKey(address);
    const entry = this.values.get(key);
    if (!entry) return null;
    if (!entry.guard) {
      const decoded = decodeStored(entry.value, guard);
      if (decoded === null) return null;
      this.remember(key, address, decoded, nextSurfaceStamp(), guard);
      return this.peek(address, guard);
    }
    if (entry.guard !== guard && !guard(entry.value)) return null;
    entry.guard = guard;
    this.values.delete(key);
    this.values.set(key, entry);
    return this.projection(key, address, entry.value) as T;
  }

  /** Restore the same scoped response synchronously before a navigation
   * render. A removal or an in-flight replacement still owns its revision;
   * disk must never resurrect it or outrank a newer server answer. */
  restoreStored<T>(address: SurfaceCacheAddress, guard: Guard<T>, read: (key: string) => unknown): T | null {
    const current = this.peek(address, guard);
    if (current) return current;
    const key = surfaceCacheKey(address);
    if (this.removedKeys.has(key) || this.revisions.has(key)) return null;
    try {
      const value = decodeStored(this.normalize(read(key)), guard);
      if (value === null) return null;
      this.remember(key, address, value, 0, guard);
      this.notify(key);
      return this.peek(address, guard);
    } catch {
      return null;
    }
  }

  private projection(key: string, address: SurfaceCacheAddress, value: unknown): unknown {
    const memo = this.selected.get(key);
    if (memo && memo.value === value) return memo.projection;
    const projection = this.select(address, this.records?.snapshot(address, value) ?? value, this.stamps.get(key) ?? 0);
    this.selected.set(key, { value, projection });
    return projection;
  }

  subscribe(address: SurfaceCacheAddress, listener: () => void): () => void {
    const key = surfaceCacheKey(address);
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  /** Hear every value stored for one endpoint, from a server answer or from storage. */
  observe(endpoint: string, observer: Observer): () => void {
    const observers = this.observers.get(endpoint) ?? new Set<Observer>();
    observers.add(observer);
    this.observers.set(endpoint, observers);
    return () => {
      observers.delete(observer);
    };
  }

  private notify(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  private remember(
    key: string,
    address: SurfaceCacheAddress,
    value: unknown,
    stamp: number,
    guard?: Guard<unknown>,
    options?: StoreOptions,
  ): void {
    value = this.records?.store(address, value, stamp, options) ?? value;
    this.values.delete(key);
    this.values.set(key, { value, guard });
    this.addresses.set(key, address);
    if (!options?.metadataOnly || !this.stamps.has(key)) this.stamps.set(key, stamp);
    this.selected.delete(key);
    for (const observer of this.observers.get(address.endpoint) ?? []) observer(address, value, stamp);
    const inactiveRooms = [...this.values.keys()].filter((candidate) => {
      if (this.listeners.has(candidate)) return false;
      const candidateEndpoint = this.addresses.get(candidate)?.endpoint ?? '';
      return /^\/room\/[^/]+$/.test(candidateEndpoint);
    });
    for (const oldest of inactiveRooms.slice(0, Math.max(0, inactiveRooms.length - this.maxInactiveRooms))) {
      this.evict(oldest);
    }
    if (this.values.size <= MAX_HOT_SURFACES) return;
    for (const oldest of this.values.keys()) {
      if (this.listeners.has(oldest)) continue;
      this.evict(oldest);
      if (this.values.size <= MAX_HOT_SURFACES) break;
    }
  }

  private evict(key: string): void {
    const address = this.addresses.get(key);
    this.values.delete(key);
    this.addresses.delete(key);
    this.stamps.delete(key);
    this.selected.delete(key);
    if (address && this.records?.evict) {
      this.records.evict(address, Array.from(this.addresses, ([key, held]) => [held, this.values.get(key)] as const));
    }
    if (!this.reads.has(key) && !this.fetches.has(key)) this.revisions.delete(key);
  }

  async read<T>(address: SurfaceCacheAddress, guard: Guard<T>): Promise<T | null> {
    const cached = this.peek(address, guard);
    if (cached) return cached;
    const key = surfaceCacheKey(address);
    if (this.removedKeys.has(key)) return null;
    const revision = this.revisions.get(key) ?? 0;
    const epoch = this.epoch;
    let pending = this.reads.get(key);
    const joined = Boolean(pending);
    if (!pending) {
      pending = this.durable.read(address, guard);
      this.reads.set(key, pending);
      void pending.then(() => {
        if (this.reads.get(key) === pending) this.reads.delete(key);
      }, () => {
        if (this.reads.get(key) === pending) this.reads.delete(key);
      });
    }
    const value = await pending;
    // A server response or eviction can overtake the storage read.
    const current = this.peek(address, guard);
    if (current) return current;
    if (this.epoch !== epoch || (this.revisions.get(key) ?? 0) !== revision) return null;
    if (value === null || (joined && !guard(value))) return null;
    this.remember(key, address, value, 0, guard);
    this.notify(key);
    return this.peek(address, guard);
  }

  write<T>(address: SurfaceCacheAddress, value: T, guard: Guard<T>, stamp?: number, options?: StoreOptions): Promise<void> {
    // Publication owns the response now. Only serialization waits for native
    // interactions; a suspended transition must never retain an older Room.
    const normalized = this.publish(address, value, guard, stamp, options);
    return this.deferPersistence(address, () => this.durable.writeValidated(address, normalized));
  }

  persist<T>(address: SurfaceCacheAddress, value: T, guard: Guard<T>): Promise<void> {
    return this.deferPersistence(address, () => this.durable.write(address, value, guard));
  }

  private deferPersistence(address: SurfaceCacheAddress, save: () => Promise<void>): Promise<void> {
    const epoch = this.epoch;
    const key = surfaceCacheKey(address);
    if (this.removedKeys.has(key)) return Promise.resolve();
    const revision = this.revisions.get(key) ?? 0;
    return this.deferWrite(key, async () => {
      if (epoch === this.epoch && !this.removedKeys.has(key) && revision === (this.revisions.get(key) ?? 0)) {
        await save();
      }
    });
  }

  /**
   * Share an already validated live projection without serializing it on
   * every frame. `stamp` defaults to now; a server answer passes the stamp
   * its request started at, so a change stored meanwhile stays newer.
   */
  publish<T>(
    address: SurfaceCacheAddress,
    value: T,
    guard: Guard<T>,
    stamp = nextSurfaceStamp(),
    options?: StoreOptions,
  ): T {
    const normalized = this.normalize(value);
    if (!guard(normalized)) throw new Error('refusing to cache an invalid surface response');
    return this.publishValidated(address, normalized, guard, stamp, options);
  }

  /** Publish a projection already decoded at ingress, without blocking the visit on storage. */
  storeDecoded<T>(address: SurfaceCacheAddress, value: T, guard: Guard<T>, stamp: number): void {
    const accepted = this.publishValidated(address, value, guard, stamp, { authoritative: true });
    void this.deferPersistence(address, () => this.durable.writeValidated(address, accepted)).catch(() => undefined);
  }

  private publishValidated<T>(address: SurfaceCacheAddress, normalized: T, guard: Guard<T>, stamp: number, options?: StoreOptions): T {
    const key = surfaceCacheKey(address);
    if (options?.metadataOnly && this.removedKeys.has(key)) return normalized;
    this.removedKeys.delete(key);
    // Opening reads fold the newer metadata journal into the network answer.
    if (!options?.metadataOnly) this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.remember(key, address, normalized, stamp, guard, options);
    this.notify(key);
    return normalized;
  }

  /**
   * Coalesce simultaneous route reads of the same authorized projection.
   * Resolves from the published value without waiting for disk persistence.
   * Resolves null when a publish or removal overtook the response and no
   * current value is held: the caller must not paint.
   */
  fetch<T>(
    address: SurfaceCacheAddress, guard: Guard<T>, request: () => Promise<T>,
    prepare?: (value: T, stamp: number) => T,
  ): Promise<T | null> {
    const key = surfaceCacheKey(address);
    const existing = this.fetches.get(key);
    if (existing) return existing as Promise<T | null>;
    const epoch = this.epoch;
    const revision = this.revisions.get(key) ?? 0;
    // Observers order this answer by when it was asked: a write to another
    // entry (an agent receipt, a removal) stored meanwhile stays newer.
    const stamp = prepare ? nextSurfaceStamp() : currentSurfaceStamp();
    const pending = request().then(async (value): Promise<T | null> => {
      // A live publish or removal after the request started is newer than this response.
      if (this.epoch !== epoch || this.fetches.get(key) !== pending) return null;
      if ((this.revisions.get(key) ?? 0) !== revision) {
        return this.peek(address, guard);
      }
      // Navigation consumes the published answer, never the interaction-
      // deferred disk write. A fresh deck needs it to select its Workspace.
      if (prepare) {
        // This reader decoded the network response before applying local records.
        this.storeDecoded(address, prepare(value, stamp), guard, stamp);
      } else {
        void this.write(address, value, guard, stamp).catch(() => undefined);
      }
      return this.peek(address, guard);
    }, error => {
      if (this.epoch !== epoch || this.fetches.get(key) !== pending) return null;
      if ((this.revisions.get(key) ?? 0) !== revision) return this.peek(address, guard);
      throw error;
    });
    this.fetches.set(key, pending);
    void pending.then(() => {
      if (this.fetches.get(key) === pending) this.fetches.delete(key);
    }, () => {
      if (this.fetches.get(key) === pending) this.fetches.delete(key);
    });
    return pending;
  }

  /**
   * Apply a change that every projection of one viewer selects (an identity
   * or Workspace header record). `record` receives the change's stamp, so
   * only values stored before it select the change. A fetch of that viewer
   * already in flight is fenced, the same way a publish fences it; every
   * mounted reader repaints.
   */
  fenceViewer(relayOrigin: string, viewerPubkey: string, record: (stamp: number) => void): void {
    for (const key of this.fence(relayOrigin, viewerPubkey, undefined, record)) {
      if (!this.values.has(key)) continue;
      this.selected.delete(key);
      this.notify(key);
    }
  }

  /**
   * Fence the in-flight fetches of one endpoint of one viewer, for a write
   * kept outside this registry (a roster removal) that their responses
   * predate. Returns the write's stamp.
   */
  fenceEndpoint(relayOrigin: string, viewerPubkey: string, endpoint: string): number {
    let stamp = 0;
    this.fence(relayOrigin, viewerPubkey, endpoint, (next) => { stamp = next; });
    return stamp;
  }

  private fence(
    relayOrigin: string,
    viewerPubkey: string,
    endpoint: string | undefined,
    record: (stamp: number) => void,
  ): string[] {
    const origin = new URL(relayOrigin).origin;
    record(nextSurfaceStamp());
    const keys: string[] = [];
    for (const key of new Set([...this.values.keys(), ...this.fetches.keys()])) {
      const parts = JSON.parse(key) as unknown[];
      if (parts[1] !== origin || parts[2] !== viewerPubkey) continue;
      if (endpoint !== undefined && parts[3] !== endpoint) continue;
      if (this.fetches.has(key)) this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
      keys.push(key);
    }
    return keys;
  }

  async remove(address: SurfaceCacheAddress): Promise<void> {
    const key = surfaceCacheKey(address);
    this.removeLocal(key, address);
    await this.durable.remove(address);
  }

  private removeLocal(key: string, address: SurfaceCacheAddress): void {
    this.fetches.delete(key);
    this.reads.delete(key);
    this.removedKeys.add(key);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.values.delete(key);
    this.addresses.delete(key);
    this.stamps.delete(key);
    this.selected.delete(key);
    this.records?.purge?.(address);
    this.notify(key);
  }

  /**
   * Another tab wrote (or removed, when `value` is undefined) this stored
   * projection. A copy this tab holds or watches takes the stored value.
   */
  adoptStored(key: string, value: unknown): void {
    if (this.removedKeys.has(key) || !(this.values.has(key) || this.listeners.has(key) || this.reads.has(key) || this.fetches.has(key))) return;
    const parts = JSON.parse(key) as [string, string, string, string, [string, string | number][]];
    const address = { relayOrigin: parts[1], viewerPubkey: parts[2], endpoint: parts[3],
      params: Object.fromEntries(parts[4]) };
    if (value === undefined) {
      this.removeLocal(key, address);
      return;
    }
    if (!this.values.has(key) && !this.listeners.has(key)) return;
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    const guard = this.values.get(key)?.guard;
    const normalized = this.normalize(value);
    if (!guard) {
      this.values.set(key, { value: normalized });
      this.addresses.set(key, address);
    } else {
      const decoded = decodeStored(normalized, guard);
      if (decoded === null) return;
      this.remember(key, address, decoded, nextSurfaceStamp(), guard);
    }
    this.notify(key);
  }

  /** Drop every hot projection. The epoch fences reads and fetches already in flight. */
  clear(): void {
    this.epoch += 1;
    const keys = [...this.values.keys()];
    this.fetches.clear();
    this.reads.clear();
    this.values.clear();
    this.addresses.clear();
    this.removedKeys.clear();
    this.revisions.clear();
    this.stamps.clear();
    this.selected.clear();
    for (const key of keys) this.notify(key);
  }
}
