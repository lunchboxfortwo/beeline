import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';

import type { MessageReplyTarget } from './message-reply';
import type { PickedChatAttachment } from './chat-attachment-pick';

export type ComposerExtras = { replyTarget: MessageReplyTarget | null; attachments: PickedChatAttachment[] };
const emptyComposerExtras: ComposerExtras = { replyTarget: null, attachments: [] };

const activeDrafts = new Set<{ flush: () => Promise<void> }>();

/** Finish pending controlled-input saves before a deliberate web recovery reload. */
export async function flushActiveTextDrafts(): Promise<void> {
  await Promise.all([...activeDrafts].map((draft) => draft.flush()));
}

export interface DraftStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
}

// Reads, writes and deletes share the fence, including across remounts.
const queues = new Map<string, Promise<unknown>>();
const revisions = new Map<string, number>();
let nextRevision = 0;
// The last text each identity-scoped key held this session, so a reopened
// field paints it on the first frame instead of after the storage read. An
// entry is valid only while its storage revision is still the key's newest.
// It lives as long as this cache, and so does its sign-out reset.
type SubmittedMessage = { value: string | string[]; extras: ComposerExtras; revision: number };
type WarmDraft = SubmittedMessage & {
  storageRevision: number;
  consume: (submission: SubmittedMessage) => boolean;
};
const warm = new Map<string, WarmDraft>();
subscribeClientReset(() => warm.clear());
function warmValue(key: string | null) {
  const entry = key ? warm.get(key) : undefined;
  return entry && entry.storageRevision === (revisions.get(key!) ?? 0) ? entry : undefined;
}
function ordered<T>(key: string, action: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
  const settled = result.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return result;
}

export function textDraftKey(identity: string, context: string): string {
  return `beeline.text-draft.v1:${encodeURIComponent(identity)}:${encodeURIComponent(context)}`;
}

