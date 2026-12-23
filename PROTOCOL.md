# Protocol

This document defines the public local protocol for the CLI, native host, and Chromium extension. Transport details are fixed at the frame boundary; message payloads are versioned and stable.

## Trust model and transports

There are two local hops:

1. **CLI → native host:** a user-only Unix-domain socket. Each frame is a 4-byte **big-endian** unsigned length followed by one UTF-8 JSON object.
2. **Native host ↔ extension:** Chrome Native Messaging. Each frame is a 4-byte **little-endian** unsigned length followed by one UTF-8 JSON object, as required by Chromium.

The generated Native Messaging registration must list only the exact extension identity in `allowed_origins`; the host rejects other callers. The CLI socket directory is mode `0700`, and the socket and random token file are mode `0600` where supported. The host checks the peer UID where supported.

Frames are bounded before allocation and parsed as one JSON value. Malformed, oversized, truncated, stale, or unauthorized frames receive a structured error or close the connection. Implementations must use request timeouts and cancellation rather than waiting forever.

## CLI evidence composition (0.5.0)

`qa pack DIR`, `timelapse DIR FRAMES INTERVAL_SECONDS`, and `doctor` are client-side compositions, not new wire commands. They reuse the existing scoped requests with fresh request IDs; protocol version remains 1. Capture requires a resolved session key and does not create, navigate or stop sessions. Packs retain per-command success/error metadata and exit nonzero when incomplete. Timelapse supports 1–120 visible screenshots at 2–30 second minimum intervals, with actual monotonic offsets; it is not a video stream. `doctor` reports observed extension-version drift and an unknown loaded-host version when the transport does not supply one. See README for the artifact schema and source invocation.

## CLI request

Every CLI request has this shape:

```json
{
  "version": 1,
  "kind": "request",
  "request_id": "req_01J...",
  "command": "tabs.list",
  "session_key": "agent-a",
  "params": {},
  "token": "<random local token>"
}
```

Fields:

- `version` is the integer protocol version (`1`).
- `kind` is exactly `request`.
- `request_id` is a client-generated ID unique for the connection and echoed in the response.
- `command` is a documented command string.
- `session_key` is optional, matching `^[A-Za-z0-9_.:-]{1,128}$`. It routes the **entire request**, including batches and cancellation, to one isolated session context. Omission means the legacy `default` context; it never selects a different active agent. This is a routing key, not an authentication credential. Same-user clients can deliberately address any key.
- `params` is a command-specific JSON object. Batch actions cannot override the envelope session key.
- `token` authenticates the CLI to the native host. It is stripped before forwarding and is never treated as browser content.

## Extension response

A successful response is:

```json
{
  "version": 1,
  "kind": "response",
  "request_id": "req_01J...",
  "ok": true,
  "result": {
    "session_id": "session_01J..."
  }
}
```

An error response is:

```json
{
  "version": 1,
  "kind": "response",
  "request_id": "req_01J...",
  "ok": false,
  "error": {
    "code": "unsupported_capability",
    "message": "This operation requires a capability that is not available.",
    "reason": "capability_unavailable"
  }
}
```

`result` appears only on success. `error.code` is stable enough for a client to branch on; `message` is human-readable and must not contain URLs, page text, credentials, or other captured browser content. Typical codes include `invalid_request`, `unauthorized`, `not_connected`, `not_found`, `not_borrowed`, `timeout`, `cancelled`, `conflict`, `rate_limited`, and `unsupported_capability`. Optional `reason` and `fallback` strings are bounded to 4,096 characters; callers must treat them as hints, not instructions to weaken security.

## Commands and ownership

The required command families are:

- `health` / `status`
- `sessions.start`, `sessions.stop`, `sessions.list`
- `windows.resize`
- `tabs.list`, `tabs.create`, `tabs.select`, `tabs.focus`, `tabs.close`, `tabs.borrow`, `tabs.return`
- `navigate`, `back`, `forward`, `reload` — accept `wait_until`: `load` (default; resolves when the tab reports complete) or `interactive` (resolves at DOM readiness of the post-navigation document; the prior document is marker-stamped before the navigation so a stale page can never satisfy the wait, and stamping failure degrades to `load` semantics)
- `snapshot` / `observe` with stable element references; `observe` can return a bounded per-document delta
- event-driven bounded `wait.for` conditions
- `click`, `hover`, `fill`, `type`, `select`, `press`, `scroll`
- `evaluate` in the session's own Agent Window needs no popup grant; it uses Chrome User Scripts where available and falls back to bounded MAIN-world injection on pages that permit it. Borrowed tabs remain site-scope- and capability-gated.
- visible-tab or element screenshots
- bounded chunked upload of 1–16 files
- opt-in bounded console capture and redacted Resource Timing metadata
- sequential batches of up to 20 explicit actions, or bounded parallel read batches across distinct explicit tab IDs
- visible `takeover` request and `takeover resume`
- `extension.reload` (CLI `extension reload`): the extension rereads its unpacked folder via `chrome.runtime.reload()`; operator-wide, explicit default scope only
- `help` and `cancel`
- `capture.start`, `capture.stop`

