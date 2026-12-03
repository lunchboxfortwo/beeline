import type { ReactNode, RefObject } from 'react';
import type { TranscriptScrollList } from './transcript-navigation';

export type DesktopWindowBindings = {
  list: RefObject<TranscriptScrollList | null>;
  onVisible(ids: readonly string[]): void;
  onOpen(): void;
  onSize(force?: boolean): void;
  onProgrammaticScroll?(target: number): void;
  tailPinThreshold: number;
};
export type DesktopWindowProps = {
  ids: readonly string[];
  bindings: DesktopWindowBindings;
  before?: ReactNode;
  after?: ReactNode;
  onLayout?: () => void;
  render: (id: string) => ReactNode;
};

// Desktop transcripts only mount on web. Metro supplies the web implementation.
export function DesktopTranscriptWindow(_props: DesktopWindowProps) {
  return null;
}
