import type { AgentCommand } from '@beeline/api-contract/daemon';

export const promptPaths =
  'https://example.com/goal /tmp/goal /goal/file /goal.txt /goal?x /goal#anchor';

export const ffmpegRenderScript = [
  'import subprocess, tempfile, time',
  'command = ["ffmpeg", "-hide_banner", "-loglevel", "debug", "-debug_ts", "-f", "rawvideo", "-pixel_format", "gray", "-video_size", "8x8", "-i", "-", "-f", "null", "-"]',
  'child = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.PIPE)',
  'for frame in range(32768):',
  '    child.stdin.write(bytes(64))',
  'child.stdin.close()',
  'errors = child.stderr.read()',
  'if child.wait(): raise RuntimeError(errors[-1024:])',
  'print("RENDER_COMPLETE")',
].join('\n');

export const humanTurn: AgentCommand = {
  id: 'request',
  turnRequestId: 'request',
  rootCommandId: 'request',
  sourceMessageId: 'message',
  rootSourceMessageId: 'message',
  roomId: 'room',
  returnRoomId: 'room',
  agentId: 'agent',
  action: 'input',
  reason: 'human_tag',
  agentDepth: 0,
  createdAt: 0,
  source: {
    id: 'message',
    authorId: 'person',
    type: 'message',
    body: 'Please answer this request.',
    attachments: [],
    createdAt: 0,
    conversationContext: 'Recent conversation here\n> Optional /goal mode was discussed.',
    replyToMessageId: 'earlier-message',
    replyToAuthorName: 'Crayon',
    replyToExcerpt: 'The earlier /goal discussion.',
  },
};
