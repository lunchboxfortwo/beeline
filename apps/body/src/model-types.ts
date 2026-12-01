export { isAllowedAgentModelConfigCategory } from '@beeline/api-contract/phone';

export interface AgentModelConfigOption {
  id: string;
  category: string;
  currentValue?: string;
  /** `description` is the harness's note; for an alias (`default`) it names the model it runs. */
  options: Array<{ id: string; name?: string; description?: string }>;
}
