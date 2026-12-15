# pi-pause

A [pi](https://github.com/earendil-works/pi) extension that pauses a running agent and resumes it later, without aborting the run and without adding anything to the conversation.

Toggle with `ctrl+shift+s` (configurable, see below) or `/pause`. While paused the working row says how to resume. Escape still aborts as usual, and resumes first.

**Note:** this extension replaces the built-in `bash` tool with an identical one whose timeout stops counting while paused. If another extension also registers a `bash` tool, whichever loads last wins.

## What gets paused

| Phase | How |
|---|---|
| Token streaming | `provider_stream_event` handlers are awaited inside the provider's read loop, so holding one stops pi from reading the response. The server keeps generating into the socket buffer, and the rest of the response arrives in one burst on resume. |
| Before a model request | `context` is held, so no new request goes out. |
| Before a tool runs | `tool_call` is held. |
| A running tool | Every child process of pi is sent `SIGSTOP`, then `SIGCONT` on resume. A `bash` loop stops ticking mid-command. |
| `bash` timeout | The `bash` tool is replaced by the built-in one with a timeout that stops counting while paused. |
| Elapsed time | A tool's `Elapsed` and `Took` leave out the paused time. |
| A finished tool | `tool_result` is held, so the result does not reach the model. |

## Limits

- A long pause mid-stream holds an HTTP response open. A 4-minute pause on Anthropic completed fine. Much longer pauses may hit a server or proxy timeout, and pi then retries the request.
- Timeouts of tools other than `bash` keep counting while paused.
- A `sleep` counts wall time even while stopped, so a `sleep 30` paused past its end returns as soon as it resumes.
- While a tool runs, `SIGSTOP` goes to every descendant of pi, including MCP servers and subagent processes.
- Work done in-process by a tool (for example a `fetch`) is not stopped. Only its result is held.
- After `/reload` or resuming a session, `Took` shows the stored duration, which includes the paused time.

## Configuration

To change the shortcut, create `~/.pi/agent/pause.json` (or `$PI_CODING_AGENT_DIR/pause.json`):

```json
{ "shortcut": "alt+s" }
```

The key format is described in pi's `docs/keybindings.md`. Run `/reload` after changing it. Avoid keys pi already uses, such as `ctrl+p`, which cycles models.

## Install

```
pi install npm:@burneikis/pi-pause
```

Or from GitHub:

```
pi install git:github.com/burneikis/pi-pause
```