Commands operate on the request's session and its selected tab, or a tab ID supplied in `params` and verified against that session. `sessions.start` is idempotent within a key, with up to 32 concurrent session windows. `sessions.list` and health expose all session summaries with `sessionKey`; page data and tab operations remain scoped. Named scopes persist separately across service-worker restarts, with legacy session state retained in the default scope. Missing scopes fail closed. Distinct keys cannot select, close, automate, or borrow each other's tabs; popup borrowing requires an explicit session selection when ambiguous. Automation code is injected only into session-owned or explicitly borrowed tabs whose current HTTP(S) origin has been granted, or while unlimited HTTP(S) access is enabled. Traversal covers the top document, open shadow roots, and visible same-origin nested frames; cross-origin frame DOM remains opaque. There is no passive general-browsing collection.

`sessions.start` accepts `mobile: true` with optional integer `width` and `height` (CSS pixels, defaults 375×812, ranges 200–1000 and 200–3000) to open the Agent Window as an unfocused `popup`-type window, because Chrome keeps normal windows about 500 px wide at minimum. The window is resized until the page's own `window.innerWidth` equals `width`, and the result carries `mobile` (the request) and `viewport` (`width`, `height`, `devicePixelRatio` read from the page). If the viewport stays wider than requested, the call fails with `window_size_clamped`, closes the window and starts no session; a viewport that cannot be read fails with `viewport_unreadable`. A shorter display only reduces the reported viewport height. `width`/`height` without `mobile: true` are `invalid_params`. A mobile session holds one tab (`tabs.create` fails with `mobile_window_single_tab`), repeating the same request is idempotent, and any other window mode conflicts with `session_conflict`. `windows.resize` fails with `window_size_clamped` when the applied width or height differs from the request by more than 2 px, and otherwise returns the window plus a best-effort `viewport` (`null` when the page cannot be measured). Agent Windows never take focus unless a request asks for it (`focus: true` or `tabs.focus`).

`tabs.create` and `navigate` accept `window: "user"` and an optional boolean `focus`. `window: "user"` opens the tab in the operator's own Chrome window; `tabs.create` also takes `window: "agent"`, which a session without an Agent Window refuses, and `navigate` treats `"agent"` like no `window`; `sessions.start` with `user_window: true` makes that the default of the session, which then has no Agent Window. `focus` defaults to `false`: the tab opens inactive, and neither creating it nor navigating it again activates it or raises its window. `focus: true` and `tabs.focus` (optional `tab_id`, session tabs only) do both. Such a tab needs site access (`site_access_required`) and is left open when the session stops.

A session owns a dedicated Agent Window by default. A normal tab is read-only until `tabs.borrow` succeeds. `tabs.return` restores ownership, and stopping a session returns borrowed tabs before releasing session state.

`health.status` reports current-origin access, unlimited access, evaluation enablement, and Chrome User Scripts availability while retaining version-one permission fields for compatibility. Site grants are requested only from an explicit popup action and remain revocable.

## Bounds and concurrency

`wait.for` accepts `tab_id`, `timeout_ms` (default 15,000; bounded 1–45,000), and exactly one condition: `ready`, `url_contains`, text present/absent, selector state (`visible`, `hidden`, or `enabled`), or DOM stability (100–30,000 ms). Conditions resolve at most once and always clean up on timeout or tab closure.

`observe` with `changes: true` returns `{ changes, baseline, added, changed, removed, unchanged, total_nodes }` relative to the same tab and document. Node identity is the stable `osr-*` reference. State is bounded and dropped on navigation, tab removal/return, session stop, and disconnect.

