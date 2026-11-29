import React from 'react';

type Handler = (...args: any[]) => void;
export type FakePan = {
  config: Record<string, unknown>;
  handlers: Record<'onStart' | 'onUpdate' | 'onEnd' | 'onFinalize', Handler>;
};

/**
 * Node tests have no gesture runtime: `Gesture.Pan()` records its configuration and callbacks,
 * and `GestureDetector` renders a host carrying the gesture so a test can drive it.
 */
export function gestureHandlerHosts() {
  const pan = () => {
    const gesture: Record<string, unknown> = { config: {}, handlers: {} };
    for (const name of ['enabled', 'runOnJS', 'shouldCancelWhenOutside', 'minDistance', 'activateAfterLongPress']) {
      gesture[name] = (value: unknown) => {
        (gesture.config as Record<string, unknown>)[name] = value;
        return gesture;
      };
    }
    for (const name of ['onStart', 'onUpdate', 'onEnd', 'onFinalize']) {
      gesture[name] = (fn: Handler) => {
        (gesture.handlers as Record<string, Handler>)[name] = fn;
        return gesture;
      };
    }
    return gesture;
  };
  return {
    Gesture: { Pan: pan },
    GestureDetector: (props: { children?: React.ReactNode }) =>
      React.createElement('GestureDetector', props, props.children),
  };
}

export type Box = [x: number, y: number, width: number, height: number];

/** Window boxes by testID, read through `measureInWindow` like native views. */
export function measuredNodes(boxes: () => Record<string, Box>, extra: Record<string, Record<string, unknown>> = {}) {
  return {
    createNodeMock: (element: { props?: { testID?: string } }) => {
      const id = element?.props?.testID ?? '';
      return {
        ...extra[id],
        measureInWindow: (cb: (...box: Box) => void) => {
          const box = boxes()[id];
          if (box) cb(...box);
        },
      };
    },
  };
}

/** Drives one row's drag gesture the way the gesture runtime would. */
export function dragGesture(root: any, id: string): FakePan {
  const detector = root.findAll(
    (node: any) =>
      node.type === 'GestureDetector' &&
      node.findAll((child: any) => child.props?.testID === `work-row-${id}`).length > 0,
  )[0];
  return detector.props.gesture as FakePan;
}
