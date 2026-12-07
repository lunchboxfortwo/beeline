/** Keep local history navigable while the live read supplies agent profiles. */
export function withoutStoredAgentProfiles<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutStoredAgentProfiles) as T;
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const fields = Object.fromEntries(Object.entries(record)
    .map(([key, item]) => [key, withoutStoredAgentProfiles(item)]));
  if (fields.kind === 'agent' && (typeof fields.pubkey === 'string' || typeof fields.id === 'string')) {
    fields.name = 'Agent';
    delete fields.handle;
    delete fields.avatar;
    delete fields.face;
  }
  if (fields.soul && typeof fields.soul === 'object' && (fields.kind === 'agent' || fields.agent)) {
    const { avatar: _avatar, ...soul } = fields.soul as Record<string, unknown>;
    fields.soul = { ...soul, name: 'Agent' };
    delete fields.avatarGenerationId;
  }
  if (typeof fields.agentId === 'string') {
    if (typeof fields.agentName === 'string') fields.agentName = 'Agent';
    delete fields.agentHandle;
    delete fields.agentAvatar;
  }
  return fields as T;
}
