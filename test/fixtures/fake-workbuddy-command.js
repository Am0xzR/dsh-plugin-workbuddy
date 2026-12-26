#!/usr/bin/env node
// Test-only WorkBuddy command bridge. Implements the stdin envelope / stdout
// NDJSON protocol from docs/command-bridge.md.
import process from 'node:process';

const mode = process.argv[2] ?? 'ok';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let envelope;
  try { envelope = JSON.parse(input); } catch {
    process.stderr.write('bad envelope\n');
    process.exit(2);
  }
  const write = (event, lineEnding = '\n') => process.stdout.write(`${JSON.stringify(event)}${lineEnding}`);
  const emitStatus = (state) => write({ type: 'status', state });

  if (mode === 'ok' || mode === 'echo') {
    emitStatus('running');
    write({ type: 'chunk', text: 'partial ' });
    if (mode === 'echo') {
      write({
        type: 'result',
        stopReason: 'completed',
        output: JSON.stringify({
          protocol: envelope.protocol,
          taskId: envelope.taskId,
          prompt: envelope.task.prompt,
          sessionId: envelope.parent.sessionId,
          toolApproval: envelope.policy.toolApproval,
        }),
      });
    } else {
      write({ type: 'chunk', text: 'answer' });
      write({ type: 'result', stopReason: 'completed', output: 'final answer' });
    }
    return;
  }

  if (mode === 'crlf') {
    // Split writes and CRLF line endings simulate a Windows bridge and arbitrary chunk boundaries.
    emitStatus('running');
    const lines = [
      JSON.stringify({ type: 'chunk', text: 'windows ' }),
      JSON.stringify({ type: 'chunk', text: 'bridge' }),
      JSON.stringify({ type: 'result', stopReason: 'completed' }),
      '',
    ].join('\r\n');
    let index = 0;
    const timer = setInterval(() => {
      if (index >= lines.length) { clearInterval(timer); return; }
      process.stdout.write(lines.slice(index, index + 5));
      index += 5;
    }, 2);
    return;
  }

  if (mode === 'env') {
    write({
      type: 'result',
      stopReason: 'completed',
      output: JSON.stringify({
        leak: process.env.LEAK_ME ?? null,
        pass: process.env.PASS_ME ?? null,
        dsh: process.env.DSH_SECRET ?? null,
      }),
    });
    return;
  }

  if (mode === 'fail') {
    emitStatus('running');
    write({ type: 'chunk', text: 'partial before failure' });
    process.stderr.write('stderr must never reach diagnostics: SUPER_SECRET_STDERR\n');
    process.exit(3);
  }

  if (mode === 'bad-json') {
    process.stdout.write('this is not json\n');
    return;
  }

  if (mode === 'hang') {
    emitStatus('running');
    write({ type: 'chunk', text: 'working ' });
    setInterval(() => {}, 1000);
    return;
  }

  if (mode === 'refuse') {
    write({ type: 'result', stopReason: 'refusal', output: 'I cannot do that.' });
    return;
  }

  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(4);
});
