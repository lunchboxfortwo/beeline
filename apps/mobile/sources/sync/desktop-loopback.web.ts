const LOOPBACK_SERVER = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;

/**
 * The desktop shell sets this only when launched for a local sign-in check
 * (BEELINE_DESKTOP_LOOPBACK_SERVER). Only a loopback server is accepted.
 */
export function applyDesktopLoopbackServer(config: { buzzyMonolithUrl?: string }): void {
  const loopbackServer = (globalThis as { __BEELINE_LOOPBACK_SERVER__?: unknown }).__BEELINE_LOOPBACK_SERVER__;
  if (typeof loopbackServer === 'string' && LOOPBACK_SERVER.test(loopbackServer)) {
    config.buzzyMonolithUrl = loopbackServer;
  }
}
