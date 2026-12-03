/** The fields of a native scroll event the bar reads. */
type ScrollEventShape = {
  contentOffset: { y: number };
  contentSize: { height: number };
  layoutMeasurement: { height: number };
};

export type TranscriptPositions = ReturnType<typeof createTranscriptPositions>;

export function createTranscriptPositions() {
  type Snapshot = { metrics: { offset: number; contentHeight: number; viewportHeight: number } | null; travel: number };
  let snapshot: Snapshot = { metrics: null, travel: 0 };
  let lastOffset: number | null = null;
  let settled = false;
  const listeners = new Set<() => void>();
  const update = (next: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observeScroll(event: ScrollEventShape, readerScrolling = true) {
      const metrics = {
        offset: event.contentOffset.y,
        contentHeight: event.contentSize.height,
        viewportHeight: event.layoutMeasurement.height,
      };
      // A frame that changed the list's geometry (rows measured, a page
      // landing, the viewport resizing) moves the offset without the reader,
      // and so can the frame after it, where the list corrects its offset.
      const previous = snapshot.metrics;
      const sameGeometry = previous === null ||
        (previous.contentHeight === metrics.contentHeight && previous.viewportHeight === metrics.viewportHeight);
      const travel = readerScrolling && sameGeometry && settled && lastOffset !== null
        ? snapshot.travel + metrics.offset - lastOffset
        : snapshot.travel;
      settled = sameGeometry;
      lastOffset = metrics.offset;
      update({ metrics, travel });
    },
    /**
     * The list's content grew or shrank without scrolling, as when an older
     * page lands at the top. No scroll event reports that, so the list's
     * content-size callback does.
     */
    observeContentSize(contentHeight: number) {
      const { metrics } = snapshot;
      if (!metrics || metrics.contentHeight === contentHeight) return;
      settled = false;
      update({ metrics: { ...metrics, contentHeight } });
    },
    reset() {
      lastOffset = null;
      settled = false;
      update({ metrics: null, travel: 0 });
    },
  };
}
