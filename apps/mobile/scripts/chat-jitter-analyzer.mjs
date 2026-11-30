// CSS pixels. Allow subpixel rounding, and use the chat's 8px tail threshold.
const GEOMETRY_TOLERANCE = 2;
const HEIGHT_TOLERANCE = 4;
const TAIL_TOLERANCE = 8;
const COLLAPSE_BUDGET_MS = 50;

function moved(a, b, tolerance = GEOMETRY_TOLERANCE) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > tolerance;
}

function pinned(frame) {
  return frame?.scroll?.bottomGap != null && frame.scroll.bottomGap <= TAIL_TOLERANCE;
}

/** Analyze ordered animation frames. Ordinary navigation, typing and scroll actions are
 * expected to move the UI, so each detector uses the baseline for its own scenario. */
export function summarizeJitterFrames(scenario, frames, { singleLineHeight } = {}) {
  const first = frames[0];
  const last = frames.at(-1);
  const anomalies = [];
  const metrics = {};
  const flag = (kind, frame, detail = {}) => {
    anomalies.push({ kind, frame: frame.index, tMs: frame.tMs, ...detail });
  };

  if (['C1', 'C2', 'D1', 'D2', 'E1', 'E2'].includes(scenario) && first?.input) {
    let previousNode = first.input.nodeId;
    let focused = first.input.focused;
    for (const frame of frames.slice(1)) {
      if (frame.input && frame.input.nodeId !== previousNode) {
        flag('input-remount', frame, { previousNode, nodeId: frame.input.nodeId });
        previousNode = frame.input.nodeId;
      }
      if (focused && !frame.input?.focused) flag('focus-drop', frame);
      focused = Boolean(frame.input?.focused);
    }
  }

  if (scenario === 'A1' || scenario === 'A2') {
    // A loading placeholder is legitimate. A visible, scrollable transcript
    // painted at the head before landing at its tail is the flash.
    for (const frame of frames) {
      if (frame.scroll?.visibleRows > 0 && !pinned(frame)) {
        flag('open-off-bottom', frame, { bottomGap: frame.scroll.bottomGap });
      }
    }
  }

  if (scenario === 'B1' || scenario === 'B2') {
    let previousRow;
    for (const frame of frames) {
      // Desktop keeps the Chats sidebar visible if it opens a transcript
      // before the Chats route itself paints.
      if (!frame.onChatList && !(frame.chatListBackCount > first.chatListBackCount)) continue;
      if (frame.header && frame.header.alpha < 1) {
        flag(frame.header.alpha === 0 ? 'transparent-header' : 'translucent-header', frame);
      }
      if (frame.headerRowOverlap > GEOMETRY_TOLERANCE) {
        flag('header-row-overlap', frame, { overlap: frame.headerRowOverlap });
      }
      if (moved(previousRow?.top, frame.chatRow?.top)) {
        flag('chat-list-row-jump', frame, { from: previousRow.top, to: frame.chatRow.top });
      }
      if (frame.chatRow) previousRow = frame.chatRow;
    }
  }

  if (scenario === 'C1' && pinned(first)) {
    for (const frame of frames) {
      if (
        frame.composer?.height > first.composer?.height + HEIGHT_TOLERANCE &&
        (frame.tailGap < -GEOMETRY_TOLERANCE || !pinned(frame))
      ) {
        flag('composer-growth-clip', frame, {
          bottomGap: frame.scroll?.bottomGap,
          tailGap: frame.tailGap,
        });
      }
    }
  }

  if (['C2', 'E2'].includes(scenario) && Number.isFinite(singleLineHeight)) {
    // C2 ends at the fixture's shorter, single-line draft. E2 ends empty.
    const targetLength = scenario === 'C2' ? last?.input?.length : 0;
    const shrunkInput =
      first?.input?.length > targetLength &&
      frames.find((frame) => frame.input?.length === targetLength);
    if (shrunkInput) {
      const withinLine = (frame) =>
        frame.composer && frame.composer.height <= singleLineHeight + HEIGHT_TOLERANCE;
      const collapsed = frames.find(
        (frame) => frame.index >= shrunkInput.index && withinLine(frame),
      );
      metrics.collapseMs = collapsed ? collapsed.tMs - shrunkInput.tMs : null;
      if (last?.composer && !withinLine(last)) {
        flag('stuck-tall-composer', last, { height: last.composer.height, singleLineHeight });
      } else if (metrics.collapseMs > COLLAPSE_BUDGET_MS) {
        flag('delayed-composer-collapse', collapsed, { collapseMs: metrics.collapseMs });
      }
    }
  }

  if (['D1', 'D2', 'E1', 'E2', 'G1'].includes(scenario)) {
    for (const frame of frames) {
      if (moved(first?.translateY, frame.translateY)) {
        flag('composer-translate-y-shift', frame, { from: first.translateY, to: frame.translateY });
      }
      if (moved(first?.transcriptGap, frame.transcriptGap)) {
        flag('transcript-gap-shift', frame, { from: first.transcriptGap, to: frame.transcriptGap });
      }
    }
  }

  if (scenario === 'F1' && pinned(first)) {
    const arrival = frames.findIndex((frame) => frame.messagePresent);
    if (arrival >= 0) {
      // A virtualized row may mount one frame after its scroll extent changes.
      let start = arrival;
      if (
        arrival > 0 &&
        !pinned(frames[arrival - 1]) &&
        moved(first.scroll.height, frames[arrival - 1].scroll?.height)
      )
        start -= 1;
      const settled = frames.findIndex((frame, i) => i >= arrival && pinned(frame));
      metrics.rePinFrames = settled < 0 ? null : settled - start;
      const offBottom = frames.slice(start).filter((frame) => frame.scroll && !pinned(frame));
      for (const frame of offBottom) {
        flag('scroll-repin-lag', frame, { bottomGap: frame.scroll.bottomGap });
      }
    }
  }

  if (scenario === 'F2' && first?.anchor && frames.some((sample) => sample.messagePresent)) {
    // The row can move before the incoming message or unread badge paints.
    for (const frame of frames.slice(1)) {
      if (!frame.anchor || moved(first.anchor.top, frame.anchor.top)) {
        flag('reading-anchor-shift', frame, {
          from: first.anchor.top,
          to: frame.anchor?.top ?? null,
        });
      }
    }
  }

  const counts = {};
  for (const { kind } of anomalies) counts[kind] = (counts[kind] ?? 0) + 1;
  return { frameCount: frames.length, metrics, counts, anomalies };
}
