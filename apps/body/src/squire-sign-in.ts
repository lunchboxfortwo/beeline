/**
 * Whether the agent's own Squire browser session is signed in to an app.
 * Check the URL and the controls reported by Squire's browser observation.
 */
import { urlBelongsToApp } from '@beeline/api-contract/app-connections';

type SquireCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
type Page = {
  url?: unknown;
  elements?: ReadonlyArray<{
    visible?: boolean;
    inputType?: string;
    ariaLabel?: string;
    labelText?: string;
    visibleText?: string;
  }>;
  title?: unknown;
  truncated?: boolean;
  restricted?: boolean;
  stage?: unknown;
  safe_table?: unknown;
};

function showsSignIn(page: Page): boolean {
  const signIn = /\b(?:sign[\s-]+(?:in|up)|log[\s-]+in|login)\b/i;
  if (Array.isArray(page.elements)) {
    return (typeof page.title === 'string' && signIn.test(page.title)) ||
      page.elements.some(element => element?.visible !== false &&
        (element?.inputType === 'password' ||
          [element?.ariaLabel, element?.labelText, element?.visibleText]
            .some(label => typeof label === 'string' && signIn.test(label))));
  }
  // Older observations can still arrive from a mounted legacy tool.
  return page.stage === 'auth' || Array.isArray(page.safe_table) && page.safe_table.some((row) =>
    Array.isArray(row) && typeof row[2] === 'string' &&
    row[2].split('|').some((fact) => fact === 'a=login' || fact === 'a=signup'));
}

/** The page URL when one Squire MCP result shows a login page or sign-in controls. */
export function squireSignedOutUrl(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.find((entry) => entry?.type === 'text' && typeof entry.text === 'string')?.text as string | undefined;
  if (!text || text.length > 2_000_000 || !text.trimStart().startsWith('{')) return undefined;
  let payload: (Page & { value?: Page }) | null;
  try { payload = JSON.parse(text); } catch { return undefined; }
  const page = payload?.value ?? payload;
  return typeof page?.url === 'string' && showsSignIn(page) ? page.url : undefined;
}

/**
 * Open a page only a signed-in user can open in a fresh Squire session. A
 * signed-out session is redirected away from it or shown sign-in controls.
 * The page must be on the app's own site. Any failure reads as signed out.
 */
export async function squireSessionSignedIn(call: SquireCall, signedInUrl: string, appKey: string): Promise<boolean> {
  if (!urlBelongsToApp(signedInUrl, appKey)) return false;
  // A home page is public; only a deeper page proves a signed-in session.
  const path = new URL(signedInUrl).pathname.replace(/\/+$/, '');
  if (!path) return false;
  try {
    const result = await call('repl', {
      url: signedInUrl, code: 'return await page.observe();', close: true,
    }) as { ok?: boolean; closed?: boolean; needsOwnerAction?: unknown; value?: Page };
    const page = result?.value;
    return result?.ok === true && result.closed === true && !result.needsOwnerAction &&
      typeof page?.url === 'string' && Array.isArray(page.elements) && !page.restricted &&
      !page.truncated && urlBelongsToApp(page.url, appKey)
      && `${new URL(page.url).pathname.replace(/\/+$/, '')}/`.startsWith(`${path}/`)
      && !showsSignIn(page);
  } catch {
    return false;
  }
}
