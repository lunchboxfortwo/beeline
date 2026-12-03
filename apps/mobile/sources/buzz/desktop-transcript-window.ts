import type { ReactNode, RefObject } from 'react';

export type DesktopWindowBindings = {
  viewport: RefObject<HTMLElement | null>;
  reveal: RefObject<((index: number, align: 'top' | 'center') => void) | null>;
};
export type DesktopWindowProps = {
  ids: readonly string[];
  bindings: DesktopWindowBindings;
  render: (id: string) => ReactNode;
};

// Metro resolves the windowed DOM implementation on web.
export function DesktopTranscriptWindow({ ids, render }: DesktopWindowProps) {
  return ids.map(render);
}
