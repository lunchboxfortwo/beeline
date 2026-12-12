import { WORKSPACE, VIEWER, OWNER, MEMBER, AGENT, state, liveListeners, roomView, phoneOperation, member, baseWorkspace, baseAgent, render, press, agentChanged, openAgentProfile, openAgentManagement, fixtureScope1 } from "../../../test/fixtures/members.test-support";
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act } from 'react-test-renderer';
import { expect, it } from 'vitest';

it('refreshes an open profile from its plain read after a usage change', async () => {
  const renderer = await render(); await openAgentProfile(renderer);
  const before = roomView.agent.mock.calls.length;
  await act(async () => { for (const listener of liveListeners) listener({ monolithLive: {
    type: 'resource-change', roomId: '', resource: 'agent', resourceId: AGENT, usageOnly: true,
  } }); });
  expect(roomView.agent.mock.calls.length).toBe(before + 1);
  await agentChanged(); expect(roomView.agent.mock.calls.length).toBe(before + 2);
});


it('the existing Refresh usage action does not follow its receipt with a full Agent read', async () => {
  state.agent.usage = { updatedAt: 10, windows: [{ rateLimitType: 'five_hour', status: 'allowed', utilization: 0.14, updatedAt: 10 }] };
  const renderer = await render(); await openAgentProfile(renderer);
  const before = roomView.agent.mock.calls.length; phoneOperation.mockResolvedValueOnce({ status: 'fresh' });
  const refresh = renderer.root.findAllByType('Button' as any).find((node: any) => node.props.accessibilityLabel === 'Refresh usage');
  expect(refresh).toBeDefined();
  await act(async () => { await refresh!.props.onPress(); });
  expect(phoneOperation).toHaveBeenCalledWith('refreshAgentUsage', { workspaceId: WORKSPACE, agentId: AGENT }, expect.any(Object));
  expect(roomView.agent.mock.calls.length).toBe(before);
});

it('opening the model picker keeps the saved list, checks the machine, and updates in place', async () => {
  const renderer = await render(); await openAgentManagement(renderer);
  const ids = () => renderer.root.findAll((node: any) => typeof node.props.testID === 'string' &&
    node.props.testID.startsWith('model-option-model-') && typeof node.type !== 'string')
    .map((node: any) => node.props.testID as string);
  await press(renderer, 'model-axis-model');
  expect(phoneOperation).toHaveBeenCalledWith('refreshAgentModelCatalog', { workspaceId: WORKSPACE, agentId: AGENT, check: true });
  const saved = [...new Set(ids())];
  expect(saved).toEqual(['model-option-model-sonnet', 'model-option-model-opus']);
  expect(renderer.root.findAllByProps({ testID: 'model-catalog-check-failed' })).toHaveLength(0);
  // The machine re-probed after a CLI update and posted a longer list.
  state.agent = { ...state.agent, catalog: state.agent.catalog.map((axis: any) => axis.id === 'model'
    ? { ...axis, options: [...axis.options, { id: 'opus-next', name: 'Opus Next' }] } : axis) };
  await agentChanged();
  expect([...new Set(ids())]).toEqual([...saved, 'model-option-model-opus-next']);
});

it('shows that the opened model picker could not refresh when the machine is offline', async () => {
  const renderer = await render(); await openAgentManagement(renderer);
  phoneOperation.mockImplementationOnce(async (name: string) => {
    expect(name).toBe('refreshAgentModelCatalog');
    return { status: 'offline' };
  });
  await press(renderer, 'model-axis-model');
  const note = renderer.root.findAllByProps({ testID: 'model-catalog-check-failed' });
  expect(note.length).toBeGreaterThan(0);
  // The sheet body is height-bounded; a shrinking note clips its second line.
  expect(note[0].props.flexShrink).toBe(0);
  expect(renderer.root.findAllByProps({ testID: 'model-option-model-opus' }).length).toBeGreaterThan(0);
});

it('ignores an earlier picker open whose answer arrives after a reopen', async () => {
  const renderer = await render(); await openAgentManagement(renderer);
  let answerFirst: (value: unknown) => void = () => {};
  phoneOperation.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
  await press(renderer, 'model-axis-model');
  await press(renderer, 'model-axis-model');
  await press(renderer, 'model-axis-model');
  await act(async () => { answerFirst({ status: 'offline' }); });
  expect(renderer.root.findAllByProps({ testID: 'model-catalog-check-failed' })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: 'model-option-model-opus' }).length).toBeGreaterThan(0);
});
