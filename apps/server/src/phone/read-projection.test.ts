import { expect, it } from 'vitest';
import { decorateAttachments, projectedMessage } from './read-projection.js';
import { artifactFacts } from './message-enrichment.js';
import type { MessageRow } from './types.js';

it('W15 projects historical opening cards as threads without changing names or person-authored text', () => {
  const row: MessageRow = {
    id: 'message', room_id: 'room', author_id: 'person', author_kind: 'human', author_name: 'Maya',
    author_handle: null, author_avatar: null, author_face: null, text: 'Maya opened a corner corner-case',
    presentation: 'card', attachments: [], tagged_ids: [], reply_to_message_id: null,
    root_message_id: null, request_id: null, turn_id: null, agent_model: null, activity: null,
    durable_fact: null, card_type: 'daemon-fact', card: { type: 'corner-open', cornerId: 'thread', name: 'corner-case' },
    system_event: { subject: { kind: 'person', name: 'Maya' }, verb: 'opened a corner', object: { text: 'corner-case', id: 'thread' } },
    created_at: new Date(),
  };
  const projected = projectedMessage(row, 'https://example.com');
  expect(projected.text).toBe('Maya opened a thread corner-case');
  expect(projected.systemEvent?.verb).toBe('opened a thread');
  expect(row.system_event?.verb).toBe('opened a corner');
  expect(projectedMessage({ ...row, presentation: 'message', card_type: null, card: null, system_event: null }, 'https://example.com').text)
    .toBe(row.text);
});

it('tells the phone how a workflow run ended, only on workflow run cards', () => {
  const row: MessageRow = {
    id: 'message', room_id: 'room', author_id: 'agent', author_kind: 'agent', author_name: 'Ruby',
    author_handle: null, author_avatar: null, author_face: null, text: 'Ruby handed off blocked · run 215b8d09',
    presentation: 'card', attachments: [], tagged_ids: [], reply_to_message_id: null,
    root_message_id: null, request_id: null, turn_id: null, agent_model: null, activity: null,
    durable_fact: null, card_type: 'workflow-handoff', card: { runId: 'run', status: 'failed' },
    system_event: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Ruby' }, verb: 'handed off' },
    created_at: new Date(),
  };
  const end = (patch: Partial<MessageRow>) => projectedMessage({ ...row, ...patch }, 'https://example.com').workflowRunEnd;
  expect(end({})).toBe('failed');
  expect(end({ presentation: 'system', system_event: null, card: { runId: 'run', status: 'abandoned' } })).toBe('abandoned');
  expect(end({ card: { runId: 'run', status: 'done' } })).toBe('done');
  expect(end({ card: { runId: 'run' } })).toBeUndefined();
  expect(end({ card_type: 'choice' })).toBeUndefined();
});

it('stamps width, height, thumbhash, sha256, and thumbnailUrl without expiresAt for media and artifact rows', () => {
  const mediaId = '11111111-1111-4111-8111-111111111111';
  const mediaPreviewId = '22222222-2222-4222-8222-222222222222';
  const artifactId = '33333333-3333-4333-8333-333333333333';
  const artifactPreviewId = '44444444-4444-4444-8444-444444444444';
  const origin = 'https://server.usebeeline.app';
  const thumbhash = 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==';

  const row: MessageRow = {
    id: 'a'.repeat(64), room_id: '55555555-5555-4555-8555-555555555555',
    author_id: 'b'.repeat(64), author_kind: 'human', author_name: 'Maya',
    author_handle: 'maya', author_avatar: null, author_face: null,
    text: 'Uploads', presentation: 'message',
    attachments: [
      { url: `/v1/media/${mediaId}`, name: 'photo.png', mimeType: 'image/png', size: 80_000 },
      { url: `/v1/media/${artifactId}`, name: 'report.html', mimeType: 'text/html', size: 4_096 },
    ],
    tagged_ids: [], reply_to_message_id: null, root_message_id: null, request_id: null,
    turn_id: null, agent_model: null, activity: null, durable_fact: null,
    card_type: null, card: null, system_event: null, created_at: new Date(),
  };

  const projected = projectedMessage(row, origin);
  const facts = {
    expired: new Set<string>(),
    artifacts: artifactFacts([
      {
        id: mediaId,
        kind: 'media',
        title: 'upload-default-name',
        mime: 'image/png',
        size: '80000',
        sha256: 'c'.repeat(64),
        width: 1600,
        height: 1200,
        thumbhash,
        preview_object_id: mediaPreviewId,
        author: 'maya',
      },
      {
        id: artifactId,
        kind: 'artifact',
        title: 'Quarterly Report',
        mime: 'text/html',
        size: '4096',
        sha256: 'd'.repeat(64),
        width: 640,
        height: 400,
        thumbhash,
        preview_object_id: artifactPreviewId,
        author: 'crayon',
      },
    ], origin),
  };

  const [decorated] = decorateAttachments([projected], facts);
  const [mediaAttachment, artifactAttachment] = decorated!.attachments!;

  expect(mediaAttachment).toEqual({
    url: `${origin}/v1/media/${mediaId}`,
    name: 'photo.png',
    mimeType: 'image/png',
    size: 80_000,
    author: 'maya',
    sha256: 'c'.repeat(64),
    width: 1600,
    height: 1200,
    thumbhash,
    thumbnailUrl: `${origin}/v1/media/${mediaPreviewId}`,
  });
  expect(mediaAttachment).not.toHaveProperty('kind');
  expect(mediaAttachment).not.toHaveProperty('title');
  expect(mediaAttachment).not.toHaveProperty('expiresAt');

  expect(artifactAttachment).toEqual({
    url: `${origin}/v1/media/${artifactId}`,
    name: 'report.html',
    mimeType: 'text/html',
    size: 4_096,
    kind: 'artifact',
    title: 'Quarterly Report',
    author: 'crayon',
    sha256: 'd'.repeat(64),
    width: 640,
    height: 400,
    thumbhash,
    thumbnailUrl: `${origin}/v1/media/${artifactPreviewId}`,
  });
  expect(artifactAttachment).not.toHaveProperty('expiresAt');
});
