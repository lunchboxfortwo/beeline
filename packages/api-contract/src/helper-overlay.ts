/** Ephemeral helper overlays are independent of durable reads and commands.
 * No client cache inventory or read-pass metadata enters this protocol. */
import type { RoomViewAgentTurn, RoomViewMessage } from './phone-types.js';

export const HELPER_OVERLAY_MAX_BYTES = 256 * 1024;
export const HELPER_OVERLAY_MAX_FRAME_BYTES = 256 * 1024;
export const ACTIVE_TOOL_LABELS = {
  build: 'Running build',
  command: 'Running command',
  read: 'Reading files',
  search: 'Searching',
  edit: 'Editing files',
  tool: 'Running tool',
} as const;

/** Longest command text a live tool step carries (matches the stored step's cap). */
export const ACTIVE_TOOL_COMMAND_MAX = 500;
export interface ActiveToolStep {
  readonly id: string;
  readonly kind: keyof typeof ACTIVE_TOOL_LABELS;
  /** Redacted command text for a running command or build, when the runtime sent one. */
  readonly command?: string;
  readonly progress?: number;
  readonly outcome?: 'success' | 'failure';
}
export interface HelperOverlayIdentity {
  readonly agentId: string;
  readonly roomId: string;
  readonly commandId: string;
  readonly turnId: string;
  readonly turnGeneration: string;
  readonly runGeneration: number;
  readonly kind: 'draft' | 'thought';
}
export interface HelperOverlayFrame extends HelperOverlayIdentity {
  readonly v: 1;
  readonly type: 'baseline' | 'append' | 'replace' | 'retract' | 'end';
  /** Monotone within command/turn generation, including harness run resets. */
  readonly revision: number;
  /** UTF-8 byte position in the acknowledged prior value. */
  readonly offset: number;
  readonly text: string;
  /** Current tool snapshot, alongside any public prose. */
  readonly activeTool?: ActiveToolStep;
  /** Committed server viewing revision, not a phone pass/cache certificate. */
  readonly viewingRevision: number;
}
export interface HelperOverlayMetadata extends HelperOverlayFrame {
  readonly connectionId: string;
  readonly connectionEpoch: number;
}
export interface HelperOverlayDemand {
  readonly v: 1;
  readonly roomId: string;
  readonly viewing: boolean;
  readonly viewingRevision: number;
}
export type HelperOverlayAck = {readonly accepted:true;readonly revision:number} |
  {readonly accepted:false;readonly reason:'gap'|'unviewed'|'stale'|'unavailable'};
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const integer=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=0;
export function readActiveToolStep(value: unknown): ActiveToolStep | undefined {
  if (!object(value) || typeof value.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.id) ||
      typeof value.kind !== 'string' || !Object.hasOwn(ACTIVE_TOOL_LABELS, value.kind) ||
      (value.outcome !== undefined && value.outcome !== 'success' && value.outcome !== 'failure') ||
      (value.progress !== undefined && (value.outcome !== undefined || !integer(value.progress) || value.progress > 100)) ||
      (value.command !== undefined && (typeof value.command !== 'string' || !value.command.trim() ||
        value.command.length > ACTIVE_TOOL_COMMAND_MAX))) return;
  return {
    id: value.id,
    kind: value.kind as ActiveToolStep['kind'],
    ...(value.command !== undefined ? { command: value.command as string } : {}),
    ...(value.progress !== undefined ? { progress: value.progress as number } : {}),
    ...(value.outcome !== undefined ? { outcome: value.outcome } : {}),
  };
}

