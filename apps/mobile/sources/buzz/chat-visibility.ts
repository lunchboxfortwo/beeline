import { WORKSPACE_LABEL } from './vocabulary';

// Chats are public to the whole workspace or private (spec decision 4).
export const CHAT_VISIBILITY_LABELS = { public: 'Public', 'invite-only': 'Private' } as const;

export type ChatVisibility = keyof typeof CHAT_VISIBILITY_LABELS;

/** One line on what switching a chat to this visibility does. */
export const CHAT_VISIBILITY_EFFECTS: Record<ChatVisibility, string> = {
    public: `Anyone in the ${WORKSPACE_LABEL} can find and join.`,
    'invite-only': 'Existing members keep their access.',
};
