import { decodeReleaseOutput } from './release-job-output.mjs';
import { mergeStoreBuilds } from './release-record.mjs';

const FLY_IMAGE = /^registry\.fly\.io\/[a-z0-9-]+:[A-Za-z0-9._-]+$/;
const OTA_BRANCH = /^(?:release-[A-Za-z0-9._-]+|production)$/;

function parseJsonOutput(value, label) {
  if (!value) return undefined;
  try {
    return decodeReleaseOutput(value, label);
  } catch {
    throw new Error(`${label} is not JSON`);
  }
}

/**
 * Folds what each finished job reported through its job outputs into the
 * release record: the server image (and the image it replaced), the phone OTA
 * branch, and any store build numbers. Job outputs live only inside this run;
 * the record is the one thing the next run reads.
 */
export function recordJobFacts(state, needs, { previous, runtimePins }) {
  const server = state.components.server;
  const serverOutputs = needs?.server?.outputs ?? {};
  if (server.selected && server.state === 'checked') {
    if (!FLY_IMAGE.test(serverOutputs.image_ref ?? '')) throw new Error('the server job reported no image');
    server.imageRef = serverOutputs.image_ref;
    // Rollback returns to the previous published release's image, never to
    // whatever the fleet ran before: that may be an attempt that deployed and
    // then failed elsewhere. Only a migrated record, which names no image,
    // falls back to the image the fleet replaced.
    const usable = (ref) => (FLY_IMAGE.test(ref ?? '') && ref !== server.imageRef ? ref : undefined);
    server.previousImageRef = usable(previous?.components?.server?.imageRef)
      ?? usable(serverOutputs.previous_image_ref)
      ?? usable(previous?.components?.server?.previousImageRef);
  }
  const ota = state.components['mobile-ota'];
  if (ota.selected && ota.state === 'checked') {
    const job = ['mobile_ota', 'mobile_ota_after_proof'].find((name) => needs?.[name]?.result === 'success');
    const outputs = needs[job].outputs ?? {};
    if (!OTA_BRANCH.test(outputs.ota_branch ?? '')) throw new Error('the mobile OTA job reported no branch');
    ota.otaBranch = outputs.ota_branch;
    ota.previousOtaBranch = previous?.components?.['mobile-ota']?.otaBranch ?? 'production';
    if (ota.previousOtaBranch === ota.otaBranch) ota.previousOtaBranch = previous?.components?.['mobile-ota']?.previousOtaBranch;
    ota.otaTargets = (outputs.ota_targets ?? '').split(',').filter(Boolean);
    const storeRuntime = parseJsonOutput(outputs.store_runtime, 'store_runtime');
    if (storeRuntime) state.storeRuntime = { ...state.storeRuntime, previouslyLive: storeRuntime.previouslyLive ?? [] };
  }
  if (state.channel && state.components['mobile-native'].selected && state.components['mobile-native'].state === 'checked')
    state.components['mobile-native'].storeTrack = 'beta';
  const previouslyLive = state.storeRuntime?.previouslyLive ?? previous?.storeRuntime?.previouslyLive ?? [];
  const observedBuilds = previouslyLive
    .filter(build => build.observedLiveAt && build.buildNumber && build.evidence)
    .map(({ platform, buildNumber, runtimeVersion, evidence }) => ({ platform, buildNumber, runtimeVersion, evidence }));
  // Store builds this release uploaded become known OTA runtimes once live.
  const uploadedBuilds = [];
  for (const [platform, job, key] of [['android', 'mobile_native_android', 'version_code']]) {
    const buildNumber = needs?.[job]?.result === 'success' ? needs[job].outputs?.[key] : '';
    if (!buildNumber || !/^\d+$/.test(runtimePins[platform] ?? '')) continue;
    uploadedBuilds.push({ platform, buildNumber: String(buildNumber), runtimeVersion: runtimePins[platform], evidence: `${state.version} (${state.sourceSha})` });
  }
  const builds = mergeStoreBuilds(state.storeRuntime?.builds ?? previous?.storeRuntime?.builds ?? [], uploadedBuilds, observedBuilds);
  state.storeRuntime = { builds, previouslyLive };
}