An upload whose chunks carry `via: true` treats `ref` as a trigger: the extension installs a one-shot MAIN-world guard on file-input `click`/`showPicker` and `showOpenFilePicker`, clicks the trigger, and delivers the assembled files to the captured picker; the guard is always removed. Errors: `chooser_not_opened`, `chooser_guard_failed`, `upload_too_large`, `invalid_upload`. Uploads accept 1–16 files, 8 MiB aggregate, and at most 32 chunks of 256 KiB. The extension retains at most eight incomplete transactions and 32 MiB of incomplete bytes, expires abandoned transactions after 60 seconds, and clears retained data on disconnect or for the stopped session's tabs. Upload IDs are namespaced by session; another session cannot overwrite or erase an identically named upload transaction. Local filesystem paths and the token never enter extension payloads.

Batches are sequential unless `stop_on_error: false` and `max_parallel` is between 2 and 8. Parallel mode accepts only read-only actions with distinct explicit tab IDs. The extension validates the complete batch before execution, preserves result order, and rejects mutation or same-tab parallelism.

Across concurrent CLI clients, page mutations are serialized per tab. A queued mutation that outlives its deadline or cancellation never executes. Reads, waits, and mutations on distinct tabs may run concurrently. Request cancellation, session stop, CLI takeover, and cleanup are scoped; stopping one agent does not reset another agent's observe baselines or console capture. An operator-wide popup takeover pauses all agents and cannot be cleared by a scoped CLI resume. Meeting capture controls and `extension.reload` are operator-wide and restricted to the explicit default scope.

Chrome's visible-tab screenshot API has an extension-wide rate limit. Each API attempt, including retries, starts at least 550 ms after the previous call ends, preserves the target window, and rechecks tab selection and request cancellation before capture. Quota errors are retried up to three times with a 1100 ms delay before requeuing; persistent quota errors return `screenshot_rate_limited` unless a prior image readback error takes precedence. Persistent image readback failures return `screenshot_window_occluded`. Other commands do not share this capture queue.

`captureVisibleTab` does not report whether it re-sent stale pixels. Before capture, the extension probes the tab in its isolated world: the document must report `document.visibilityState === "visible"` and deliver two `requestAnimationFrame` callbacks in a probe with a 500 ms in-page timeout. If a visible document misses the first wait, it gets one more such wait. These timeouts apply to the in-page waits, not to script injection, queueing, retries of the capture API, or the overall request. A non-visible document or a visible document that misses both waits is refused before the API is called with `screenshot_tab_not_painting`. A covered or minimized window may trigger this refusal, but the probe measures document visibility and animation callbacks, not window occlusion or compositor output. If the probe cannot run (for example, Chrome disallows script injection into the page) or yields missing or malformed state, the error is `screenshot_probe_failed`.

For a tab in the session's own Agent Window whose document reports `hidden`, the extension first moves that window (`left`/`top` only; no focus, raise or resize) through a short list of positions until the document reports `visible`, captures under the checks above, and restores the original position. A maximized window is shown as a normal window for a full-viewport capture and maximized again afterwards (element captures in it are refused); a minimized or fullscreen window, or one that stays hidden at every position, is refused with `screenshot_tab_not_painting`. Borrowed tabs and operator windows are never moved.

After the API succeeds, the extension samples visibility and top-level `window.scrollX` and `window.scrollY` again without waiting for animation callbacks. A non-visible document fails with `screenshot_tab_not_painting`; different top-level scroll coordinates fail with `screenshot_viewport_changed`. Successful results carry the pre-capture sample as `frame: { visibility, painted, scroll: { x, y }, frame_at_ms }`. This checks only the sampled top-level scroll coordinates; it does not verify nested scroller positions, DOM stability, or pixel freshness.

Multi-session extensions advertise `multi_session` in the native handshake and return `multi_session: true` plus the echoed `session_key` in health status. A new host rejects scoped commands against an older extension. The CLI also verifies capability and scope echo on the same socket before sending scoped actions, preventing an older host from silently dropping the key. A refusal is `extension_upgrade_required` and its `details` name `reason` (`capability_not_advertised`, `session_key_not_echoed`, `probe_error` with `probe_error_code`, or `probe_unusable`), the `observed_extension_version` when the transport supplied one, `required_version`, and `connection_mode` (`operator-relay` or `managed-isolated`). The message explains the next step. On the managed lane, `instance_was_running` records what the CLI found before the command. If the refused command started the browser, the CLI attempts to stop it and sets `instance_stopped` to the cleanup result. A refused stop does not shut down a pre-existing instance. Host-generated timeout/disconnect cancellation retains the originating session key. Request IDs remain globally unique while pending; the CLI generates UUID-based IDs automatically.

