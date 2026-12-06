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
        const settled = { ...message as any, grantRequest: { ...(message as any).grantRequest,
            grants: [{ ...grant, status: 'approved', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const sender = { name: 'Alan', stamp: '09:04', mark: { kind: 'agent' as const, seed: AGENT.pubkey } };
        const inRow = (card: any, continued: boolean) => {
            let tree: any;
            act(() => {
                tree = create(<AgentCardLine gutter sender={sender} continued={continued}>
                    <GrantRequestCard message={card} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null} onDecision={() => undefined} />
                </AgentCardLine>);
            });
            return tree;
        };
        for (const [card, fill] of [[settled, 'transparent'], [message, 'raised']] as const) {
            const tree = inRow(card, false);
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
            grants:[{...grant,target,action:'Deploy Milo on squire',purpose:'publish the updated site',machine:'squire'}]}};
        const tree=render({message:updated as any});
        const title=tree.root.find((node:any)=>node.type==='Text'&&node.props.testID==='grant-grant-1-ask');
        expect(title.props.children).toBe('Deploy Milo on squire');
        expect(JSON.stringify(tree.toJSON())).not.toContain('/private/deploy.mjs');
        expect(JSON.stringify(tree.toJSON())).not.toContain('to publish the updated site');
        const toggle=tree.root.find((node:any)=>node.props.testID==='grant-grant-1-details-toggle'&&typeof node.props.onPress==='function');
        expect(toggle.props['aria-expanded']).toBe(false);
        act(()=>{toggle.props.onPress();});
        expect(JSON.stringify(tree.toJSON())).toContain('/private/deploy.mjs');
        expect(JSON.stringify(tree.toJSON())).toContain('Deploy Milo on squire to publish the updated site');
    });
    it('keeps what the grant can do in view and wraps pending and settled titles without truncation', () => {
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

        const settled = { ...(message as any), grantRequest: { ...(message as any).grantRequest,
            grants: [{ ...grant, action: 'SSH to chad as firstmate to inspect worker logs', status: 'approved',
                decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const settledTree = render({ message: settled as any });
        const settledTitle = settledTree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-title');
        expect(settledTitle.props.numberOfLines).toBeUndefined();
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

    it('settles into one quiet line naming who decided', () => {
        const settled = { ...message as any, grantRequest: { ...(message as any).grantRequest,
            grants: [{ ...grant, status: 'approved', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const tree = render({ message: settled });
        expect(tree.root.findAll((node: any) => node.type === 'Button')).toHaveLength(0);
        // A settled record has no fill; only an open ask is raised.
        expect(tree.root.find((node: any) => node.type === 'Card').props.backgroundColor).toBe('transparent');
        const outcome = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
        expect(String(outcome.props.children)).toMatch(/^Always · Allowed by you · /);
        expect(JSON.stringify(tree.toJSON())).not.toContain('printf check');
        const header = tree.root.find((node: any) => node.props.testID === 'grant-grant-1-details-toggle' && typeof node.props.onPress === 'function');
        act(() => { header.props.onPress(); });
        expect(header.props['aria-expanded']).toBe(true);
        expect(JSON.stringify(tree.toJSON())).toContain('Script · 1 lines');
        expect(tree.root.findAll((node: any) => node.type === 'Icon.Check')).toHaveLength(1);
        expect(tree.root.findAllByType('Svg')).toHaveLength(0);

        const denied = { ...message as any, grantRequest: { ...(message as any).grantRequest,
            grants: [{ ...grant, status: 'denied', decidedBy: { pubkey: OWNER, kind: 'human', name: 'Dan' }, decidedAt: 1793700000 }] } };
        const deniedTree = render({ message: denied });
        const deniedOutcome = deniedTree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-outcome');
        expect(String(deniedOutcome.props.children)).toMatch(/^Denied by you · /);
        expect(deniedTree.root.findAll((node: any) => node.type === 'Icon.X')).toHaveLength(1);
        expect(deniedTree.root.findAllByType('Svg')).toHaveLength(0);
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
    const threadGrant = { ...grant, machine: 'squire', thread: 'appimage-smoke' };
    const threadMessage = { ...(message as any), grantRequest: { ...(message as any).grantRequest, grants: [threadGrant] } };

    it('leads with This thread and its one line, and keeps Always inside Details', () => {
        const onDecision = vi.fn();
        const tree = render({ message: threadMessage, onDecision });
        const line = tree.root.find((node: any) => node.type === 'Text' && node.props.testID === 'grant-grant-1-thread-line');
        expect(line.props.children).toBe('Allow @alan to run other commands, including new scripts, on squire in appimage-smoke until it closes.');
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
        expect(String(outcome.props.children)).toMatch(/^Allowed for this thread by you · /);
    });
});
