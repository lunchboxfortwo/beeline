import { space } from '@beeline/design-tokens';

/** Shared fixed-height in-flow status band geometry across phone, narrow web, and desktop. */
export const TURN_LINE_ROW_MIN_HEIGHT = space.lg;
export const TURN_LABEL_LINE_HEIGHT = 18;
export const COMPOSER_TOP_GAP = TURN_LABEL_LINE_HEIGHT;
export const TURN_LINE_BAR_MARGIN_BOTTOM = COMPOSER_TOP_GAP / 2;
export const TURN_LINE_BOX_HEIGHT = TURN_LINE_ROW_MIN_HEIGHT + TURN_LINE_BAR_MARGIN_BOTTOM;

/** Ordinary transcript tail breathing room above the fixed in-flow status band. */
export const TRANSCRIPT_TAIL_PADDING = space.sm;
