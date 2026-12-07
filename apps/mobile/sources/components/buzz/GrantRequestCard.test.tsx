import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, Text: 'Text', View: 'View' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./IdentityMark', () => ({ IdentityMark: () => null }));
vi.mock('./ErrorBanner', () => ({ ErrorBanner: () => null }));
vi.mock('@/ui/screens/transcript/cards/RequestMedia', () => ({ RequestMedia: () => null }));
vi.mock('./Ledger', () => ({ LedgerEntryFrame: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));

import { canDecideGrantRequest, GrantRequestCard } from './GrantRequestCard';
import { AgentCardLine } from './AgentApprovalCard';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import { ledgerStamp } from '@/buzz/relative-time';
import { identityNameInks } from '@/buzz/identity-mark';

const OWNER = 'a'.repeat(64);
const AGENT = { pubkey: 'b'.repeat(64), kind: 'agent', name: 'Alan', handle: 'alan' } as const;
const grant = {
    grantId: 'grant-1', kind: 'command',
    target: JSON.stringify({ argv: ['bash'], stdin: 'printf check' }),
    script: { path: '<stdin>', sha256: 'a'.repeat(64), bytes: 12, contents: 'printf check' },
    reason: 'Run the tests', status: 'pending',
    requestedBy: AGENT, roomId: 'room', createdAt: 1, auto: false,
};
const message = {
    id: 'm1', text: '', isUser: false, timestamp: 1793700000,
    grantRequest: { agent: AGENT, owner: { pubkey: OWNER, kind: 'human', name: 'Dan' }, grants: [grant] },
} as never;

function render(props: Partial<React.ComponentProps<typeof GrantRequestCard>> = {}) {
    let tree: any;
    act(() => {
        tree = create(<GrantRequestCard message={message} viewerIsAgent={false} viewerPubkey={OWNER}
            actionId={null} onDecision={() => undefined} {...props} />);
    });
    return tree;
}
const button = (tree: any, testID: string) => tree.root.find((node: any) => node.type === 'Button' && node.props.testID === testID);

describe('grant request card', () => {
    it('sits on the prose column with the agent face in the speaker gutter', () => {
        const settled = { ...message as any, grantRequest: { ...(message as any).grantRequest, sourceRoomId: 'room-2', sourceMessageId: 'f'.repeat(64),
            grants: [{ ...grant, status: 'approved', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const sender = { name: 'Alan', stamp: '09:04', mark: { kind: 'agent' as const, seed: AGENT.pubkey } };
        const inRow = (card: any, continued: boolean) => {
            let tree: any;
            act(() => {
                tree = create(<AgentCardLine gutter sender={sender} continued={continued}>
                    <GrantRequestCard message={card} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null} onDecision={() => undefined} onOpenSource={() => undefined} />
                </AgentCardLine>);
            });
            return tree;
        };
        for (const [card, fill] of [[settled, 'transparent'], [message, 'raised']] as const) {
            const tree = inRow(card, false);
            // A settled grant is one line until it is opened.
            const toggle = tree.root.findAll((node: any) => node.props?.testID === 'grant-grant-1-details-toggle' && node.type === 'ListItem');
            if (card === settled) {
                expect(tree.root.findAll((node: any) => node.type === 'Card')).toHaveLength(0);
                act(() => { toggle[0].props.onPress(); });
            }
            const frame = tree.root.find((node: any) => node.type === 'Card');
            expect(frame.props.backgroundColor).toBe(fill);
            // The face is in the gutter once, never inside the frame, and there is no name line.
            expect(frame.findAllByType(IdentityMark)).toHaveLength(0);
            expect(tree.root.findAllByType(IdentityMark)).toHaveLength(1);
            expect(tree.root.findAll((node: any) => node.props?.testID === 'chat-byline-words')).toHaveLength(0);
            expect(tree.root.findAll((node: any) => node.props?.testID === 'approval-byline-name')).toHaveLength(0);
            // The card head keeps the time the name line no longer shows, and wraps the full title.
            expect(frame.findAll((node: any) => node.type === 'Text' && node.props.children === ledgerStamp(1793700000))).not.toHaveLength(0);
            expect(frame.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-title').props.numberOfLines).toBeUndefined();
        }
        // A card that continues its speaker's run leaves the gutter empty.
        expect(inRow(settled, true).root.findAllByType(IdentityMark)).toHaveLength(0);
    });

    it('titles the card with the action and folds the purpose and argv behind Details',()=>{
        const target='["/private/node","/private/deploy.mjs"]';
        const updated={...(message as any),grantRequest:{...(message as any).grantRequest,
            grants:[{...grant,target,action:'Deploy Milo on otter-box',purpose:'publish the updated site',machine:'otter-box'}]}};
        const tree=render({message:updated as any});
        const title=tree.root.find((node:any)=>node.type==='Text'&&node.props.testID==='grant-grant-1-ask');
        expect(title.props.children).toBe('Deploy Milo on otter-box');
        expect(JSON.stringify(tree.toJSON())).not.toContain('/private/deploy.mjs');
        expect(JSON.stringify(tree.toJSON())).not.toContain('to publish the updated site');
        const toggle=tree.root.find((node:any)=>node.props.testID==='grant-grant-1-details-toggle'&&typeof node.props.onPress==='function');
        expect(toggle.props['aria-expanded']).toBe(false);
        act(()=>{toggle.props.onPress();});
        expect(JSON.stringify(tree.toJSON())).toContain('/private/deploy.mjs');
        expect(JSON.stringify(tree.toJSON())).toContain('Deploy Milo on otter-box to publish the updated site');
    });
    it('keeps what the grant can do in view, wraps the pending title and holds a settled grant to one line', () => {
        const updated = { ...(message as any), grantRequest: { ...(message as any).grantRequest,
            grants: [{ ...grant, action: 'Update the skill', purpose: 'apply the update', capabilities: 'Rewrites the installed skill files' }] } };
        const tree = render({ message: updated as any });
        const risk = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-risk');
        expect(risk.props.children).toBe('Rewrites the installed skill files');
        expect(risk.props.numberOfLines).toBeUndefined();
        const title = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-title');
        expect(title.props.numberOfLines).toBeUndefined();
        const toggle = tree.root.find((node: any) => node.props.testID === 'grant-grant-1-details-toggle' && typeof node.props.onPress === 'function');
        act(() => { toggle.props.onPress(); });
        const texts = tree.root.findAll((node: any) => node.type === 'Text').map((node: any) => node.props.children);
        expect(texts.filter((text: unknown) => text === 'Rewrites the installed skill files')).toHaveLength(2);

        const settled = { ...(message as any), grantRequest: { ...(message as any).grantRequest, sourceRoomId: 'room-2', sourceMessageId: 'f'.repeat(64),
            grants: [{ ...grant, action: 'SSH to chad as firstmate to inspect worker logs', status: 'approved',
                decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const settledTree = render({ message: settled as any, onOpenSource: () => undefined });
        const settledLine = settledTree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
        expect(settledLine.props.numberOfLines).toBe(1);
    });

    it('names the asking agent in its own hue on a pending card', () => {
        const tree = render();
        const name = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'approval-byline-name');
        expect(name.props.children).toBe('Alan');
        expect(name.props.color).toBe(identityNameInks(AGENT.pubkey, 'agent').dark);
    });

    it('folds an older request purpose into Details instead of a line above the card', () => {
        const tree = render();
        const texts = () => tree.root.findAll((node: any) => node.type === 'Text').map((node: any) => node.props.children);
        expect(texts()).not.toContain('Run the tests');
        const toggle = tree.root.find((node: any) => node.props.testID === 'grant-grant-1-details-toggle' && typeof node.props.onPress === 'function');
        act(() => { toggle.props.onPress(); });
        expect(texts()).toContain('Run the tests');
    });

    it('is one raised request card with Always, Once and Deny for bash with stdin', () => {
        const tree = render();
        expect(tree.root.find((node: any) => node.type === 'Card').props.backgroundColor).toBe('raised');
        const labels = tree.root.findAll((node: any) => node.type === 'Button').map((node: any) => node.props['aria-label']);
        expect(labels).toEqual(['Always', 'Once', 'Deny']);
    });

    it('sends distinct Always, Once and Deny decisions', () => {
        const onDecision = vi.fn();
        const tree = render({ onDecision });
        act(() => { button(tree, 'grant-grant-1-always').props.onPress(); });
        act(() => { button(tree, 'grant-grant-1-once').props.onPress(); });
        act(() => { button(tree, 'grant-grant-1-deny').props.onPress(); });
        expect(onDecision.mock.calls).toEqual([['grant-1', 'always'], ['grant-1', 'once'], ['grant-1', 'deny']]);
    });

    it('holds every decision while one is sending', () => {
        const tree = render({ actionId: 'grant-1' });
        expect(tree.root.findAll((node: any) => node.type === 'Button').every((node: any) => node.props.disabled)).toBe(true);
    });

    const settledAs = (status: string, decider = OWNER, extra: Record<string, unknown> = {}) => ({ ...message as any,
        grantRequest: { ...(message as any).grantRequest, sourceRoomId: 'room-2', sourceMessageId: 'f'.repeat(64),
            grants: [{ ...grant, action: 'Run the Linux AppImage smoke test', machine: 'otter-box', status,
                decidedBy: { pubkey: decider, kind: 'human', name: 'Hoots', handle: 'hoots' }, decidedAt: 1793700000, ...extra }] } });
    const visibleText = (tree: any) => tree.root.findAll((node: any) => node.type === 'Text')
        .map((node: any) => String(node.props.children));

    it('settles into one line with the scope and the action, and opens its details on tap', () => {
        const onOpenSource = vi.fn();
        const tree = render({ message: settledAs('approved') as any, onOpenSource });
        expect(tree.root.findAll((node: any) => node.type === 'Button')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.type === 'Card')).toHaveLength(0);
        // One line: no machine, audience, time or "View request" until it is opened.
        expect(visibleText(tree)).toEqual(['Allowed always · Run the Linux AppImage smoke test']);
        expect(tree.root.findAll((node: any) => node.type === 'Icon.Check')).toHaveLength(1);
        expect(tree.root.findAll((node: any) => node.type === 'Icon.ChevronRight')).toHaveLength(1);
        const line = tree.root.find((node: any) => node.type === 'ListItem' && node.props.testID === 'grant-grant-1-details-toggle');
        // A keyboard reaches the line as a button, and Enter or Space opens it.
        expect(line.props.role).toBe('button');
        expect(line.props.tabIndex).toBe(0);
        const key = (k: string) => act(() => { line.props.onKeyDown({ key: k, preventDefault: () => undefined }); });
        key('Enter');
        expect(line.props['aria-expanded']).toBe(true);
        key(' ');
        expect(line.props['aria-expanded']).toBe(false);
        act(() => { line.props.onPress(); });
        expect(line.props['aria-expanded']).toBe(true);
        // A settled record has no fill; machine, time, script and the source link are in the details.
        expect(tree.root.find((node: any) => node.type === 'Card').props.backgroundColor).toBe('transparent');
        const opened = visibleText(tree);
        expect(opened).toContain('otter-box');
        expect(opened).toContain(ledgerStamp(1793700000));
        expect(JSON.stringify(tree.toJSON())).toContain('Script · 1 lines');
        act(() => { button(tree, 'grant-grant-1-source').props.onPress(); });
        expect(onOpenSource).toHaveBeenCalledWith('room-2', 'f'.repeat(64));
        expect(tree.root.findAllByType('Svg')).toHaveLength(0);
    });

    it('names the decider only when it was someone else', () => {
        const other = 'd'.repeat(64);
        const outcome = (tree: any) => String(tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome').props.children);
        expect(outcome(render({ message: settledAs('once', other) as any }))).toBe('Allowed once by @hoots · Run the Linux AppImage smoke test');
        expect(outcome(render({ message: settledAs('once') as any }))).toBe('Allowed once · Run the Linux AppImage smoke test');
    });

    it('draws a denied grant in the warning tone, not as a success', () => {
        for (const status of ['denied', 'revoked']) {
            const tree = render({ message: settledAs(status) as any });
            const outcome = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
            expect(String(outcome.props.children)).toBe(`${status === 'denied' ? 'Denied' : 'Revoked'} · Run the Linux AppImage smoke test`);
            expect(outcome.props.color).not.toBe(render({ message: settledAs('approved') as any }).root
                .find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome').props.color);
            expect(tree.root.findAll((node: any) => node.type === 'Icon.X')).toHaveLength(1);
            expect(tree.root.findAll((node: any) => node.type === 'Icon.Check')).toHaveLength(0);
        }
    });

    it('is plain text with no toggle or chevron when the request has no source', () => {
        const tree = render({ message: { ...settledAs('approved'), grantRequest: { ...settledAs('approved').grantRequest,
            sourceRoomId: undefined, sourceMessageId: undefined } } as any, onOpenSource: vi.fn() });
        expect(visibleText(tree)).toEqual(['Allowed always · Run the Linux AppImage smoke test']);
        expect(tree.root.findAll((node: any) => node.props?.testID === 'grant-grant-1-details-toggle')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => typeof node.props?.onPress === 'function')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.type === 'Icon.ChevronRight')).toHaveLength(0);
        // Nothing opens the details here, so the line wraps instead of cutting the action.
        expect(tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome').props.numberOfLines).toBeUndefined();
    });

    it('renders each grant of a mixed request in its own state', () => {
        const mixed = { ...message as any, grantRequest: { ...(message as any).grantRequest, grants: [
            { ...grant, grantId: 'grant-1', action: 'Build it', status: 'approved', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' } },
            { ...grant, grantId: 'grant-2', action: 'Ship it' },
        ] } };
        const tree = render({ message: mixed });
        expect(String(tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome').props.children))
            .toBe('Allowed always · Build it');
        expect(tree.root.find((node: any) => node.type === 'Card').props.testID).toBe('grant-grant-2');
        expect(tree.root.findAll((node: any) => node.type === 'Button').map((node: any) => node.props.testID))
            .toEqual(['grant-grant-2-always', 'grant-grant-2-once', 'grant-grant-2-deny']);
    });

    it('keeps only what the decider needs on a pending card', () => {
        const pending = { ...settledAs('pending'), grantRequest: { ...settledAs('pending').grantRequest,
            grants: [{ ...settledAs('pending').grantRequest.grants[0], decidedBy: undefined, decidedAt: undefined }] } };
        const onOpenSource = vi.fn();
        const tree = render({ message: pending as any, onOpenSource });
        const texts = visibleText(tree);
        expect(texts).not.toContain('for you');
        expect(texts.some((text: string) => text.includes('otter-box'))).toBe(false);
        expect(tree.root.findAll((node: any) => node.props?.testID === 'grant-grant-1-source')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.type === 'Button').map((node: any) => node.props['aria-label'])).toEqual(['Always', 'Once', 'Deny']);
        // The machine and the original request stay in Details, which a keyboard reaches and opens.
        const fold = tree.root.find((node: any) => node.type === 'ListItem' && node.props.testID === 'grant-grant-1-details-toggle');
        expect(fold.props.role).toBe('button');
        expect(fold.props.tabIndex).toBe(0);
        const key = (k: string) => act(() => { fold.props.onKeyDown({ key: k, preventDefault: () => undefined }); });
        key('Enter');
        expect(fold.props['aria-expanded']).toBe(true);
        key(' ');
        expect(fold.props['aria-expanded']).toBe(false);
        key(' ');
        expect(visibleText(tree)).toContain('otter-box');
        act(() => { button(tree, 'grant-grant-1-source').props.onPress(); });
        expect(onOpenSource).toHaveBeenCalledWith('room-2', 'f'.repeat(64));
        // Someone who cannot decide still sees whose ask it is and why there are no buttons.
        const waiting = visibleText(render({ message: pending as any, viewerPubkey: 'c'.repeat(64) }));
        expect(waiting).toContain('for @Dan');
        expect(waiting).toContain('waiting for @Dan');
    });

    it('shows another Room member the request without decision controls', () => {
        const other = 'c'.repeat(64);
        const request = (message as any).grantRequest;
        expect(canDecideGrantRequest(request, OWNER, false, false)).toBe(true);
        expect(canDecideGrantRequest(request, other, false, true)).toBe(false);
        const tree = render({ viewerPubkey: other });
        expect(tree.root.findAll((node: any) => node.type === 'Button' && /^grant-grant-1-(always|once|deny)$/.test(node.props.testID))).toHaveLength(0);
        expect(tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-ask').props.children).toBe('Run a script to Run the tests');
    });
});

describe('"This thread" command card', () => {
    const threadGrant = { ...grant, machine: 'otter-box', thread: 'appimage-smoke' };
    const threadMessage = { ...(message as any), grantRequest: { ...(message as any).grantRequest, grants: [threadGrant] } };

    it('leads with This thread and its one line, and keeps Always inside Details', () => {
        const onDecision = vi.fn();
        const tree = render({ message: threadMessage, onDecision });
        const line = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-thread-line');
        expect(line.props.children).toBe('Allow @alan to run other commands, including new scripts, on otter-box in appimage-smoke until it closes.');
        const first = tree.root.findAll((node: any) => node.type === 'Button' && typeof node.props.testID === 'string')[0];
        expect(first.props.testID).toBe('grant-grant-1-thread');
        expect(tree.root.findAll((node: any) => node.type === 'Button' && node.props.testID === 'grant-grant-1-always')).toHaveLength(0);
        act(() => { button(tree, 'grant-grant-1-thread').props.onPress(); });
        expect(onDecision).toHaveBeenCalledWith('grant-1', 'thread');
        const toggle = tree.root.find((node: any) => node.props.testID === 'grant-grant-1-details-toggle' && typeof node.props.onPress === 'function');
        act(() => { toggle.props.onPress(); });
        act(() => { button(tree, 'grant-grant-1-always').props.onPress(); });
        expect(onDecision).toHaveBeenCalledWith('grant-1', 'always');
    });

    it('withholds This thread when the card has no machine name to show', () => {
        const unnamed = { ...threadMessage, grantRequest: { ...threadMessage.grantRequest, grants: [{ ...threadGrant, machine: undefined }] } };
        const tree = render({ message: unnamed });
        expect(tree.root.findAll((node: any) => node.type === 'Button' && node.props.testID === 'grant-grant-1-thread')).toHaveLength(0);
        expect(button(tree, 'grant-grant-1-always')).toBeDefined();
    });

    it('settles as Allowed for this thread', () => {
        const settled = { ...threadMessage, grantRequest: { ...threadMessage.grantRequest, grants: [{ ...threadGrant,
            status: 'approved', scope: 'thread', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const tree = render({ message: settled });
        expect(tree.root.findAll((node: any) => node.type === 'Button')).toHaveLength(0);
        const outcome = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
        expect(String(outcome.props.children)).toBe('Allowed for this thread · Run a script to Run the tests');
    });
});

describe('"Allow on <machine>" command card', () => {
    const machineGrant = { ...grant, machine: 'otter-box', allowOnMachine: true };
    const machineMessage = { ...(message as any), grantRequest: { ...(message as any).grantRequest, grants: [machineGrant] } };
    const buttons = (tree: any) => tree.root.findAll((node: any) => node.type === 'Button' && typeof node.props.testID === 'string');

    it('leads with Allow on otter-box and one plain line, and keeps This thread and Always inside Details', () => {
        const onDecision = vi.fn();
        const inThread = { ...machineMessage, grantRequest: { ...machineMessage.grantRequest, grants: [{ ...machineGrant, thread: 'appimage-smoke' }] } };
        const tree = render({ message: inThread, onDecision });
        const line = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-machine-line');
        expect(line.props.children).toBe('@alan can run any command or script on otter-box for you, as its user there, until you revoke it.');
        expect(buttons(tree)[0].props.testID).toBe('grant-grant-1-machine');
        expect(button(tree, 'grant-grant-1-machine').findAll((node: any) => node.type === 'Text' && node.props.children === 'Allow on otter-box')).not.toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.type === 'Button' && /^grant-grant-1-(always|thread)$/.test(node.props.testID))).toHaveLength(0);
        act(() => { button(tree, 'grant-grant-1-machine').props.onPress(); });
        expect(onDecision).toHaveBeenCalledWith('grant-1', 'machine');
        const toggle = tree.root.find((node: any) => node.props.testID === 'grant-grant-1-details-toggle' && typeof node.props.onPress === 'function');
        act(() => { toggle.props.onPress(); });
        act(() => { button(tree, 'grant-grant-1-thread').props.onPress(); });
        act(() => { button(tree, 'grant-grant-1-always').props.onPress(); });
        expect(onDecision).toHaveBeenCalledWith('grant-1', 'thread');
        expect(onDecision).toHaveBeenCalledWith('grant-1', 'always');
    });

    it('is not offered without the server verdict, without a machine name, or to anyone but the owner', () => {
        for (const grants of [[{ ...machineGrant, allowOnMachine: undefined }], [{ ...machineGrant, machine: '  ' }]]) {
            const tree = render({ message: { ...machineMessage, grantRequest: { ...machineMessage.grantRequest, grants } } });
            expect(tree.root.findAll((node: any) => node.type === 'Button' && node.props.testID === 'grant-grant-1-machine')).toHaveLength(0);
            expect(buttons(tree)[0].props.testID).toBe('grant-grant-1-always');
        }
        const other = render({ message: machineMessage, viewerPubkey: 'f'.repeat(64) });
        expect(other.root.findAll((node: any) => node.type === 'Button' && node.props.testID === 'grant-grant-1-machine')).toHaveLength(0);
    });

    it.each(['otter-box', 'birch-desk'])('labels and settles with the asking machine\'s own name (%s)', (name) => {
        const named = { ...machineMessage, grantRequest: { ...machineMessage.grantRequest, grants: [{ ...machineGrant, machine: name }] } };
        const pending = render({ message: named });
        expect(button(pending, 'grant-grant-1-machine').findAll((node: any) => node.type === 'Text' && node.props.children === `Allow on ${name}`)).not.toHaveLength(0);
        const settled = { ...machineMessage, grantRequest: { ...machineMessage.grantRequest, grants: [{ ...machineGrant, machine: name,
            status: 'approved', scope: 'machine', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const tree = render({ message: settled });
        expect(tree.root.findAll((node: any) => node.type === 'Button')).toHaveLength(0);
        const outcome = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
        expect(String(outcome.props.children)).toBe(`Allowed on ${name} · Run a script to Run the tests`);
    });
});