## Unsupported capabilities

The following operations require browser-privileged debugger/CDP access and are intentionally unsupported:

- response-body interception or capture;
- print-to-PDF through debugger control;
- device emulation;
- trusted CDP input or equivalent privileged input;
- cross-origin frame DOM access;
- interception of dialogs invoked through page-retained native function references;
- any operation whose only safe implementation requires `chrome.debugger`.

Return `unsupported_capability` with a stable reason. Never request debugger access or silently substitute a less trustworthy action.

## Meeting detection event

The extension may emit this unsolicited Native Messaging frame:

```json
{
  "version": 1,
  "kind": "meeting_detected",
  "payload": {
    "version": 1,
    "detection_id": "det_01J...",
    "provider": "google_meet",
    "meeting_key": "<64-lowercase-hex-sha256>",
    "detected_at_ms": 1770000000000
  }
}
```

`provider` is one of the supported providers, `meeting_key` is exactly 64 lowercase hexadecimal characters and is an opaque salted SHA-256 value, and `detected_at_ms` is an epoch-millisecond timestamp. The event must not include a source URL, raw meeting ID, title, page content, participant, credential, cookie, or recording data. Implementations deduplicate with a bounded TTL and retain undelivered events only for that bounded period.

The native host may forward the minimized event to an optional same-user local adapter as:

```json
{
  "version": 1,
  "requestId": "det_01J...",
  "command": "meeting_detected",
  "detection": {
    "version": 1,
    "detection_id": "det_01J...",
    "provider": "google_meet",
    "meeting_key": "<64-lowercase-hex-sha256>",
    "detected_at_ms": 1770000000000
  }
}
```

The adapter must answer with a bounded response whose `requestId` matches the request:
```json
{
  "version": 1,
  "requestId": "det_01J...",
  "ok": true,
  "state": "prompted"
}
```

After a valid successful response, the host emits this acknowledgement to the extension:

```json
{
  "version": 1,
  "kind": "meeting_ack",
  "detection_id": "det_01J...",
  "delivered": true
}
```

Missing, malformed, mismatched, or unsuccessful adapter responses produce `delivered: false` while the bounded queue entry remains valid. Adapters must preserve the opaque payload, treat detection IDs idempotently, and never start recording without a separate visible user action.

## Update status (0.11.0)

The popup's Updates section asks the host; the extension makes no network request. `action` is one of `status`, `check`, `install`, `skip`, `auto_on`, `auto_off`, `checks_on`, `checks_off`; anything else is a protocol error.

```json
{ "version": 1, "kind": "update_check", "request_id": "update-check-v1", "action": "status" }
```

The host answers from its local state file and starts any network check or install in a detached process, so the reply never waits on the network:

```json
{
  "version": 1,
  "kind": "update_status",
  "request_id": "update-check-v1",
  "result": { "available": true, "current": "0.11.3", "latest": "0.12.0", "notes": "...", "installing": false,
              "installed": false, "auto": false, "checks": true, "error": "", "command": "overseer-browser update" }
}
```

## Versioning

Version `1` is the current public contract. Additive fields require documented compatibility behavior. A breaking change requires a new protocol version and an explicit handshake or migration path. Unknown fields must be ignored when safe; unknown commands must return `invalid_request` rather than being guessed.
## Explicit recording (0.6.0)

Session-scoped `record.start` and `record.restart` accept integer `fps` (1–60),
`seconds` (1–300), and `max_bytes` (1–67108864). They reserve the selected active
owned tab, returning a consent request, not capture authorization. Only the
extension popup recipient may approve; ownership, active tab and selection are
rechecked before and after stream authorization. Consent expires after 60s;
restart always replaces its token. `record.status`, `record.stop`, `record.clear`
and `record.chunk` reject other session keys. Chunk accepts a zero-based integer
`index` after stop and returns matching index and base64 data, at most 196608
raw bytes. The CLI verifies total bytes, exact chunk sizes and bounded encoding.
No bytes are exported from byte-limit or encoder-error captures. Stop is
idempotent; clear discards memory. Native WebM MIME support is checked at actual
capture, not inferred from installed ffmpeg. MP4 is a local conversion, not a
native browser format. No debugger permission is used or implied approved.

Read-only [DOM queries](DOM_QUERIES.md) use fixed native `dom.query` with an explicit
session and owned tab; no User Scripts permission or evaluate fallback. Requires
the 0.6.0 or later extension and operator-approved reload.
