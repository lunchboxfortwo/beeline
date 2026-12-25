import React, { useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { ScrollView, YStack } from 'tamagui';
import type { RoomSubscriptionView } from '@beeline/api-contract/phone';
import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import { stopSchedule, stopSubscription, useScheduledWork, type ScheduledWork } from '@/buzz/scheduled-work';
import { ErrorBanner } from '@/components/buzz/ErrorBanner';
import { StopScheduledWork } from '@/components/buzz/ScheduledWorkDetail';
import { Copy, SafeBottom, SafeTop, ScreenHeader } from '@/ui/grammar';
import { PageLoader } from '@/ui/PageLoader';
import { useRoomView } from '@/ui/screens/members/use-room-view';
import { RoutineBody } from './RoutineBody';

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function RoutineDetailScreen({ kind }: { kind: 'schedule' | 'subscription' }) {
  const route = `/beeline/settings/${kind}`;
  useLatencyRouteFrame(route);
  const params = useLocalSearchParams<{
    roomId?: string | string[];
    scheduleId?: string | string[];
    subscriptionId?: string | string[];
  }>();
  const roomId = first(params.roomId);
  const isSchedule = kind === 'schedule';
  const routineId = first(isSchedule ? params.scheduleId : params.subscriptionId);
  const { work, loading, error, retry } = useScheduledWork(roomId);
  useLatencyRouteFrame(route, !loading, true);
  const [working, setWorking] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const schedule = isSchedule ? work?.schedules.find((candidate) => candidate.id === routineId) : undefined;
  const subscription = isSchedule ? undefined : work?.subscriptions.find((candidate) => candidate.id === routineId);
  const routine = schedule ?? subscription;

  const stop = async () => {
    if (!roomId || !routine) return;
    setWorking(true);
    setStopFailed(false);
    try {
      const stopRoutine = isSchedule ? stopSchedule : stopSubscription;
      if ((await stopRoutine(roomId, routine.id)) === 'already-stopped') retry();
      else router.back();
    } catch {
      setStopFailed(true);
    } finally {
      setWorking(false);
    }
  };

  const onStop = () => void stop();
  const stopControl = <StopScheduledWork label={`Stop ${kind}`} onStop={onStop} testID={`stop-${kind}`} working={working} />;
  const loader = <PageLoader testID={`${kind}-loader`} />;
  const errorTitle = stopFailed ? `Could not stop this ${kind}.` : error;

  return (
    <YStack flex={1} backgroundColor="canvas" width="100%" maxWidth={720} alignSelf="center">
      <SafeTop />
      <ScreenHeader title="Routine" back={() => router.back()} backLabel="Back to Routines" />
      {errorTitle ? (
        <YStack paddingHorizontal="4" paddingTop="3">
          <ErrorBanner inline title={errorTitle} onRetry={stopFailed ? onStop : undefined}
            testID={stopFailed ? `${kind}-stop-error` : undefined} />
        </YStack>
      ) : null}
      {loading && !work ? (
        isSchedule ? <YStack padding="8" alignItems="center" justifyContent="center">{loader}</YStack> : loader
      ) : work && routine ? (
        <ScrollView testID={`${kind}-page`}>
          {schedule ? (
            <RoutineBody kind="schedule" routine={schedule} work={work} stop={stopControl} />
          ) : subscription && (
            <SubscriptionRoutineBody routine={subscription} work={work} stop={stopControl} roomId={roomId} retry={retry} />
          )}
          <YStack paddingBottom="6" />
          <SafeBottom />
        </ScrollView>
      ) : work ? (
        <Copy small quiet padding="4" testID={`${kind}-gone`}>{`This ${kind} has stopped.`}</Copy>
      ) : null}
    </YStack>
  );
}

function SubscriptionRoutineBody({ routine, work, stop, roomId, retry }: {
  routine: RoomSubscriptionView;
  work: ScheduledWork;
  stop: React.ReactNode;
  roomId: string | undefined;
  retry: () => void;
}) {
  // The token follows the server's rule: a DM's participants, or a chat's Workspace owners and admins.
  const { room } = useRoomView(routine.webhook && !work.isDirectMessage ? roomId : undefined);
  const canManageWebhook = work.isDirectMessage || room?.viewer.permissions.manage === true;
  return <RoutineBody kind="subscription" routine={routine} work={work} stop={stop}
    webhook={roomId ? { chatId: roomId, canManage: canManageWebhook, onRotated: retry } : undefined} />;
}
