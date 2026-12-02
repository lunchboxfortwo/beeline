import type { IncomingMessage } from 'node:http';

export type BrowserErrorPage = { title: string; message: string };

/** A link that is past its ten-minute lifetime and a tampered link are the same 403, by design. */
export const LINK_INVALID_PAGE: BrowserErrorPage = {
  title: 'This link has expired or is not valid',
  message: 'Open in browser links work for 10 minutes. Reopen the file from Beeline to get a new link.',
};
export const MEDIA_EXPIRED_PAGE: BrowserErrorPage = {
  title: 'This file has expired',
  message: 'The file was removed after its storage period ended, so it can no longer be opened.',
};
export const MEDIA_NOT_FOUND_PAGE: BrowserErrorPage = {
  title: 'This file is not available',
  message: 'The file was deleted or has not finished uploading. Reopen it from Beeline to try again.',
};
export const PLAY_UNAVAILABLE_PAGE: BrowserErrorPage = {
  title: 'This interactive link is unavailable',
  message: 'The link has expired or is not valid. Close it and reopen the artifact from Beeline.',
};

/**
 * Browsers navigating to a link accept text/html; API clients do not. A
 * `text/html;q=0` range is an explicit refusal, so it does not count.
 */
export function wantsHtml(request: IncomingMessage): boolean {
  return (request.headers.accept ?? '').split(',').some((range) => {
    const [type, ...params] = range.split(';').map((part) => part.trim().toLowerCase());
    if (type !== 'text/html') return false;
    const q = params.find((param) => /^q\s*=/.test(param));
    return q === undefined || Number(q.slice(q.indexOf('=') + 1).trim()) > 0;
  });
}

/** Headers for the error page outside the game origin, which keeps its own policy. */
export const ERROR_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const;

/**
 * Inline HTML and CSS only: the game origin forbids external fonts and the
 * page carries no script. Never put request data (ids, tokens) in the page.
 */
export function browserErrorPage({ title, message }: BrowserErrorPage): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${title} · Beeline</title>
<style>
:root{--canvas:#fafaf9;--raised:#f5f5f4;--border:#e7e5e4;--ink:#1c1917;--secondary:#44403c;--muted:#6b6560}
@media (prefers-color-scheme:dark){:root{--canvas:#171717;--raised:#222222;--border:#353535;--ink:#fafaf9;--secondary:#d6d3d1;--muted:#a8a29e}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--canvas);color:var(--ink)}
body{font-family:"Space Grotesk",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
main{width:100%;max-width:420px;background:var(--raised);border:1px solid var(--border);border-radius:3px;padding:24px}
.brand{margin:0 0 16px;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
h1{margin:0 0 8px;font-size:20px;line-height:1.3;font-weight:600}
p{margin:0;font-size:15px;line-height:1.5;color:var(--secondary)}
</style>
</head>
<body>
<main>
<p class="brand">Beeline</p>
<h1>${title}</h1>
<p>${message}</p>
</main>
</body>
</html>
`;
}
