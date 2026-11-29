import type { CornerBrief } from '@beeline/api-contract/daemon';
import {
  assembleSessionPrompt,
  cornerHasRepositoryWork,
  sessionSections,
  type AssembledSessionPrompt,
  type SessionPromptContext,
} from './prompt-assembly.js';

export type BriefFreeContext = Omit<SessionPromptContext, 'brief' | 'cornerPrepareScript'>;

interface RulesForTurn {
  /** Changed sections for a harness that holds the rules as its system prompt. */
  readonly text: string;
  /** The rebuilt per-turn rules, empty for a harness that honors the session prompt. */
  readonly turnPrefix: string;
  /** Record the rebuilt rules as delivered; call only after an answered turn. */
  commit(): void;
}

/**
 * The session prompt is built from the brief present at start, and a brief
 * often arrives later. These rules rebuild from the current brief each turn,
 * so a session follows the current brief without restarting.
 */
export class SessionRules {
  private delivered: ReadonlyMap<string, string>;
  readonly initial: AssembledSessionPrompt;

  /** `cornerPrepare`: a repository-backed thread whose checkout defines corner:prepare. */
  constructor(
    private readonly context: BriefFreeContext,
    private readonly cornerPrepare: boolean,
    brief: CornerBrief | undefined,
  ) {
    this.initial = assembleSessionPrompt(this.withBrief(brief));
    this.delivered = hashes(this.initial);
  }

  /**
   * A harness that reads the rules every turn gets the rebuilt prefix; one that
   * holds them as its system prompt gets each changed section once, labeled as
   * replacing the earlier one.
   */
  forTurn(brief: CornerBrief | undefined, prefixCarriesRules: boolean): RulesForTurn {
    const context = this.withBrief(brief);
    const assembled = assembleSessionPrompt(context);
    const current = hashes(assembled);
    const commit = () => {
      this.delivered = current;
    };
    if (prefixCarriesRules) return { text: '', turnPrefix: assembled.turnPrefix, commit };
    const blocks = sessionSections(context)
      .filter(({ section }) => this.delivered.get(section.id) !== current.get(section.id))
      .map(({ section, text }) => `These ${section.topic} rules replace the earlier thread rules for ${section.topic}:\n${text}`);
    for (const id of this.delivered.keys())
      if (!current.has(id)) blocks.push(`The earlier thread rules for ${id} no longer apply.`);
    return { text: blocks.join('\n\n'), turnPrefix: assembled.turnPrefix, commit };
  }

  private withBrief(brief: CornerBrief | undefined): SessionPromptContext {
    return {
      ...this.context,
      ...(brief ? { brief } : {}),
      cornerPrepareScript: this.cornerPrepare && cornerHasRepositoryWork(brief),
    };
  }
}

function hashes(prompt: AssembledSessionPrompt): ReadonlyMap<string, string> {
  return new Map(prompt.report.map((section) => [section.id, section.hash]));
}
