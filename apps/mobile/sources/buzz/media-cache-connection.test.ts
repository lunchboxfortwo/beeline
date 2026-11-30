import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { resetClientState } from '@/sync/client-reset';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import * as mediaCacheConnection from './media-cache-connection';
import {
  mediaCacheSessionEpoch,
  requestMediaLink,
  requestMediaPlayback,
  subscribeMediaCacheBoundary,
} from './media-cache-connection';

vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn() }));

const id = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  resetClientState();
  vi.mocked(monolithPhoneOperation).mockReset();
});

afterEach(() => {
  resetClientState();
  vi.restoreAllMocks();
});

it('removes client-side readMediaMetadata permission checks from the module surface', () => {
  expect('mediaMetadataFor' in mediaCacheConnection).toBe(false);
  expect('mediaMetadataCurrent' in mediaCacheConnection).toBe(false);
  expect(monolithPhoneOperation).not.toHaveBeenCalled();
});

it('notifies boundary listeners and advances session epoch on identity reset', () => {
  const before = mediaCacheSessionEpoch();
  const boundary = vi.fn();
  const stop = subscribeMediaCacheBoundary(boundary);
  resetClientState();
  expect(mediaCacheSessionEpoch()).toBe(before + 1);
  expect(boundary).toHaveBeenCalledWith({ kind: 'identity' });
  expect(monolithPhoneOperation).not.toHaveBeenCalled();
  stop();
});

it('requests links and playback through ordinary socket operations', async () => {
  const link = { url: 'https://media.test/signed', expiresIn: 60 };
  vi.mocked(monolithPhoneOperation).mockResolvedValue(link);
  expect(await requestMediaLink(id)).toBe(link);
  expect(await requestMediaPlayback(id)).toBe(link);
  expect(monolithPhoneOperation).toHaveBeenNthCalledWith(1, 'readMediaLink', { objectId: id });
  expect(monolithPhoneOperation).toHaveBeenNthCalledWith(2, 'readMediaPlayback', { objectId: id });
});
