import React, { useEffect, useRef, useState } from 'react';
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import { ScrollView, Separator, YStack, XStack } from 'tamagui';
import { Workflow, CornerDownRight } from 'lucide-react-native';
import { cornerShortTitle, roomTitle, type RoomScheduleView, type RoomSubscriptionView } from '@beeline/api-contract/phone';
import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import {
    scheduleTitle, scheduleTrigger, stopSchedule, stopSubscription, subscriptionTitle, subscriptionWhen,
    useScheduledWork, webhookToken, type ScheduledWork,
} from '@/buzz/scheduled-work';
import { ErrorBanner } from '@/components/buzz/ErrorBanner';
import { StopScheduledWork } from '@/components/buzz/ScheduledWorkDetail';
import { Btn, Copy, Glyph, HEIGHT, Row, SafeBottom, SafeTop, ScreenHeader, Section, T, useStep } from '@/ui/grammar';
import { PageLoader } from '@/ui/PageLoader';
import { useRoomView } from '@/ui/screens/members/use-room-view';
import { openPlace } from '@/ui/shell/panel';
import { useIsDesktop } from '@/utils/responsive';
import { useSurfaceFocus } from '@/buzz/use-surface-focus';
import { ProfileHead } from './ProfileParts';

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
    const errorBanner = stopFailed ? (
        <ErrorBanner inline title={`Could not stop this ${kind}.`} onRetry={onStop} testID={`${kind}-stop-error`} />
    ) : error ? <ErrorBanner inline title={error} /> : null;

    return (
        <YStack flex={1} backgroundColor="canvas" width="100%" maxWidth={720} alignSelf="center">
            <SafeTop />
            <ScreenHeader title="Routine" back={() => router.back()} backLabel="Back to Routines" />
            {errorBanner ? (
                <YStack paddingHorizontal="4" paddingTop="3">{errorBanner}</YStack>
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

/** The approved profile anatomy, shared by timers and event routines. */
function RoutineBody({ routine, kind, work, stop, webhook }: {
    routine: RoomScheduleView | RoomSubscriptionView;
    kind: 'schedule' | 'subscription';
    work: ScheduledWork;
    stop: React.ReactNode;
    /** For a webhook routine: the parent chat's ID and whether the viewer may read the token. */
    webhook?: { chatId: string; canManage: boolean; onRotated: () => void };
}) {
    const desktop = useIsDesktop();
    const schedule = kind === 'schedule' ? routine as RoomScheduleView : undefined;
    const subscription = kind === 'subscription' ? routine as RoomSubscriptionView : undefined;
    const title = schedule ? scheduleTitle(schedule) : subscriptionTitle(subscription!);
    const trigger = schedule ? scheduleTrigger({ ...schedule, paused: false })
        : subscriptionWhen({ ...subscription!, paused: false }, work.isDirectMessage);
    const agent = work.agentNames.get(routine.agentId) ?? 'Agent';
    const chat = work.isDirectMessage ? 'DM' : roomTitle(work.roomName) ?? 'Chat';
    const destination = routine.corner ? cornerShortTitle(work.roomName, routine.corner.name, routine.corner.id) : chat;
    const date = (at: number, next = false) => new Intl.DateTimeFormat('en-US', {
        weekday: next ? 'short' : undefined, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(new Date(at * 1000));
    const runs = work.recentRuns?.filter(run => run.routineId === routine.id) ?? [];
    return <YStack padding="4" gap="5">
        <ProfileHead mark={<YStack width={72} height={72} borderRadius="sm" backgroundColor="highlight" alignItems="center" justifyContent="center">
            <Glyph icon={Workflow} size={20} />
        </YStack>} title={title}
            line={`@${agent} · ${routine.paused ? 'Paused' : trigger} · posts ${routine.corner ? 'in a thread' : `in ${chat}`}`} testID="routine-identity" />
        <XStack>{stop}</XStack>
        <Section title="What it does">
            <YStack paddingVertical="3"><Copy testID="scheduled-work-prompt">{schedule ? schedule.message : subscription?.prompt ?? 'React to this event.'}</Copy></YStack>
        </Section>
        <Section title="When it runs">
            <Row label={schedule ? 'Schedule' : 'Trigger'} detail={trigger} testID="scheduled-work-facts-when" />
            <Row label="Next run" detail={routine.paused ? 'No next run while paused' : schedule ? date(schedule.nextRunAt, true)
                : `When a matching ${subscription?.event.startsWith('issue.') ? 'issue' : 'event'} arrives`} last={!routine.paused} />
            {routine.paused ? <Row label="Paused while you were away" last testID="routine-paused" /> : null}
        </Section>
        <Section title="Where it posts">
            <Row label={destination} detail={routine.corner ? `Thread in ${chat}` : 'Chat'}
                icon={routine.corner ? CornerDownRight : undefined} last testID="routine-destination"
                onPress={() => router.push({ pathname: '/beeline/chat/[channelId]', params: { channelId: routine.roomId } })} />
        </Section>
        <Section title="Agent">
            <Row label={`@${agent}`} detail="Runs this routine" last testID="routine-agent"
                onPress={() => openPlace({ kind: 'agent', agentId: routine.agentId,
                    workspaceId: schedule?.workspaceId }, desktop)} />
        </Section>
        <Section title="Recent runs">
            {runs.length ? runs.map((run, index) => <Row key={run.messageId} label={run.text} detail={date(run.at)}
                testID={`routine-run-${run.messageId}`} last={index === runs.length - 1}
                onPress={() => router.push({ pathname: '/beeline/chat/[channelId]',
                    params: { channelId: run.roomId, jumpTo: run.messageId } })} />)
                : <Row label="No runs yet" last />}
        </Section>
        {subscription?.webhook && webhook ? <RoutineWebhook key={subscription.id} webhook={subscription.webhook} chatId={webhook.chatId}
            subscriptionId={subscription.id} canManage={webhook.canManage} onRotated={webhook.onRotated}
            created={date(subscription.webhook.tokenCreatedAt)} /> : null}
    </YStack>;
}

/** React Native's selectable text; Tamagui's Text types omit it but pass it through. */
const SELECTABLE = { selectable: true } as object;

type Webhook = NonNullable<RoomSubscriptionView['webhook']>;

/** One labelled value: its name and buttons on top, the value under them. */
function Value({ label, actions, children, last, testID }: {
    label: string; actions?: React.ReactNode; children: React.ReactNode; last?: boolean; testID?: string;
}) {
    const step = useStep();
    return <>
        <YStack paddingVertical={step('3')} gap={step('2')} testID={testID}>
            <XStack justifyContent="space-between" alignItems="center" gap={step('2')} flexWrap="wrap">
                <Copy>{label}</Copy>
                {actions ? <XStack gap={step('2')}>{actions}</XStack> : null}
            </XStack>
            {children}
        </YStack>
        {last ? null : <Separator borderColor="stroke" />}
    </>;
}

/** Says whether a Copy reached the clipboard. */
function CopyNote({ ok }: { ok: boolean }) {
    return ok
        ? <T v="code" color="secondary" testID="routine-webhook-copied">Copied</T>
        : <T v="meta" color="removed" testID="routine-webhook-copy-failed">Couldn't copy. Select the text and copy it instead.</T>;
}

function Action({ label, primary, onPress, disabled, testID }: {
    label: string; primary?: boolean; onPress: () => void; disabled?: boolean; testID: string;
}) {
    const step = useStep();
    return <Btn kind={primary ? 'primary' : 'secondary'} label={label} minHeight={HEIGHT.control}
        paddingHorizontal={step('3')} disabled={disabled} onPress={onPress} testID={testID}>{label}</Btn>;
}

/**
 * The URL and bearer token of a webhook routine. The token stays masked to its
 * last four characters until Show; it lives only in this component's state.
 * Leaving the page (blur or unmount) or losing permission masks it again,
 * closes a pending Reset confirmation and discards answers still on the way.
 * Show and Reset appear only for people the server lets read the token.
 * `chatId` is the parent chat, also for a thread's routine.
 */
export function RoutineWebhook({ webhook, chatId, subscriptionId, canManage, created, onRotated }: {
    webhook: Webhook;
    chatId: string;
    subscriptionId: string;
    canManage: boolean;
    created: string;
    onRotated: () => void;
}) {
    const [token, setToken] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [copied, setCopied] = useState<{ what: 'url' | 'token'; ok: boolean } | null>(null);
    // Each blur, permission loss or unmount starts a new epoch; answers from an older one are dropped.
    const epoch = useRef(0);
    const copyAttempt = useRef(0);
    const active = useSurfaceFocus() && canManage;
    useEffect(() => {
        if (active) return;
        epoch.current += 1;
        setToken(null);
        setConfirming(false);
        setBusy(false);
        setError(null);
        setCopied(null);
    }, [active]);
    useEffect(() => () => { epoch.current += 1; }, []);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(null), 2000);
        return () => clearTimeout(timer);
    }, [copied]);
    const shown = active ? token : null;

    const load = async (rotate: boolean) => {
        if (busy || !active) return;
        const mine = epoch.current;
        setBusy(true);
        setError(null);
        setCopied(null);
        try {
            const value = await webhookToken(chatId, subscriptionId, rotate);
            if (epoch.current !== mine) return;
            setToken(value);
            setConfirming(false);
            if (rotate) onRotated();
        } catch {
            if (epoch.current !== mine) return;
            setToken(null);
            setError(rotate ? 'Couldn\'t reset the token.' : 'Couldn\'t show the token.');
        } finally {
            if (epoch.current === mine) setBusy(false);
        }
    };
    const hide = () => {
        setToken(null);
        setCopied(null);
    };
    const askReset = () => {
        setError(null);
        setConfirming(true);
    };
    const copy = (what: 'url' | 'token', value: string) => {
        const mine = epoch.current;
        const attempt = ++copyAttempt.current;
        setCopied(null);
        void Clipboard.setStringAsync(value).then((ok) => ok === true, () => false).then((ok) => {
            // Only the latest attempt reports, so a late success can't hide a newer failure.
            if (epoch.current === mine && copyAttempt.current === attempt) setCopied({ what, ok });
        });
    };

    return <Section title="Webhook" testID="routine-webhook">
        <Value label="URL" testID="routine-webhook-url"
            actions={<Action label="Copy" onPress={() => copy('url', webhook.url)} testID="routine-webhook-copy-url" />}>
            <T v="code" userSelect="text" {...SELECTABLE} testID="routine-webhook-url-value">{webhook.url}</T>
            {copied?.what === 'url' ? <CopyNote ok={copied.ok} /> : null}
        </Value>
        {active && confirming ? <Value label="Reset the token?" last testID="routine-webhook-reset-confirm">
            <Copy small quiet>The current token stops working right away. Anything calling this webhook needs the new one.</Copy>
            <XStack gap="2">
                <Action label="Reset token" primary disabled={busy} onPress={() => void load(true)} testID="routine-webhook-reset-confirm-button" />
                <Action label="Cancel" disabled={busy} onPress={() => setConfirming(false)} testID="routine-webhook-reset-cancel" />
            </XStack>
            {error ? <T v="meta" color="removed" testID="routine-webhook-error">{error}</T> : null}
        </Value> : <Value label="Bearer token" last testID="routine-webhook-token"
            actions={!canManage ? undefined : shown ? <>
                <Action label="Copy" primary onPress={() => copy('token', shown)} testID="routine-webhook-copy-token" />
                <Action label="Hide" onPress={hide} testID="routine-webhook-hide" />
            </> : <>
                <Action label="Show" disabled={busy} onPress={() => void load(false)} testID="routine-webhook-show" />
                <Action label="Reset" disabled={busy} onPress={askReset} testID="routine-webhook-reset" />
            </>}>
            <T v="code" userSelect="text" {...SELECTABLE} testID="routine-webhook-token-value">{shown ?? `••••••••••••${webhook.tokenSuffix}`}</T>
            {copied?.what === 'token' ? <CopyNote ok={copied.ok} /> : <Copy small quiet>Created {created}</Copy>}
            {error ? <T v="meta" color="removed" testID="routine-webhook-error">{error}</T> : null}
        </Value>}
    </Section>;
}
