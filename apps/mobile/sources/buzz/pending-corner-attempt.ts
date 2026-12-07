import { useSyncExternalStore } from 'react';
import { subscribeClientReset } from '@/sync/client-reset';

export const PENDING_CORNER_ROUTE_PREFIX = 'pending-corner:';

export function pendingCornerRouteId(attemptId: string): string {
  return `${PENDING_CORNER_ROUTE_PREFIX}${attemptId}`;
}

export function parsePendingCornerAttemptId(channelId: string | undefined): string | undefined {
  if (!channelId || !channelId.startsWith(PENDING_CORNER_ROUTE_PREFIX)) return undefined;
  const attemptId = channelId.slice(PENDING_CORNER_ROUTE_PREFIX.length).trim();
  return attemptId || undefined;
}

export type PendingCornerAttemptRecord = {
  readonly attemptId: string;
  readonly parentRoomId: string;
  readonly title: string;
  readonly clientCornerId: string;
  readonly status: 'pending' | 'bound' | 'failed';
  readonly authoritativeCornerId: string | null;
  readonly draft: string;
};

type DeferredResolution = {
  promise: Promise<string>;
  resolve: (cornerId: string) => void;
  reject: (error: unknown) => void;
  settled: boolean;
};

const attempts = new Map<string, PendingCornerAttemptRecord>();
const waiters = new Map<string, DeferredResolution>();
const submittedDrafts = new Map<string, Set<{ text: string }>>();
const listeners = new Set<() => void>();
let visibleAttemptId: string | null = null;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function createDeferred(): DeferredResolution {
  let resolve!: (cornerId: string) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Avoid unhandled rejection warnings when nobody is awaiting Send during failure.
  promise.catch(() => undefined);
  return { promise, resolve, reject, settled: false };
}

export function beginPendingCornerAttempt(input: {
  attemptId: string;
  parentRoomId: string;
  title: string;
  clientCornerId: string;
  initialDraft?: string;
}): PendingCornerAttemptRecord {
  const record: PendingCornerAttemptRecord = {
    attemptId: input.attemptId,
    parentRoomId: input.parentRoomId,
    title: input.title,
    clientCornerId: input.clientCornerId,
    status: 'pending',
    authoritativeCornerId: null,
    draft: input.initialDraft ?? '',
  };
  attempts.set(input.attemptId, record);
  waiters.set(input.attemptId, createDeferred());
  notify();
  return record;
}

export function bindPendingCornerAttempt(
  attemptId: string,
  authoritativeCornerId: string,
): PendingCornerAttemptRecord | undefined {
  const existing = attempts.get(attemptId);
  if (!existing) return undefined;
  const next: PendingCornerAttemptRecord = {
    ...existing,
    status: 'bound',
    authoritativeCornerId,
  };
  attempts.set(attemptId, next);
  const deferred = waiters.get(attemptId);
  if (deferred && !deferred.settled) {
    deferred.settled = true;
    deferred.resolve(authoritativeCornerId);
  }
  notify();
  return next;
}

export function failPendingCornerAttempt(
  attemptId: string,
  error: unknown,
): { draft: string; ownedRoute: boolean } {
  const existing = attempts.get(attemptId);
  const ownedRoute = visibleAttemptId === attemptId;
  const drafts = submittedDrafts.get(attemptId);
  const draft = [...Array.from(drafts ?? [], (entry) => entry.text), existing?.draft ?? '']
    .filter(Boolean).join('\n');
  submittedDrafts.delete(attemptId);
  if (existing) {
    attempts.set(attemptId, {
      ...existing,
      status: 'failed',
      draft,
    });
  }
  const deferred = waiters.get(attemptId);
  if (deferred && !deferred.settled) {
    deferred.settled = true;
    deferred.reject(error);
  }
  notify();
  return { draft, ownedRoute };
}

/** Return any already submitted text with the unsent draft if creation fails. */
export function holdPendingCornerDraft(attemptId: string, text: string): () => void {
  const drafts = submittedDrafts.get(attemptId) ?? new Set();
  submittedDrafts.set(attemptId, drafts);
  const entry = { text };
  drafts.add(entry);
  return () => {
    drafts.delete(entry);
    if (!drafts.size && submittedDrafts.get(attemptId) === drafts) submittedDrafts.delete(attemptId);
  };
}

export function setPendingCornerAttemptDraft(attemptId: string, draft: string): void {
  const existing = attempts.get(attemptId);
  if (!existing || existing.draft === draft) return;
  attempts.set(attemptId, { ...existing, draft });
}

export function claimVisiblePendingCornerAttempt(attemptId: string): () => void {
  const changed = visibleAttemptId !== attemptId;
  visibleAttemptId = attemptId;
  if (changed) notify();
  return () => {
    if (visibleAttemptId === attemptId) {
      visibleAttemptId = null;
      notify();
    }
  };
}

function hasVisiblePendingCornerAttempt(): boolean {
  return visibleAttemptId !== null;
}

export function useHasVisiblePendingCornerAttempt(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hasVisiblePendingCornerAttempt,
    hasVisiblePendingCornerAttempt,
  );
}

export function getPendingCornerAttempt(
  attemptId: string | undefined,
): PendingCornerAttemptRecord | undefined {
  return attemptId ? attempts.get(attemptId) : undefined;
}

export function waitForPendingCornerAttempt(attemptId: string): Promise<string> {
  const existing = attempts.get(attemptId);
  if (existing?.status === 'bound' && existing.authoritativeCornerId) {
    return Promise.resolve(existing.authoritativeCornerId);
  }
  const deferred = waiters.get(attemptId);
  if (deferred) return deferred.promise;
  return Promise.reject(new Error('Thread creation is no longer active'));
}

export function usePendingCornerAttempt(
  attemptId: string | undefined,
): PendingCornerAttemptRecord | undefined {
  return useSyncExternalStore(
    (listener) => {
      if (!attemptId) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => getPendingCornerAttempt(attemptId),
    () => getPendingCornerAttempt(attemptId),
  );
}

export function resetPendingCornerAttempts(): void {
  attempts.clear();
  waiters.clear();
  submittedDrafts.clear();
  visibleAttemptId = null;
  notify();
}

subscribeClientReset(resetPendingCornerAttempts);
