import { pathToFileURL } from 'node:url';

export async function notifyFeedbackRelease({
  version, sha, secret, fetchImpl = fetch,
}) {
  if (!version || !/^[a-f0-9]{40}$/.test(sha ?? '') || !secret)
    throw new Error('Feedback release notification requires a version, source SHA and notify secret');
  const origin = 'https://server.usebeeline.app';
  const current = await fetchImpl(`${origin}/version`, { signal: AbortSignal.timeout(12_000) });
  if (!current.ok) throw new Error(`Could not read production version (HTTP ${current.status})`);
  const serving = await current.json();
  if (serving.version !== version || serving.sourceSha !== sha) {
    console.log(`Feedback notices deferred: production is serving ${serving.version}@${serving.sourceSha}`);
    return;
  }
  const response = await fetchImpl(`${origin}/v1/releases/feedback-shipped`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ version, sha }),
    signal: AbortSignal.timeout(120_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Could not send feedback notices (HTTP ${response.status})`);
  const { notified } = await response.json();
  console.log(`Feedback notices sent: ${notified}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  notifyFeedbackRelease({
    version: process.env.RELEASE_VERSION,
    sha: process.env.RELEASE_SHA,
    secret: process.env.BEELINE_RELEASE_NOTIFY_SECRET,
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
