type ScrollableHost = {
  scrollTo?: (...args: unknown[]) => unknown;
};

/**
 * Cancels FlashList v2's queued opening `applyInitialScrollIndex` scroll
 * corrections (its delay-0 `setTimeout` and commit-time re-applications during
 * the 100 ms initial-scroll window) the instant reader input arrives, while
 * keeping frame-1 `initialScrollIndex` placement and explicit app/user jumps
 * intact.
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

  constructor(private readonly windowMs = 200) {}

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
      if (guard.cancelled && guard.appCallDepth === 0) {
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
    }, this.windowMs);
  }

  /**
   * Immediately suppress any queued or commit-time opening scroll from
   * FlashList, and detach cleanly after FlashList's 100 ms opening window
   * finishes. Returns true if an active opening scroll was cancelled.
   */
  cancel(host: unknown): boolean {
    if (!this.active || this.expired) return false;
    this.active = false;
    this.cancelled = true;
    this.attach(host);
    if (this.expireTimer !== null) clearTimeout(this.expireTimer);
    this.expireTimer = setTimeout(() => {
      this.expireTimer = null;
      this.expired = true;
      this.cancelled = false;
      this.restoreTarget();
    }, this.windowMs);
    return true;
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

  /** Restore the host ScrollView and clear any pending timer on unmount. */
  dispose(): void {
    if (this.expireTimer !== null) {
      clearTimeout(this.expireTimer);
      this.expireTimer = null;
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