export function readHelperOverlayFrame(value:unknown):HelperOverlayFrame|undefined {
  if(!object(value)||value.v!==1||!['baseline','append','replace','retract','end'].includes(String(value.type))||
    !['draft','thought'].includes(String(value.kind))||!integer(value.runGeneration)||!integer(value.revision)||value.revision===0||
    !integer(value.offset)||!integer(value.viewingRevision)||typeof value.text!=='string'||
    new TextEncoder().encode(value.text).length>HELPER_OVERLAY_MAX_BYTES)return;
  for(const key of ['agentId','roomId','commandId','turnId','turnGeneration'])
    if(typeof value[key]!=='string'||!value[key]||value[key].length>128)return;
  try{if(new TextEncoder().encode(JSON.stringify(value)).length>HELPER_OVERLAY_MAX_FRAME_BYTES-512)return;}catch{return;}
  if(value.type!=='append'&&value.offset!==0)return;
  const terminal = value.type === 'retract' || value.type === 'end';
  const activeTool = readActiveToolStep(value.activeTool);
  if (terminal && value.text !== '') return;
  if (value.activeTool !== undefined && (terminal || value.kind !== 'draft' || activeTool === undefined)) return;
  const { agentId, roomId, commandId, turnId, turnGeneration } = value as unknown as HelperOverlayIdentity;
  return {
    v: 1, agentId, roomId, commandId, turnId, turnGeneration,
    type: value.type as HelperOverlayFrame['type'], kind: value.kind as HelperOverlayIdentity['kind'],
    runGeneration: value.runGeneration, revision: value.revision, offset: value.offset,
    text: value.text, viewingRevision: value.viewingRevision,
    ...(activeTool !== undefined ? { activeTool } : {}),
  };
}
export function readHelperOverlayMetadata(value: unknown): HelperOverlayMetadata | undefined {
  if (!object(value) || typeof value.connectionId !== 'string' ||
      !integer(value.connectionEpoch) || value.connectionEpoch < 1) return;
  const frame = readHelperOverlayFrame({ ...value, text: '' });
  if (frame) return { ...frame, connectionId: value.connectionId, connectionEpoch: value.connectionEpoch };
}
export function readHelperOverlayDemand(value:unknown):HelperOverlayDemand|undefined {
  if(!object(value)||value.v!==1||typeof value.roomId!=='string'||!value.roomId||value.roomId.length>128||
    typeof value.viewing!=='boolean'||!integer(value.viewingRevision))return;
  return value as unknown as HelperOverlayDemand;
}
/** Split-surrogate/invalid UTF-8 boundaries are refused, never silently repaired. */
export function appendHelperOverlay(previous:string,offset:number,suffix:string):string|undefined {
  const bytes=new TextEncoder().encode(previous);
  if(offset!==bytes.length)return;
  const text=previous+suffix;
  if(new TextEncoder().encode(text).length>HELPER_OVERLAY_MAX_BYTES)return;
  // JSON can carry an unpaired UTF-16 surrogate; UTF-8 would replace it.
  for(const value of [previous,suffix])for(let i=0;i<value.length;i++){
    const unit=value.charCodeAt(i);
    if(unit>=0xd800&&unit<=0xdbff){const next=value.charCodeAt(++i);if(!(next>=0xdc00&&next<=0xdfff))return;}
    else if(unit>=0xdc00&&unit<=0xdfff)return;
  }
  return text;
}

export type LiveOverlay =
  | {
      readonly kind: 'draft';
      readonly key: string;
      readonly stableId: string;
      readonly agentPubkey: string;
      readonly requestId: string;
      readonly text?: string;
      readonly hasDraftText?: boolean;
      readonly activeTool?: ActiveToolStep;
      readonly closed: boolean;
      readonly createdAt: number;
    }
  | {
      readonly kind: 'thought';
      readonly key: string;
      readonly agentPubkey: string;
      readonly sessionId: string;
      readonly text?: string;
      readonly closed: boolean;
      readonly createdAt: number;
    }
  | {
      readonly kind: 'presence';
      readonly key: string;
      readonly agentPubkey: string;
      readonly status: 'online' | 'offline';
      readonly createdAt: number;
      readonly held?: boolean;
    };

/** Route-local ephemeral replacement; durable DTO fields are never patched. */
export function applyLiveOverlay(
  current: readonly LiveOverlay[],
  update: LiveOverlay,
): readonly LiveOverlay[] {
  if (update.kind === 'draft') {
    const at = current.findIndex(
      (item) => item.kind === 'draft' && item.agentPubkey === update.agentPubkey,
    );
    const previous = at < 0 ? undefined : (current[at] as Extract<LiveOverlay, { kind: 'draft' }>);
    const anchored =
      previous && previous.requestId === update.requestId
        ? { ...update, createdAt: previous.createdAt }
        : update;
    const replace = (next: LiveOverlay): readonly LiveOverlay[] =>
      at < 0 ? [...current, next] : current.map((item, index) => (index === at ? next : item));
    if (!update.closed) return replace(anchored);
    const text = update.text ?? previous?.text;
    if (!text) return at < 0 ? current : current.filter((_, index) => index !== at);
    return replace(
      previous ? { ...previous, text, closed: true } : { ...anchored, text, closed: true },
    );
  }
  const withoutKey = current.filter((item) => item.key !== update.key);
  if (update.kind === 'thought' && update.closed) return withoutKey;
  return [...withoutKey, update];
}

/** The overlays a transcript may still paint — a draft never outlives its turn (C108). */
export function visibleLiveOverlays(
  overlays: readonly LiveOverlay[],
  durable: readonly RoomViewMessage[],
  turns: readonly RoomViewAgentTurn[] = [],
): readonly LiveOverlay[] {
  const completed = new Set(
    durable.flatMap((message) =>
      message.presentation === 'message' && message.requestId
        ? [`${message.author.pubkey}:${message.requestId}`] : [],
    ),
  );
  const settled = new Set(
    turns.flatMap((turn) =>
      turn.status === 'complete' ? [`${turn.agentPubkey}:${turn.requestId}`] : [],
    ),
  );
  return overlays.filter((overlay) => {
    if (overlay.kind !== 'draft') return true;
    const turn = `${overlay.agentPubkey}:${overlay.requestId}`;
    return !completed.has(turn) && !settled.has(turn);
  });
}
