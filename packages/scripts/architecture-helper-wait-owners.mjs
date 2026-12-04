/**
 * The owner's D1 decision (2026-11-23) moves the remaining helper waits into
 * named owners in one exact landing: the six wait.ts primitives and the D3
 * granted-command limit, with exactly the owned sinks they hold. Only this
 * before -> after pair is accepted; every other boundary stays frozen, so any
 * later widening fails again.
 */
const HELPER_WAIT_OWNER_LANDING = {
  before: {
    owners: ['apps/body/src/wait.ts', 'apps/body/src/agent-runner.ts'],
    ownerFunctions: {
      'apps/body/src/wait.ts': ['ask', 'runOwned', 'tryLock'],
      'apps/body/src/agent-runner.ts': ['armIdle'],
    },
    ownerSites: 18,
  },
  after: {
    owners: [
      'apps/body/src/wait.ts',
      'apps/body/src/agent-runner.ts',
      'apps/body/src/grant-runner.ts',
    ],
    ownerFunctions: {
      'apps/body/src/wait.ts': [
        'ask',
        'runOwned',
        'tryLock',
        'answer',
        'listen',
        'connect',
        'watchChanges',
        'launchDetached',
        'onEnd',
      ],
      'apps/body/src/agent-runner.ts': ['armIdle'],
      'apps/body/src/grant-runner.ts': ['grantCommandLimit'],
    },
    ownerSites: 26,
  },
};
export const HELPER_WAIT_OWNER_KEYS = ['owners', 'ownerFunctions', 'ownerSites'];

function matchesOwners(candidate, manifest) {
  return HELPER_WAIT_OWNER_KEYS.every(
    (key) => JSON.stringify(candidate[key] ?? null) === JSON.stringify(manifest[key]),
  );
}

function landsHelperWaitOwners(was, rule, boundaryKeys) {
  return (
    was.id === 'helper.waits' &&
    matchesOwners(was, HELPER_WAIT_OWNER_LANDING.before) &&
    matchesOwners(rule, HELPER_WAIT_OWNER_LANDING.after) &&
    boundaryKeys.filter((key) => !HELPER_WAIT_OWNER_KEYS.includes(key)).every(
      (key) => JSON.stringify(was[key] ?? null) === JSON.stringify(rule[key] ?? null),
    )
  );
}

/** Admit one machine heartbeat interval while keeping all other wait boundaries fixed. */
const link = 'apps/body/src/live-link.ts';
const MACHINE_HEARTBEAT_OWNERS = {
  owners: [...HELPER_WAIT_OWNER_LANDING.after.owners, link],
  ownerFunctions: { ...HELPER_WAIT_OWNER_LANDING.after.ownerFunctions, [link]: ['#connect'] },
  ownerSites: 27,
};

function landsMachineHeartbeat(was, rule, boundaryKeys) {
  if (
    was.id !== 'helper.waits' ||
    was.total !== 0 ||
    rule.total !== 0 ||
    !matchesOwners(was, HELPER_WAIT_OWNER_LANDING.after)
  )
    return false;
  const admitted = { ...was, ...MACHINE_HEARTBEAT_OWNERS };
  return boundaryKeys.every(
    (key) => JSON.stringify(rule[key] ?? null) === JSON.stringify(admitted[key] ?? null),
  );
}

/** Admit the session bridge's single retry timer after a member stream closes. */
function landsMemberStreamRetry(was, rule, boundaryKeys) {
  const bridge = 'apps/body/src/session-join/bridge.ts';
  if (
    was.id !== 'helper.waits' ||
    was.total !== 0 ||
    rule.total !== 0 ||
    !matchesOwners(was, MACHINE_HEARTBEAT_OWNERS)
  )
    return false;
  const admitted = {
    ...was,
    owners: [...was.owners, bridge],
    ownerFunctions: { ...was.ownerFunctions, [bridge]: ['scheduleMemberStreamRetry'] },
    ownerSites: 28,
  };
  return boundaryKeys.every(
    (key) => JSON.stringify(rule[key] ?? null) === JSON.stringify(admitted[key] ?? null),
  );
}

export function landsHelperWaitOwnerChange(was, rule, boundaryKeys) {
  return landsHelperWaitOwners(was, rule, boundaryKeys) ||
    landsMachineHeartbeat(was, rule, boundaryKeys) ||
    landsMemberStreamRetry(was, rule, boundaryKeys);
}
