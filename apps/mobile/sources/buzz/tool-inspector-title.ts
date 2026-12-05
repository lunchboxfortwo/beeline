import type { ToolLedgerLine } from './tool-ledger';
import type { ToolIdentityLookup } from './tool-identity-lookup';
import { displayFilePath } from './tool-display-paths';
import { formatProseLinkLabel, parseInputObject } from './tool-output-parsers';
import { formatSentMessage } from './tool-output-message';

export function inspectorStepTitle(line: ToolLedgerLine, lookup?: ToolIdentityLookup): string {
  const { files } = line;
  const path = files?.[0]?.path;
  if (path && (line.verb === 'read' || line.fileOperation === 'change')) {
    const filename = path.split(/[\\/]/).at(-1) || displayFilePath(path);
    const extra = (files?.length ?? 1) - 1;
    return filename + (extra ? ` (+${extra})` : '');
  }
  const label = (!line.outputHidden ? line.sheet?.grantedCommand : undefined) ?? line.sheet?.title ?? line.command ?? line.label;
  if (line.verb === 'read' && line.fileOperation === 'other') return label.replace(/^Read\s+/i, '');
  if (line.outcome === 'running' && !line.outputHidden && (line.verb === 'sent' || line.verb === 'replied')) {
    const message = formatSentMessage(parseInputObject(line.input), label, lookup);
    if (message) return message.title.replace(/^Sent message/, 'Message');
  }
  if (line.receipt && label.toLowerCase().includes(line.receipt.toLowerCase())) {
    const message = !line.outputHidden ? formatSentMessage(parseInputObject(line.input), label, lookup) : undefined;
    return message?.title ?? line.receipt;
  }
  if (line.plan) return line.label.replace(/^plan\b/, 'Plan');
  if (line.verb === 'fetched') {
    return label.replace(/^Fetched\s+/i, '').replace(/https?:\/\/\S+/i, url => formatProseLinkLabel(url));
  }
  return label;
}
