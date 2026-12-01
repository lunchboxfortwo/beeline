import type { RouterCommandIdentity } from './router-command.js';
import type { PhoneOperationMap } from './phone-operations.js';

/** Requests share the phone's authenticated live socket with subscription frames. */
export type PhoneRequestFrame<Name extends keyof PhoneOperationMap = keyof PhoneOperationMap> = { [Op in Name]: {
  readonly t: 'req';
  readonly id: string;
  readonly op: Op;
  readonly args: PhoneOperationMap[Op]['input'];
  readonly command?: RouterCommandIdentity;
  readonly diagnostic?: { deviceId: string; sessionId: string; viewId: string; actionId: string; requestId: string };
} }[Name];

export type PhoneResponseFrame<Result = unknown> =
  | { readonly t: 'res'; readonly id: string; readonly ok: true; readonly result: Result }
  | { readonly t: 'res'; readonly id: string; readonly ok: false; readonly error: {
      readonly code: string; readonly message: string; readonly retryable: boolean;
    } };

/** Live socket Room subscription request; optional `sinceWatermarks` replays committed gaps. */
export type PhoneSubscribeFrame = {
  readonly type: 'subscribe';
  readonly roomId?: string;
  readonly roomIds?: readonly string[];
  readonly sidebarPreviews?: boolean;
  readonly roomStateProjections?: boolean;
  readonly sinceWatermarks?: Readonly<Record<string, string>>;
};

/** Live socket Room subscription acknowledgement carrying the viewer's current coverage watermark. */
export type PhoneSubscribedFrame = {
  readonly type: 'subscribed';
  readonly roomId: string;
  readonly coverageWatermark?: string;
};
