/** Unknown provenance and human-triggered commands never authorize this tool. */
export function nonhumanSilentWake(reason: unknown): boolean {
  return typeof reason === 'string' && [
    'report', 'order', 'resume', 'watched_corner', 'corner_check', 'corner_review_needed',
    'corner_review_dispatch', 'corner_merge_conflict', 'computer_activity',
    'schedule', 'subscribed_event', 'system', 'agent_tag', 'corner_objective',
    'corner_land', 'corner_merge_refused', 'corner_merge_unconfirmed',
    'corner_background_tool', 'corner_brief_revision', 'corner_closed',
    'joined', 'join_probe', 'tagged_lifecycle_retry', 'tagged_lifecycle_restart', 'corner_lifecycle',
  ].includes(reason);
}

/** A turn may end silently only when it answers at least one command and every command is a nonhuman wake. */
export function silenceAllowedFor(commands: readonly { readonly reason?: unknown }[]): boolean {
  return commands.length > 0 && commands.every(command => nonhumanSilentWake(command.reason));
}
