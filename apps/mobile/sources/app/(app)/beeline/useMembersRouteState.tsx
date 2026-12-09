import { useSurfaceFocus } from '@/buzz/use-surface-focus';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import { useTextDraft } from '@/buzz/use-text-draft';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { isAgentDetailView, isAllowedAgentModelConfigCategory, isWorkspaceView, type AgentDetailView } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity, type Identity } from '@/auth/buzz-identity-storage';
import { MonolithRigTransport } from '@/sync/transport';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import { RoomViewClient } from '@/sync/transport/room-view-client';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { useSurfaceSnapshot } from '@/buzz/use-shared-surface';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { watchWorkspace } from '@/buzz/workspace-watch';
import { workspaceRecordScope } from '@/buzz/workspace-records';
import { effortConfigAxis } from '@/buzz/agent-model-picker';
import { MembersAction, first, newerConfigVersion, ownerByline, ModelAxisKind } from './members';

export function useMembersRouteState(
  workspaceIdOverride: string | undefined,
  profileAgentId: string | undefined,
) {
  const focused = useSurfaceFocus();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  useLatencyRouteFrame('/beeline/members');
  const params = useLocalSearchParams<{
    communityId?: string | string[];
    roomId?: string | string[];
  }>();
  const navigation = useNavigation();
  const workspaceId = workspaceIdOverride ?? first(params.communityId);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [relayUrl, setRelayUrl] = useState<string | null>(null);
  const [localAgentId, setLocalAgentId] = useState<string | null>(null);
  const workspaceAddress = useMemo(
    () =>
      identity && relayUrl && workspaceId
        ? surfaceAddress(relayUrl, identity.publicKey, '/workspace/:id', { workspaceId })
        : null,
    [identity?.publicKey, relayUrl, workspaceId],
  );
  const agentId = profileAgentId ?? localAgentId;
  const agentAddress = useMemo(
    () =>
      identity && relayUrl && workspaceId && agentId
        ? surfaceAddress(relayUrl, identity.publicKey, '/workspace/:id/agents/:agentId', {
            workspaceId,
            agentPubkey: agentId,
          })
        : null,
    [identity?.publicKey, relayUrl, workspaceId, agentId],
  );

  const cachedWorkspace=useSurfaceSnapshot((workspaceAddress),isWorkspaceView);
  const surface=(cachedWorkspace);

  const cachedAgent = useSurfaceSnapshot((agentAddress), isAgentDetailView);

  const selectedAgent = (cachedAgent);
  const setSelectedAgent = (value: AgentDetailView | null) => {

    if (!value) {
      setLocalAgentId(null);
      return;
    }
    setLocalAgentId(value.agent.identity.pubkey);
    if (identity && relayUrl && workspaceId)
      void mobileSurfaceCache.write(
        surfaceAddress(relayUrl, identity.publicKey, '/workspace/:id/agents/:agentId', {
          workspaceId,
          agentPubkey: value.agent.identity.pubkey,
        }),
        value,
        isAgentDetailView,
      );
  };
  useLatencyRouteFrame(
    profileAgentId ? '/beeline/agent-profile' : '/beeline/members',
    profileAgentId ? selectedAgent !== null : surface !== null,
    true,
  );
  const [editingAgentSoul, setEditingAgentSoul] = useState(false);
  const [agentHandleDraft, setAgentHandleDraft, handleDraft] = useTextDraft(
    selectedAgent ? `agent-handle:${workspaceId}:${selectedAgent.agent.identity.pubkey}` : null,
    '',
  );
  const [agentSoulDraft, setAgentSoulDraft, soulDraft] = useTextDraft(
    selectedAgent ? `agent-soul:${workspaceId}:${selectedAgent.agent.identity.pubkey}` : null,
    '',
  );
  const [openModelAxis, setOpenModelAxis] = useState<ModelAxisKind | null>(null);
  const [modelSearchQuery, setModelSearchQuery] = useTextDraft(
    `model-search:${workspaceId}:${selectedAgent?.agent.identity.pubkey ?? ''}`,
    '',
  );
  const [modelAppliesNote, setModelAppliesNote] = useState<ModelAxisKind | null>(null);
  const [modelAxisError, setModelAxisError] = useState<ModelAxisKind | null>(null);
  const modelAppliesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [working, setWorking] = useState<MembersAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [yoloError, setYoloError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  // The profile retries on reconnect. The route retry counters are fixed.
  const retryGeneration = 0;
  const profileRetryGeneration = 0;
  const agentRequestGenerationRef = useRef(0);
  const allowProfileNavigationRef = useRef(false);
  const waitingForEffortCatalogRef = useRef(false);
  const latestConfigVersionRef = useRef<string | undefined>(undefined);
  const pendingConfigWriteRef = useRef(false);
  const queuedConfigVersionRef = useRef<string | undefined>(undefined);
  latestConfigVersionRef.current = selectedAgent?.configVersion;
  const ownsSelectedAgent = selectedAgent?.access?.owner?.id === identity?.publicKey;
  const canRemoveSelectedAgent = (ownsSelectedAgent || Boolean(surface?.viewer.permissions.manage));
  const recordScope =
    identity && relayUrl && workspaceId
      ? workspaceRecordScope(relayUrl, identity.publicKey, workspaceId)
      : null;
  const selectedAgentOwnerByline = selectedAgent?.owner
    ? ownerByline(selectedAgent.owner)
    : undefined;

  const readAgent = async (agentPubkey: string): Promise<AgentDetailView> => {
    const generation = agentRequestGenerationRef.current;
    if (!focusedRef.current || AppState.currentState === 'background' || AppState.currentState === 'inactive' || !identity || !relayUrl || !workspaceId) throw new Error('Workspace identity is unavailable');
    const value = await new RoomViewClient({ baseUrl: relayUrl, identity }).agent(
      workspaceId,
      agentPubkey,
    );
    if (generation !== agentRequestGenerationRef.current) return value;
    const address = surfaceAddress(relayUrl, identity.publicKey, '/workspace/:id/agents/:agentId', {
      workspaceId,
      agentPubkey,
    });
    await mobileSurfaceCache.write(address, value, isAgentDetailView);
    return value;
  };

  const applyAgentReceipt = (value: AgentDetailView) => {
    agentRequestGenerationRef.current += 1;
    latestConfigVersionRef.current = value.configVersion;
    const queued = queuedConfigVersionRef.current;
    queuedConfigVersionRef.current = undefined;
    if ((queued) && newerConfigVersion(queued, value.configVersion))
      void readAgent(value.agent.identity.pubkey).catch(() => undefined);
    // The one write: the Workspace records hear it and update the roster row.
    setSelectedAgent(value);
  };

  const finishConfigWrite = (agentId: string) => {
    pendingConfigWriteRef.current = false;
    const queued = queuedConfigVersionRef.current;
    queuedConfigVersionRef.current = undefined;
    if ((queued) && newerConfigVersion(queued, latestConfigVersionRef.current))
      void readAgent(agentId).catch(() => undefined);
  };

  useEffect(() => {
    if ((!focused) || !agentId || !identity || !relayUrl) return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    void sharedLiveConnection()
      .register([], (event) => {
        if (cancelled || AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
        const live = event.monolithLive;
        if (!(
          (live.type === 'resource-change' &&
            live.resource === 'agent' &&
            (!live.resourceId || live.resourceId === agentId)) ||
          (live.type === 'invalidate' && live.roomId === '' && live.reason === 'reconnect')
        ))
          return;
        if (live.type === 'resource-change' && live.version) {
          if (!newerConfigVersion(live.version, latestConfigVersionRef.current)) return;
          if (pendingConfigWriteRef.current) {
            if (newerConfigVersion(live.version, queuedConfigVersionRef.current))
              queuedConfigVersionRef.current = live.version;
            return;
          }
        }
        void readAgent(agentId)
          .then((detail) => {
            if (!waitingForEffortCatalogRef.current) return;
            const effort = effortConfigAxis(
              detail.catalog.filter(
                (candidate) =>
                  isAllowedAgentModelConfigCategory(candidate.category, candidate.id) &&
                  candidate.options.length > 0,
              ),
            );
            const model = detail.catalog.find((axis) => axis.category === 'model')?.currentValue;
            const selected = detail.selected?.model ?? detail.runtimeSelection?.model;
            if (model && selected && model !== selected) return;
            if (!model) return;
            waitingForEffortCatalogRef.current = false;
            setWorking(null);
            if (effort) setOpenModelAxis('effort');
          })
          .catch((reason) => {
            if (!cancelled) setError(appReadErrorCopy(reason));
          });
      })
      .then((release) => {
        if (cancelled) release();
        else stop = release;
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [focused, identity, relayUrl, agentId]);

  const writeClient = async () => {
    if (!identity || !relayUrl) throw new Error('Workspace identity is unavailable');
    return new MonolithRigTransport(identity);
  };

  useEffect(() => {
    if (!focused || !workspaceId) return;
    let cancelled = false;
    let stopWatch: (() => void) | undefined;
    let readWorkspace: (() => Promise<void>) | undefined;
    void (async () => {
      const [nextIdentity, nextRelayUrl] = await Promise.all([
        loadBuzzIdentity(),
        getEffectiveRelayUrl(),
      ]);
      if (!nextIdentity) {
        router.replace('/beeline/onboarding');
        return;
      }
      const address = surfaceAddress(nextRelayUrl, nextIdentity.publicKey, '/workspace/:id', {
        workspaceId,
      });
      const cached = await mobileSurfaceCache.read(address, isWorkspaceView);
      if (cancelled) return;
      if ((profileAgentId && !cached)) {
        // A direct profile open needs both authority and detail, but one wire
        // response writes the two existing keyed entries for later visits.
        const profile = await monolithPhoneOperation('readAgentProfile', {
          workspaceId,
          agentId: profileAgentId,
        });
        if (cancelled) return;
        await Promise.all([
          mobileSurfaceCache.write(address, profile.workspace, isWorkspaceView),
          mobileSurfaceCache.write(
            surfaceAddress(nextRelayUrl, nextIdentity.publicKey, '/workspace/:id/agents/:agentId', {
              workspaceId,
              agentPubkey: profileAgentId,
            }),
            profile.agent,
            isAgentDetailView,
          ),
        ]);
      }
      if (cancelled) return;
      setIdentity((current) =>
        current?.publicKey === nextIdentity.publicKey ? current : nextIdentity,
      );
      setRelayUrl(nextRelayUrl);

      // Keep the Workspace entry current for the profile's removal permissions.
      const http = new RoomViewClient({ baseUrl: nextRelayUrl, identity: nextIdentity });
      readWorkspace = async () => {
        if (cancelled) return;
        try {
          if (!focusedRef.current) return;
          const value = await mobileSurfaceCache.fetch(address, isWorkspaceView, () =>
            http.workspace(workspaceId),
          );
          if (cancelled) return;

          // Null: a newer write or an eviction overtook the read; the entry
          // listener already painted whatever is current.
          if (!value) return;
          setWorkspaceError(null);
        } catch (reason) {
          if (!cancelled) setWorkspaceError(appReadErrorCopy(reason));
        }
      };
      const watch = watchWorkspace(
        nextIdentity,
        nextRelayUrl,
        workspaceId,
        () => void readWorkspace?.(),
        (reason) => setWorkspaceError(appReadErrorCopy(reason)),
      );
      stopWatch = watch.release;
      await watch.ready;
      if (cancelled) return;
      if ((!profileAgentId)) await readWorkspace();
    })().catch((reason) => {
      if (!cancelled) setWorkspaceError(appReadErrorCopy(reason));
    });
    return () => {
      cancelled = true;
      agentRequestGenerationRef.current += 1;
      stopWatch?.();
    };
  }, [focused, retryGeneration, workspaceId, profileAgentId]);

  const closeAgentSettings = () => {
    agentRequestGenerationRef.current += 1;
    setSelectedAgent(null);
    setEditingAgentSoul(false);
    setOpenModelAxis(null);
    setModelAppliesNote(null);
    setYoloError(null);
    setAccessError(null);
  };

  const openAgent = async (agentPubkey: string) => {
    if (!identity || !relayUrl || !workspaceId) return;
    const generation = ++agentRequestGenerationRef.current;
    setLocalAgentId(agentPubkey);
    setOpenModelAxis(null);
    setModelAppliesNote(null);
    setEditingAgentSoul(false);
    setError(null);
    const address = surfaceAddress(relayUrl, identity.publicKey, '/workspace/:id/agents/:agentId', {
      workspaceId,
      agentPubkey,
    });
    // A cached profile shows at once; the server read below still replaces it.
    const cached = await mobileSurfaceCache.read(address, isAgentDetailView).catch(() => undefined);
    try {
      if (generation !== agentRequestGenerationRef.current) return;
      const value = await new RoomViewClient({ baseUrl: relayUrl, identity }).agent(
        workspaceId,
        agentPubkey,
      );
      if (generation !== agentRequestGenerationRef.current) return;
      await mobileSurfaceCache.write(address, value, isAgentDetailView);
    } catch (reason) {
      // Keep a readable cached profile rather than replacing it with an error.
      if (generation === agentRequestGenerationRef.current && (!cached || profileRetryGeneration > 0))
        setError(appReadErrorCopy(reason));
    }
  };

  useEffect(() => {
    if ((!focused) || !profileAgentId || !identity || !relayUrl || !workspaceId) return;
    void openAgent(profileAgentId);
    return () => {
      agentRequestGenerationRef.current += 1;
    };
  }, [focused, profileAgentId, identity, relayUrl, workspaceId, profileRetryGeneration]);

  return {
    identity, relayUrl, recordScope, workspaceId, roomId: first(params.roomId),
    selectedAgent, ownsSelectedAgent, canRemoveSelectedAgent, selectedAgentOwnerByline,
    error, workspaceError, working, setError, setWorking,
    editingAgentSoul, setEditingAgentSoul, handleDraft, soulDraft,
    agentHandleDraft, setAgentHandleDraft, agentSoulDraft, setAgentSoulDraft,
    navigation, allowProfileNavigationRef,
    openModelAxis, setOpenModelAxis, modelSearchQuery, setModelSearchQuery,
    modelAppliesNote, setModelAppliesNote, modelAxisError, setModelAxisError,
    modelAppliesTimerRef, waitingForEffortCatalogRef,
    accessError, setAccessError, yoloError, setYoloError,
    pendingConfigWriteRef, applyAgentReceipt, finishConfigWrite, setSelectedAgent,
    writeClient, closeAgentSettings, readAgent,
  };
}
