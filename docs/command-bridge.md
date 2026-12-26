# Command bridge protocol (`transport: command`)

The command transport lets a custom local WorkBuddy bridge executable run on
the same machine as DeepSeek Harness. The default transport is `local`, which
calls the installed WorkBuddy CLI directly; use `command` only when you need a
custom bridge. The plugin owns process lifecycle, isolation and framing; the
bridge owns how it talks to WorkBuddy or to its CLI. The plugin never retries a
command run: it is **at-most-once**.

The plugin does not ship a bridge for the official WorkBuddy desktop app or
CLI. `test/fixtures/fake-workbuddy-command.js` is a test-only reference.

## Invocation

- `command`, `commandArgs`, `commandShell` and the working directory come from
  the DSH parent's working directory (`request.cwd`).
- No task data is passed in argv. The parent prompt crosses only on stdin.
- The child environment is rebuilt, not inherited: a small OS baseline
  (`PATH`, `HOME`, `SystemRoot`, `TEMP`, locale, ...) plus the names listed in
  `commandEnvPassthrough`. Ambient secrets, `DSH_*` and WorkBuddy tokens are
  not forwarded unless their names are explicitly listed.
- UTF-8 input and output. Any NDJSON line ending is accepted (`\n` or `\r\n`).

## stdin

One JSON document (the task envelope), optionally followed by a newline. The
schema is `dsh-workbuddy/v1`:

```json
{
  "protocol": "dsh-workbuddy/v1",
  "taskId": "dsh-run-uuid",
  "createdAt": "2026-12-26T00:00:00.000Z",
  "task": { "label": "short label", "prompt": "self-contained task text" },
  "parent": { "sessionId": "dsh-session-id", "cwd": "/absolute/path" },
  "context": {
    "mode": "explicit",
    "inheritedTranscript": false,
    "note": "The parent conversation is not shared. Use only this envelope and the task prompt."
  },
  "policy": { "toolApproval": "deny", "followUp": false, "outputFormat": "plain_text" },
  "limits": { "maxOutputBytes": 1048576 }
}
```

`policy.toolApproval` is `deny` or `allow_once`. The bridge must not ask the
human user for follow-up input; `followUp` is always `false`.

## stdout

One JSON object per line. Nothing else may be written to stdout; put logs on
stderr. Stderr is intentionally not captured because it may contain secrets.

| `type` | Fields | Meaning |
| --- | --- | --- |
| `status` | `state`: `running` or `collecting` | Optional progress. Unknown states are ignored. |
| `chunk` | `text`: string | Optional incremental output text. Appended within `maxOutputBytes`. |
| `result` | `stopReason`, optional `output`, optional `diagnostic` | Final result. Must appear at most once. |

`stopReason` is one of `completed`, `aborted`, `error`, `max-tokens`,
`refusal`. If `output` is present it replaces accumulated `chunk` text;
otherwise the chunks are the output. `diagnostic` is shown to the model and
must not contain prompts, tool input, credentials or raw stderr; the plugin
strips control characters and caps it at 1024 characters.

Example:

```jsonl
{"type":"status","state":"running"}
{"type":"chunk","text":"Working on it... "}
{"type":"chunk","text":"done."}
{"type":"result","stopReason":"completed","output":"Final answer with evidence."}
```

## Exit handling

| Situation | Plugin result |
| --- | --- |
| `result` event, exit code 0, `completed` | `completed`, output as above |
| `result` event with `aborted` / `error` / `max-tokens` / `refusal` | Mapped one-to-one; `completed` with a non-zero exit code becomes `error` |
| No `result` event, exit 0 | `error` (`COMMAND_FAILED`) with partial chunks |
| Non-zero exit or signal without `result` | `error` (`COMMAND_FAILED`) with partial chunks and safe exit facts |
| Non-JSON stdout, unknown event, duplicate result, stdout over limit | `error` (`COMMAND_PROTOCOL_ERROR`); the process is killed |
| `dispose()` or DSH cancel | Process tree is terminated; result is `aborted` |
| `taskTimeoutMs` exceeded | Process tree is terminated; result is `error` (`TASK_TIMEOUT`) |

Process-tree termination uses a detached process group on POSIX (`SIGTERM`,
then `SIGKILL` after `disposeGraceMs`) and `taskkill /T /F` on Windows.
`commandShell` is off by default. On Windows, enable it (or invoke
`cmd.exe /d /s /c wrapper.cmd`) when the bridge is a `.cmd` / `.bat` file.
`command` and `commandArgs` are trusted deployment configuration, never task
input.