export class TextDraft<T extends string | string[]> {
  value: T;
  extras = emptyComposerExtras;
  private revision = 0;
  private storageRevision: number;
  private edited = false;
  private extrasEdited = false;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  /** Started from this session's newest text, which storage cannot replace. */
  private warmed = false;
  private listeners = new Set<() => void>();
  // A draft made before the last sign-out never writes the warm cache again.
  private readonly generation = clientResetGeneration();
  constructor(
    readonly key: string | null,
    private storage: DraftStorage,
    private initial: T,
    private legacyKey?: string,
  ) {
    const warmed = warmValue(key);
    this.warmed = warmed !== undefined && typeof warmed.value === typeof initial;
    this.value = this.warmed ? (warmed!.value as T) : initial;
    if (this.warmed) {
      this.extras = warmed!.extras;
      this.revision = warmed!.revision;
    }
    this.storageRevision = key ? (revisions.get(key) ?? 0) : 0;
  }
  private rememberWarm() {
    if (this.key && this.generation === clientResetGeneration() && this.isCurrentStorageRevision())
      warm.set(this.key, {
        value: this.value, extras: this.extras, revision: this.revision,
        storageRevision: this.storageRevision, consume: this.consumeMessage,
      });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify() {
    // React may replace a subscription while a synchronous input update is
    // being delivered. A live Set iterator would visit that replacement again.
    for (const listener of [...this.listeners]) listener();
  }
  get hasEdits() {
    return this.edited;
  }
  async hydrate(): Promise<void> {
    this.disposed = false;
    activeDrafts.add(this);
    if (!this.key) return;
    if (this.warmed) {
      // A send may have settled between rendering the field and mounting it.
      const latest = warmValue(this.key);
      if (!this.isCurrentStorageRevision()) {
        this.value = (latest?.value ?? this.initial) as T;
        this.extras = latest?.extras ?? emptyComposerExtras;
        this.revision = latest?.revision ?? 0;
        this.storageRevision = revisions.get(this.key) ?? 0;
        this.notify();
      }
      this.rememberWarm();
      return;
    }
    try {
      const raw = await ordered(this.key, async () => {
        const stored = await this.storage.getItem(this.key!);
        if (stored !== null || !this.legacyKey) return stored;
        const legacy = await this.storage.getItem(this.legacyKey);
        if (legacy !== null) {
          await this.storage.setItem(this.key!, JSON.stringify(legacy));
          await this.storage.removeItem(this.legacyKey);
        }
        return legacy === null ? null : JSON.stringify(legacy);
      });
      if (
        raw === null ||
        !this.isCurrentStorageRevision() ||
        this.disposed ||
        this.generation !== clientResetGeneration()
      )
        return;
      const record = JSON.parse(raw);
      const hasExtras = record && typeof record.text === 'string' && Array.isArray(record.attachments);
      const value: unknown = hasExtras ? record.text : record;
      if (
        typeof this.initial === 'string'
          ? typeof value === 'string'
          : Array.isArray(value) && value.every((item) => typeof item === 'string')
      ) {
        if (!this.extrasEdited && hasExtras) {
          this.extras = { replyTarget: record.replyTarget ?? null, attachments: record.attachments };
        }
        if (this.revision === 0) this.value = value as T;
        this.rememberWarm();
        this.notify();
      }
    } catch {
      /* Storage cannot interrupt the controlled input. */
    }
  }
  initialize = (value: T) => {
    if (this.edited) return;
    // Server defaults may arrive after hydration; a restored draft wins.
    if (JSON.stringify(this.value) !== JSON.stringify(this.initial)) return;
    this.initial = value;
    this.value = value;
    this.notify();
  };
  setExtras = (extras: ComposerExtras) => {
    if (this.extras === extras) return;
    this.extras = extras;
    this.extrasEdited = true;
    this.scheduleSave();
    this.notify();
  };
  set = (update: T | ((previous: T) => T)) => {
    const previous = this.value;
    this.value = typeof update === 'function' ? update(previous) : update;
    const changed = typeof previous === 'string' || typeof this.value === 'string'
      ? previous !== this.value
      : previous.length !== this.value.length || previous.some((item, index) => item !== this.value[index]);
    this.revision = ++nextRevision;
    this.scheduleSave();
    // An identical replacement still fences an in-flight send and hydration,
    // but a controlled input echo must not recursively repaint the same text.
    if (changed) this.notify();
  };
  private scheduleSave() {
    this.edited = true;
    this.markStorageRevision();
    this.rememberWarm();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.flush();
    }, 500);
  }
  private markStorageRevision() {
    this.storageRevision = ++nextRevision;
    if (this.key) revisions.set(this.key, this.storageRevision);
  }
  private isCurrentStorageRevision() {
    return !this.key || (revisions.get(this.key) ?? 0) === this.storageRevision;
  }
  capture = (reset = true) => {
    const revision = this.revision;
    return () => this.clearRevision(revision, reset);
  };
  private clearRevision(revision: number, reset: boolean) {
    if (
      this.revision !== revision ||
      !this.isCurrentStorageRevision()
    )
      return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.edited = false;
    this.revision = ++nextRevision;
    this.markStorageRevision();
    if (!reset) this.initial = this.value;
    if (reset)
      this.value = (typeof this.initial === 'string' ? '' : this.initial.map(() => '')) as T;
    if (reset) this.initial = this.value;
    // A cleared or sent draft leaves nothing to paint on the next open.
    const keepExtras = this.extras.replyTarget !== null || this.extras.attachments.length > 0;
    if (keepExtras) {
      this.edited = true;
      this.rememberWarm();
    } else if (this.key) warm.delete(this.key);
    this.notify();
    if (keepExtras) void this.flush();
    else if (this.key)
      void ordered(this.key, () => this.storage.removeItem(this.key!)).catch(() => undefined);
    return true;
  }
  /** Message composers consume sent text while retaining typing appended during a send. */
  captureMessage = () => {
    const submission = { value: this.value, extras: this.extras, revision: this.revision };
    let settled = false;
    return () => {
      if (settled || this.generation !== clientResetGeneration()) return false;
      settled = true;
      const consume = warmValue(this.key)?.consume ?? this.consumeMessage;
      return consume(submission);
    };
  };
  private consumeMessage = (submission: SubmittedMessage) => {
    if (!this.isCurrentStorageRevision()) return false;
    const current = this.extras;
    const attachments = current.attachments.filter(file => !submission.extras.attachments.includes(file));
    const replyTarget = current.replyTarget === submission.extras.replyTarget ? null : current.replyTarget;
    if (replyTarget !== current.replyTarget || attachments.length !== current.attachments.length)
      this.setExtras({ replyTarget, attachments });

    if (this.value === submission.value) return this.clearRevision(submission.revision, true);
    if (
      typeof submission.value !== 'string' || !submission.value ||
      typeof this.value !== 'string' ||
      !this.value.startsWith(submission.value)
    ) return false;
    this.set(this.value.slice(submission.value.length) as T);
    void this.flush();
    return true;
  };
  flush = async () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.key || !this.edited || !this.isCurrentStorageRevision()) return;
    const value = this.value;
    const empty = typeof value === 'string' ? value === '' : value.every((item) => item === '');
    const record = this.extras.replyTarget || this.extras.attachments.length
      ? { text: value, ...this.extras } : value;
    await ordered(this.key, () =>
      record === value && empty
        ? this.storage.removeItem(this.key!)
        : this.storage.setItem(this.key!, JSON.stringify(record)),
    ).catch(() => undefined);
  };
  dispose = () => {
    this.disposed = true;
    activeDrafts.delete(this);
    void this.flush();
  };
}
