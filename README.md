# pi-pause

A [pi](https://github.com/earendil-works/pi) extension that pauses a running agent and resumes it later, without aborting the run and without adding anything to the conversation.

Toggle with `ctrl+shift+s` (configurable, see below) or `/pause`. While paused the footer shows `PAUSED` and the working row says how to resume. Escape still aborts as usual, and resumes first.

## What gets paused

| Phase | How |
|---|---|
| Token streaming | `provider_stream_event` handlers are awaited inside the provider's read loop, so holding one stops pi from reading the response. The server keeps generating into the socket buffer, and the rest of the response arrives in one burst on resume. |
| Before a model request | `context` is held, so no new request goes out. |
| Before a tool runs | `tool_call` is held. |
| A running tool | Every child process of pi is sent `SIGSTOP`, then `SIGCONT` on resume. A `bash` loop stops ticking mid-command. |
| A finished tool | `tool_result` is held, so the result does not reach the model. |

## Limits

- A long pause mid-stream holds an HTTP response open. A 4-minute pause on Anthropic completed fine. Much longer pauses may hit a server or proxy timeout, and pi then retries the request.
- Tool timeouts keep counting while a process is stopped. A `bash` call with `timeout: 60` paused for 60s is killed.
- While a tool runs, `SIGSTOP` goes to every descendant of pi, including MCP servers and subagent processes.
- Work done in-process by a tool (for example a `fetch`) is not stopped. Only its result is held.
- The elapsed time on a tool includes the paused time.

## Configuration

To change the shortcut, create `~/.pi/agent/pause.json` (or `$PI_CODING_AGENT_DIR/pause.json`):

```json
{ "shortcut": "alt+s" }
```

The key format is described in pi's `docs/keybindings.md`. Run `/reload` after changing it. Avoid keys pi already uses, such as `ctrl+p`, which cycles models.

## Install

```
pi install ~/Code/pi-pause
```
