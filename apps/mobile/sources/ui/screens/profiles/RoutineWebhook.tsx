import React, { useEffect, useRef, useState } from 'react';
import * as Clipboard from 'expo-clipboard';
import { Separator, XStack, YStack } from 'tamagui';
import type { RoomSubscriptionView } from '@beeline/api-contract/phone';
import { webhookToken } from '@/buzz/scheduled-work';
import { Btn, Copy, HEIGHT, Section, T, useStep } from '@/ui/grammar';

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

function Action({ label, primary, onPress, disabled, testID }: {
    label: string; primary?: boolean; onPress: () => void; disabled?: boolean; testID: string;
}) {
    const step = useStep();
    return <Btn kind={primary ? 'primary' : 'secondary'} label={label} minHeight={HEIGHT.control}
        paddingHorizontal={step('3')} disabled={disabled} onPress={onPress} testID={testID}>{label}</Btn>;
}

/**
 * The URL and bearer token of a webhook routine. The token stays masked to its
 * last four characters until Show; it lives only in this component's state, so
 * leaving the page drops it. Show and Reset appear only for people the server
 * lets read the token. `chatId` is the parent chat, also for a thread's routine.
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
    const [copied, setCopied] = useState<'url' | 'token' | null>(null);
    const alive = useRef(true);
    useEffect(() => () => { alive.current = false; }, []);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(null), 2000);
        return () => clearTimeout(timer);
    }, [copied]);

    const load = async (rotate: boolean) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        setCopied(null);
        try {
            const value = await webhookToken(chatId, subscriptionId, rotate);
            if (!alive.current) return;
            setToken(value);
            setConfirming(false);
            if (rotate) onRotated();
        } catch {
            if (!alive.current) return;
            setToken(null);
            setError(rotate ? 'Couldn\'t reset the token.' : 'Couldn\'t show the token.');
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const copy = (what: 'url' | 'token', value: string) => {
        void Clipboard.setStringAsync(value).then(() => { if (alive.current) setCopied(what); }, () => undefined);
    };

    return <Section title="Webhook" testID="routine-webhook">
        <Value label="URL" testID="routine-webhook-url"
            actions={<Action label="Copy" onPress={() => copy('url', webhook.url)} testID="routine-webhook-copy-url" />}>
            <T v="code">{webhook.url}</T>
            {copied === 'url' ? <T v="code" color="secondary" testID="routine-webhook-copied">Copied</T> : null}
        </Value>
        {confirming ? <Value label="Reset the token?" last testID="routine-webhook-reset-confirm">
            <Copy small quiet>The current token stops working right away. Anything calling this webhook needs the new one.</Copy>
            <XStack gap="2">
                <Action label="Reset token" primary disabled={busy} onPress={() => void load(true)} testID="routine-webhook-reset-confirm-button" />
                <Action label="Cancel" disabled={busy} onPress={() => setConfirming(false)} testID="routine-webhook-reset-cancel" />
            </XStack>
            {error ? <T v="meta" color="removed" testID="routine-webhook-error">{error}</T> : null}
        </Value> : <Value label="Bearer token" last testID="routine-webhook-token"
            actions={!canManage ? undefined : token ? <>
                <Action label="Copy" primary onPress={() => copy('token', token)} testID="routine-webhook-copy-token" />
                <Action label="Hide" onPress={() => { setToken(null); setCopied(null); }} testID="routine-webhook-hide" />
            </> : <>
                <Action label="Show" disabled={busy} onPress={() => void load(false)} testID="routine-webhook-show" />
                <Action label="Reset" disabled={busy} onPress={() => { setError(null); setConfirming(true); }} testID="routine-webhook-reset" />
            </>}>
            <T v="code" testID="routine-webhook-token-value">{token ?? `••••••••••••${webhook.tokenSuffix}`}</T>
            {copied === 'token' ? <T v="code" color="secondary" testID="routine-webhook-copied">Copied</T> : <Copy small quiet>Created {created}</Copy>}
            {error ? <T v="meta" color="removed" testID="routine-webhook-error">{error}</T> : null}
        </Value>}
    </Section>;
}
