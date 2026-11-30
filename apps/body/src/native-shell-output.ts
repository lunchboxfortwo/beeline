import { AGENT_BEHAVIORS } from './agent-command.js';

/** Session env carrying the agent-facing line for a refused write. */
export const WRITE_REFUSED_NOTE_ENV = 'BEELINE_WRITE_REFUSED_NOTE';

/** Names the folders a thread session can write after a read-only refusal. */
export function writeRefusedNote(checkout: string, scratch: string): string {
  return `That folder is read-only. You can write in ${checkout} and ${scratch}.`;
}

// Standalone: native hooks cannot import the helper's dependency tree.
export const NATIVE_SHELL_OUTPUT_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
if (process.argv[2] === 'stream') {
  const file = process.argv[3];
  const fd = fs.openSync(file, 'w', 0o600);
  const notice = Buffer.from('\n[Shell output capped; full output: ' + file + '. Read a bounded range to recover omitted text.]\n');
  const size = 1024;
  let shown = 0, tail = Buffer.alloc(0), capped = false, refused = false, partial = '';
  const denied = [];
  // A refused write reads EROFS on a read-only bind, but many tools print a
  // plain "Permission denied". Count that only when the failure was a write.
  const scan = line => {
    if (/Read-only file system|EROFS/.test(line)) refused = true;
    else if (denied.length < 20 && /Permission denied|EACCES/.test(line)) denied.push(line.slice(0, 1000));
  };
  const writable = target => { try { fs.accessSync(target, fs.constants.W_OK); return true; } catch { return false; } };
  const writeDenied = line => {
    if (/for reading|cannot read|read error|cannot access|cannot open directory|cannot stat/i.test(line)) return false;
    if (/cannot (create|touch|remove|move|overwrite|write|make)|for writing|(failed|unable|could not) to (create|write|save)/i.test(line)) return true;
    const target = line.match(/['"‘“]([^'"’”\n]+)['"’”]/)?.[1] ?? line.match(/(?:^|\s)(\/[^\s:'"]+)/)?.[1];
    if (!target) return false;
    // Only a path known to exist, or known to be missing, is evidence. A stat
    // the session may not make (an untraversable parent) proves no write.
    const probe = target => {
      try { fs.statSync(target); return 'exists'; } catch (error) {
        return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unknown';
      }
    };
    let found = path.resolve(target);
    let state = probe(found);
    if (state === 'exists') {
      // An unreadable path means the refusal was a read; a readable one, a write.
      try { fs.accessSync(found, fs.constants.R_OK); } catch { return false; }
      return !writable(found);
    }
    while (state === 'missing') {
      const parent = path.dirname(found);
      if (parent === found) return false;
      found = parent;
      state = probe(found);
    }
    if (state !== 'exists') return false;
    // A new file needs a folder the session can enter but not write.
    try { fs.accessSync(found, fs.constants.X_OK); } catch { return false; }
    return !writable(found);
  };
  process.stdin.on('data', chunk => {
    fs.writeSync(fd, chunk);
    const lines = (partial + chunk.toString('latin1')).split('\n');
    partial = lines.pop().slice(-4096);
    lines.forEach(scan);
    const head = chunk.subarray(0, Math.max(0, size - shown));
    if (head.length) { process.stdout.write(head); shown += head.length; }
    const rest = chunk.subarray(head.length);
    if (rest.length) {
      if (!capped) { process.stdout.write(notice); capped = true; }
      tail = Buffer.concat([tail, rest]).subarray(-size);
    }
  });
  process.stdin.on('end', () => {
    fs.closeSync(fd);
    if (capped) process.stdout.write(tail);
    scan(partial);
    refused ||= denied.some(writeDenied);
    const note = process.env.${WRITE_REFUSED_NOTE_ENV};
    if (refused && note) process.stdout.write('\n' + note + '\n');
  });
  return;
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  const outputFormats = ${JSON.stringify(Object.fromEntries(Object.entries(AGENT_BEHAVIORS).map(([kind, behavior]) => [kind, behavior.nativeShellHook?.output])))};
  const outputFormat = outputFormats[process.argv[2]];
  if (!['Bash', 'Shell'].includes(event.tool_name) || typeof event.tool_input?.command !== 'string') { console.log('{}'); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beeline-shell-output-'));
  fs.chmodSync(directory, 0o700);
  const quote = text => "'" + text.replaceAll("'", String.fromCharCode(39, 92, 39, 39)) + "'";
  const output = path.join(directory, 'output.txt'), status = path.join(directory, 'status');
  // Each native invocation has its own shell. Keep its shell language, stdin
  // and exit status, and wait for the capper before returning the result.
  const command = '(\n(\n' + event.tool_input.command + '\n)\n_beeline_output_status=$?\nprintf "%s" "$_beeline_output_status" > ' + quote(status) +
    '\n) 2>&1 | ' + quote(process.execPath) + ' ' + quote(__filename) + ' stream ' + quote(output) +
    '\nexit "$(' + '/bin/cat ' + quote(status) + ')"';
  const updated = { ...event.tool_input, command };
  console.log(JSON.stringify(outputFormat === 'updated-input' ? { updated_input: updated } : {
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated }
  }));
  return;
});
`;

export function nativeShellHookCommand(script: string, harness: 'claude' | 'codex' | 'cursor'): string {
  const quote = (text: string) => `'${text.replaceAll("'", String.fromCharCode(39, 92, 39, 39))}'`;
  return `${quote(process.execPath)} ${quote(script)} ${harness}`;
}

export function nativeShellHookConfig(command: string, event: 'PreToolUse' | 'PostToolUse' = 'PreToolUse') {
  return { hooks: { [event]: [{ matcher: '^Bash$', hooks: [{ type: 'command', command }] }] } };
}
