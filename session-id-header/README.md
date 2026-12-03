# Session ID header

Adds the pi session id to every outgoing provider request. Use it when a
gateway, proxy, or log pipeline groups traffic per session.

Default header: `x-session-id`.

## Configure

Set `PI_SESSION_ID_HEADERS` to a comma-separated list of header names:

```bash
PI_SESSION_ID_HEADERS=x-session-id,x-parent-session-id pi
```

Whitespace around names is ignored. Unset or empty falls back to
`x-session-id`.

## Install

```bash
pi install npm:@kienxuandaoit89/pi-session-id-header
```

Or from the repo, or a local copy:

```bash
pi install git:github.com/kienxuandaoit89/my_pi_extensions
pi install ./session-id-header
```
