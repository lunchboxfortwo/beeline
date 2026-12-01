import { useMemo } from 'react';
import { isAllowedAgentModelConfigCategory, type AgentDetailView, type AgentModelConfigOption } from '@beeline/api-contract/phone';
import { effortConfigAxis, fastModeConfigAxis } from '@/buzz/agent-model-picker';
import { MembersAction } from './members';

type Props = [
  selectedAgent: AgentDetailView | null,
  error: string | null,
  workspaceError: string | null,
  working: MembersAction | null,
];
export function useMembersPresentation([
  selectedAgent, error, workspaceError, working,
]: Props): [
  modelAxes: { model: AgentModelConfigOption | undefined; effort: AgentModelConfigOption | undefined; fast: AgentModelConfigOption | undefined; },
  displayedError: string | null,
  busy: boolean,
] {


  const modelAxes = useMemo(() => {
    const advertisedModel = selectedAgent?.catalog.find(
      (axis) => axis.category === 'model',
    )?.currentValue;
    const selectedModel = selectedAgent?.selected?.model ?? selectedAgent?.runtimeSelection?.model;
    const awaitingSelectedModelCatalog =
      Boolean(advertisedModel) && Boolean(selectedModel) && advertisedModel !== selectedModel;
    const live =
      selectedAgent?.catalog.filter(
        (axis) =>
          isAllowedAgentModelConfigCategory(axis.category, axis.id) && axis.options.length > 0,
      ) ?? [];
    return {
      model: live.find((axis) => axis.category === 'model'),
      // Effort choices may be model-specific. After a model switch, offer
      // nothing until the agent republishes a catalog whose current model
      // matches the persisted human selection.
      effort: awaitingSelectedModelCatalog ? undefined : effortConfigAxis(live),
      fast: awaitingSelectedModelCatalog ? undefined : fastModeConfigAxis(live),
    };
  }, [selectedAgent]);

  const displayedError = error ?? workspaceError;
  const busy = working !== null;
  return [modelAxes, displayedError, busy];
}
