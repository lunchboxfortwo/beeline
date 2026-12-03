import type { ServerResponse } from 'node:http';
import { json } from './server.js';

export function routePublicGet(pathname: string, response: ServerResponse): boolean {
  if (pathname === '/robots.txt') {
    response.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=86400',
    });
    response.end('User-agent: *\nAllow: /$\nDisallow: /\n');
    return true;
  }
  if (pathname === '/healthz') {
    json(response, 200, { ok: true });
    return true;
  }
  return false;
}
