import { describe, expect, it } from 'vitest';
import {
  COMPOSER_TOP_GAP,
  TRANSCRIPT_TAIL_PADDING,
  TURN_LABEL_LINE_HEIGHT,
  TURN_LINE_BAR_MARGIN_BOTTOM,
  TURN_LINE_BOX_HEIGHT,
  TURN_LINE_ROW_MIN_HEIGHT,
} from './room-bottom-chrome';

describe('unified in-flow thinking status band geometry', () => {
  it('reserves one fixed-height row and bottom gap above the composer', () => {
    expect(TURN_LINE_ROW_MIN_HEIGHT).toBe(24);
    expect(TURN_LABEL_LINE_HEIGHT).toBe(18);
    expect(COMPOSER_TOP_GAP).toBe(TURN_LABEL_LINE_HEIGHT);
    expect(TURN_LINE_BAR_MARGIN_BOTTOM).toBe(9);
    expect(TURN_LINE_BOX_HEIGHT).toBe(TURN_LINE_ROW_MIN_HEIGHT + TURN_LINE_BAR_MARGIN_BOTTOM);
  });

  it('pairs the in-flow status band with ordinary transcript tail breathing room', () => {
    expect(TRANSCRIPT_TAIL_PADDING).toBe(8);
    expect(TURN_LINE_BOX_HEIGHT).toBeGreaterThan(TURN_LABEL_LINE_HEIGHT);
  });
});
