const RETIRED_AGENT_NOTICES: readonly string[] = [
  'I lost my connection to the relay — reconnecting.',
  "I can't reach my model — my host's credentials need a refresh.",
  "My coding backend won't start — the host may need attention.",
  "I can't get to this room's repo — check the repo link or my access.",
  "I've hit a usage limit for now.",
  'Still working on this — my coding backend is taking longer than usual to respond.',
];

const RETIRED = new Set(RETIRED_AGENT_NOTICES);
const ATTACHMENT_ENOENT_NOTICE = /^Attachment unavailable:[\s\S]*ENOENT[\s\S]*realpath '\/proc\//;
const MODEL_UNAVAILABLE_TITLE = /^Model(?: validation)? unavailable · /;
const MODEL_UNAVAILABLE_RECOVERY: readonly string[] = [
  'Open this agent’s settings, choose a value from the live model catalog, then restart the agent.',
  'Restore access to the selected harness and its live catalog, then restart the agent.',
];

/** Whole-message only: a real response may legitimately quote a notice. */
export function isRetiredAgentNotice(text: string): boolean {
  const trimmed = text.trim();
  if (RETIRED.has(trimmed) || ATTACHMENT_ENOENT_NOTICE.test(trimmed)) return true;
  if (!MODEL_UNAVAILABLE_TITLE.test(trimmed)) return false;
  return MODEL_UNAVAILABLE_RECOVERY.some((line) => trimmed.endsWith(line));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function keepMessage(value: unknown): boolean {
  return !isRecord(value) || typeof value.text !== 'string' || !isRetiredAgentNotice(value.text);
}

function withoutRetiredMessages(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const kept = value.filter(keepMessage);
  return kept.length === value.length ? value : kept;
}

function withoutRetiredPreview(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.latestMessage) || keepMessage(value.latestMessage)) {
    return value;
  }
  const { latestMessage: _retired, ...kept } = value;
  return kept;
}

/**
 * Removes retired daemon prose from an already-persisted server response.
 * Fresh responses are filtered by the server indexer; this cache floor keeps
 * an OTA from painting old rows before that first revalidation completes.
 */
export function stripRetiredAgentNotices<T>(surface: T): T {
  if (!isRecord(surface)) return surface;
  let next: Record<string, unknown> | undefined;
  const replace = (key: string, value: unknown) => {
    if (value === surface[key]) return;
    next ??= { ...surface };
    next[key] = value;
  };

  replace('messages', withoutRetiredMessages(surface.messages));
  replace('briefing', withoutRetiredMessages(surface.briefing));

  const storedChats = surface.chats;
  if (Array.isArray(storedChats)) {
    const chats = storedChats.map(withoutRetiredPreview);
    if (chats.some((chat, index) => chat !== storedChats[index])) replace('chats', chats);
  }
  const storedCorners = surface.corners;
  if (Array.isArray(storedCorners)) {
    const corners = storedCorners.map(withoutRetiredPreview);
    if (corners.some((corner, index) => corner !== storedCorners[index])) {
      replace('corners', corners);
    }
  }
  return (next ?? surface) as T;
}
