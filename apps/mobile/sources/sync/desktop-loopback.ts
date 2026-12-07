/**
 * Native builds never read a desktop loopback server: the production bundle
 * check requires the monolith origin to be the compiled constant.
 */
export function applyDesktopLoopbackServer(_config: { buzzyMonolithUrl?: string }): void {}
