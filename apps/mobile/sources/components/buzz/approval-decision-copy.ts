import type { RoomViewIdentity } from '@beeline/api-contract/phone';
import { ledgerStamp } from '@/buzz/relative-time';

const NEGATIVE_STATUSES = new Set(['denied', 'deny', 'expired', 'failed', 'revoked']);

export function approvalDecisionTone(status: string | undefined): 'failed' | 'quiet' {
  return status && NEGATIVE_STATUSES.has(status) ? 'failed' : 'quiet';
}

export function approvalDecisionNote(status: string, by: RoomViewIdentity | undefined, at: number, viewerPubkey?: string, action?: string): string {
  if (status === 'expired' && action) return `The request to ${action} expired · ${ledgerStamp(at)}`;
  const verb = ['denied', 'deny'].includes(status) ? 'Denied' : status === 'expired' ? 'Expired' : status === 'failed' ? 'Failed' : status === 'revoked' ? 'Revoked' : 'Allowed';
  const who = by ? ` by ${by.pubkey === viewerPubkey ? 'you' : `@${(by.handle ?? by.name).replace(/^@/, '')}`}` : '';
  return `${verb}${who} · ${ledgerStamp(at)}`;
}


/**
 * A settled grant in one line: the outcome with its scope, then what was asked.
 * The decider is named only when it was someone other than the viewer; the
 * time and machine stay in the details.
 */
export function grantOutcomeLine(status: string, title: string, by: RoomViewIdentity | undefined, viewerPubkey?: string): string {
  const outcome = status === 'approved' ? 'Allowed always' : status === 'once' ? 'Allowed once'
    : ['denied', 'deny'].includes(status) ? 'Denied' : status === 'expired' ? 'Expired' : status === 'failed' ? 'Failed'
    : status === 'revoked' ? 'Revoked' : 'Allowed';
  const who = by && by.pubkey !== viewerPubkey ? ` by @${(by.handle ?? by.name).replace(/^@/, '')}` : '';
  return `${outcome}${who} · ${title}`;
}
