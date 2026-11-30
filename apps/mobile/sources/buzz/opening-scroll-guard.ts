type ScrollableHost = {
  scrollTo?: (...args: unknown[]) => unknown;
};

/**
 * FlashList v2's `applyInitialScrollIndex` always scrolls through
 * `handlerMethods.scrollToOffset({ offset, animated: false, skipFirstItemOffset: false })`,
 * which calls `scrollViewRef.current.scrollTo({ x: 0, y: adjustedOffset, animated: false })`.
 * By contrast, Web MVCP's `applyOffsetCorrection` calls
 * `scrollViewRef.current.scrollTo({ y: offset + diff, animated: false })` without `x`.
 */
function isOpeningScrollOffsetCall(args: unknown[]): boolean {
  const first = args[0];
  if (!first || typeof first !== 'object') return false;
  const params = first as { x?: unknown; y?: unknown; animated?: unknown };
  return (
    Object.prototype.hasOwnProperty.call(params, 'x') &&
    params.x === 0 &&
    typeof params.y === 'number' &&
    params.animated === false
  );
}

/**
 * Cancels FlashList v2's queued opening `applyInitialScrollIndex` scroll
 * corrections (its delay-0 `setTimeout` and any pre-rerender commit
 * re-application) the instant reader input arrives, while keeping frame-1
 * `initialScrollIndex` placement, explicit app/user jumps, and FlashList's
 * `applyOffsetCorrection` anchor preservation completely untouched.
 *
 * Once React commits `initialScrollIndex={undefined}`, `drainAfterPropCleared()`
 * detaches the interceptor after a single delay-0 macrotask (FIFO strictly
 * behind any already-queued `applyInitialScrollIndex` delay-0 timer), leaving
 * zero lingering suppression window.
 */
export class OpeningScrollGuard {
  private active = false;
  private expired = false;
  private cancelled = false;
  private appCallDepth = 0;
  private target: ScrollableHost | null = null;
  private originalScrollTo: ((...args: unknown[]) => unknown) | null = null;
  private wrappedScrollTo: ((...args: unknown[]) => unknown) | null = null;
  private expireTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly openingWindowMs = 150) {}

  /** Mark that an opening `initialScrollIndex` is active for this mount. */
  arm(): void {
    if (this.expired || this.cancelled) return;
    this.active = true;
  }

  /** Attach a thin `scrollTo` interceptor to the underlying host ScrollView. */
  attach(host: unknown): void {
    if (!this.active && !this.cancelled) return;
    const candidate = host as ScrollableHost | null | undefined;
    if (!candidate || typeof candidate.scrollTo !== 'function') return;
    if (this.target === candidate && candidate.scrollTo === this.wrappedScrollTo) return;

    this.restoreTarget();

    const original = candidate.scrollTo;
    const guard = this;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (guard.cancelled && guard.appCallDepth === 0 && isOpeningScrollOffsetCall(args)) {
        return;
      }
      return original.apply(this, args);
    };

    try {
      candidate.scrollTo = wrapped;
      this.target = candidate;
      this.originalScrollTo = original;
      this.wrappedScrollTo = wrapped;
    } catch {
      // Host ref is non-writable in this environment; prop-level cancellation still applies.
    }
  }

  /** Start the expiry timer once FlashList completes its first real layout commit. */
  markFirstLayoutCommitted(): void {
    if (!this.active || this.expired || this.expireTimer !== null) return;
    this.expireTimer = setTimeout(() => {
      this.expireTimer = null;
      this.active = false;
      this.expired = true;
      if (!this.cancelled) {
        this.restoreTarget();
      }
    }, this.openingWindowMs);
  }

  /**
   * Immediately suppress any already-queued or pre-rerender opening scroll
   * from `applyInitialScrollIndex`. Returns true if an active opening scroll
   * was cancelled.
   */
  cancel(host: unknown): boolean {
    if (!this.active || this.expired) return false;
    this.active = false;
    this.cancelled = true;
    this.attach(host);
    if (this.expireTimer !== null) {
      clearTimeout(this.expireTimer);
      this.expireTimer = null;
    }
    return true;
  }

  /**
   * Called in `useEffect` once React commits `initialScrollIndex={undefined}`:
   * schedules a single delay-0 drain strictly behind any `setTimeout(..., 0)`
   * already queued by `applyInitialScrollIndex`, then detaches immediately.
   */
  drainAfterPropCleared(): void {
    if (!this.cancelled || this.drainTimer !== null) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.expired = true;
      this.cancelled = false;
      this.restoreTarget();
    }, 0);
  }

  /** Allow explicit RoomSendList programmatic scrolls (e.g. jump-to-bottom, scrubber). */
  runAppScroll<T>(fn: () => T): T {
    this.appCallDepth += 1;
    try {
      return fn();
    } finally {
      this.appCallDepth -= 1;
    }
  }

  /** Restore the host ScrollView and clear any pending timers on unmount. */
  dispose(): void {
    if (this.expireTimer !== null) {
      clearTimeout(this.expireTimer);
      this.expireTimer = null;
    }
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.active = false;
    this.expired = true;
    this.cancelled = false;
    this.restoreTarget();
  }

  private restoreTarget(): void {
    if (
      this.target &&
      this.originalScrollTo &&
      this.target.scrollTo === this.wrappedScrollTo
    ) {
      try {
        this.target.scrollTo = this.originalScrollTo;
      } catch {
        // Ignore non-writable host ref on teardown.
      }
    }
    this.target = null;
    this.originalScrollTo = null;
    this.wrappedScrollTo = null;
  }
}
