# Technical Documentation

This document describes the current implementation, runtime contracts, persistence model, and operational limitations. It is intended for maintainers, reviewers, and operators debugging a running installation.

## System Summary

FFmpeg Encode Web App is a single-process Node.js service with a framework-free browser client. It manages one global encode batch at a time, persists configuration and queue plans in SQLite, launches `ffprobe` and `ffmpeg` child processes, and sends live state snapshots to authenticated browsers with Server-Sent Events (SSE).

| Component | Responsibility |
| --- | --- |
| `server.js` | Application composition root: global run state, queue orchestration, FFmpeg execution, progress, file promotion, SSE, and route-handler wiring |
| `server/app-config.js` | Deployment identity/access, encoding defaults, limits, media policy, and operational timings |
| `server/db.js` | SQLite schema, migrations, users, sessions, settings, queue plans, run snapshots, metadata, and lifetime aggregates |
| `server/http-router.js` | Declarative HTTP route table, admin static-file gate, and static/API dispatch |
| `server/queue-model.js` | Configuration normalization, audio-language resolution, queue-item construction, persisted-plan serialization, and saved-order merge |
| `server/media-probe.js` | Supported-file traversal, file sizing, FFprobe JSON parsing, and bounded-concurrency audio probing |
| `server/encoding-math.js` | Target-size rounding and video-bitrate calculation |
| `server/progress-eta.js` | Live overall-progress rate sampling and completed-file ETA blending |
| `server/queue-append.js` | Active-run path containment, recursive supported-file discovery, and duplicate filtering |
| `server/queue-inspections.js` | Short-lived, user-scoped, single-use storage for probed append candidates |
| `server/active-queue-order.js` | Validates and applies active pending-prefix reorder operations without moving the current encode |
| `server/app-version.js` | Reads the release version and atomically mirrors manually saved app versions to `VERSION` |
| `server/static.js` | Traversal-safe static files, MIME types, no-cache revalidation, and content ETags |
| `public/js/app.js` | Browser composition root: application state, SSE lifecycle, API actions, queue interactions, and feature wiring |
| `public/js/app-config.js` | Browser paging, interaction timing, storage key, and presentation constants |
| `public/js/active-queue-add.js` | Active-run queue append form, request state, and user feedback |
| `public/js/queue-units.js` | Shared root-file/directory grouping and mixed-value summaries for both queue editors |
| `public/js/path-autocomplete.js` | Reusable asynchronous path suggestions and keyboard navigation |
| `public/js/formatters.js` | Shared display formatting and HTML escaping |
| `public/js/current-file-view.js` | Current-file card and metrics rendering |
| `public/js/activity-view.js` | Latest-completed, run-log, and lifetime-card rendering |
| `public/js/admin.js` | Local admin dashboard, one-second resource refresh, user management, and version editing |
| `public/index.html` | Main application markup |
| `public/admin.html` | Local admin markup |
| `public/css/style.css` | Shared responsive presentation |

There is no application framework, build step, worker queue, or external API service.

## Application Configuration

`server/app-config.js` is the single place to change server-side identity, the authorized username, encoding defaults, queue/probe limits, media behavior, session lifetime, and timing thresholds. `PORT`, `CLK_TCK`, and `FFMPEG_WEBAPP_USERNAME` are optional environment overrides for deployment-specific values.

`public/js/app-config.js` is a small bootstrap script that holds browser-only interaction values such as paging, drag scrolling, autocomplete delays, admin polling, the session-storage key, and footer year. It loads before the main client so the pre-render session check and the application share the same storage key. It intentionally remains separate because the browser has no build step and should not receive server-only policy values.

## Module Boundaries

The application uses explicit composition roots instead of cross-module globals. `server.js` constructs the queue model, media probe, encoding math, static file server, router, and the live runtime. Browser `app.js` owns client state and connects API/SSE events to focused view and input modules.

Modules accept their dependencies at construction time where they need environment-specific behavior. For example, the queue model receives filesystem, path, home-expansion, and deletion-policy dependencies; browser path completion receives the authenticated API function and escaping function. This keeps core behavior directly testable and prevents feature modules from importing the entire application controller.

## Runtime Dependencies

- Linux or another Unix-like system with process-group signals
- Node.js 18 or newer
- `ffmpeg` with `libx264`, `libx265`, and AAC support
- `ffprobe`
- `better-sqlite3`

The service reads `PORT`; the default is `3017`. SQLite is fixed to `database.sqlite` in the repository root. `ffmpeg` and `ffprobe` are resolved from `PATH`.

## Process And Concurrency Model

The Node process owns one module-level `state` object and one possible `runnerPromise`. This is a single-run architecture, not a per-user job system.

- `state.active` indicates whether a batch is active.
- `runnerPromise` blocks conflicting operations during run startup and teardown races.
- `activeUserId` identifies the user whose SSE clients receive active-run publications.
- `currentChild` points to the active FFmpeg child.
- `activeRunId` points to the `job_runs` row being updated.
- `stopRequested`, `stopAfterCurrentRequested`, and `pauseRequested` are process-local controls.
- `lastBatchSummary` retains final batch UI data until another run begins.

Only one batch can run across the whole server. Media probing during an editable scan uses up to four asynchronous workers. File encoding is sequential, with one FFmpeg process intentionally active at a time.

## Configuration Model

`normalizeConfig()` merges submitted values with these defaults:

| Field | Default | Meaning |
| --- | ---: | --- |
| `sourceRoot` | `.` | Folder recursively scanned for source videos |
| `outRoot` | `~/Videos` | Staging tree used before final promotion |
| `encoder` | `x265` | Video encoder: `x264` or `x265` |
| `preset` | `slow` | Preset shared by both video encoders |
| `mbPerMin` | `10` | Raw target megabytes per video minute |
| `mbStep` | `50` | Target-size rounding step in decimal MB |
| `audioKbit` | `192` | AAC audio bitrate in kbit/s |
| `minVideoKbit` | `300` | Minimum calculated video bitrate |
| `overheadPct` | `1` | Fixed internal safety deduction from calculated video bitrate; submitted overrides are ignored |
| `nice` | `15` | Encoder process niceness, clamped to integers from 0 to 19 |
| `ffmpegLoglevel` | `error` | FFmpeg log level |
| `encThreads` | `0` | Explicit FFmpeg threads; zero leaves it unset |
| `deleteSource` | `false` | Global source-deletion selection and default for newly discovered files |

`sourceRoot`, `outRoot`, and per-item `saveTo` expand a leading `~` against the server process home. These are server filesystem paths even when the browser is remote.

Settings are keyed by `(user_id, machine_name)`, where `machine_name` is `os.hostname()`. One database can therefore retain different setup values for different hosts.

The browser serializes source-deletion mutations and waits for the mutation queue before sending `POST /api/start`. This prevents a rapid checkbox-change/start sequence from racing the active-run lock.

## Public State Contract

`createState()` defines canonical in-memory state. `clonePublicState()` derives JSON returned by state, queue, and control endpoints and sent over SSE.

| Field | Purpose |
| --- | --- |
| `app` | Name, persisted display version, protected username, hostname, CPU count, memory, and CPU usage |
| `status` | `idle`, `scanning`, `running`, `paused`, `done`, `stopped`, or `error` |
| `message` | Latest user-facing state message |
| `config` | Effective normalized configuration |
| `startedAt`, `finishedAt` | ISO run timestamps |
| `active` | Whether a run owns the encoder |
| `stopRequested`, `stopAfterCurrent`, `paused` | Control flags |
| `scan` | Source path, staging path, and discovered count |
| `currentFile` | File, pass, phase, progress, speed, ETA, sizes, encoder, destination, and audio choice |
| `queue` | Public queue preview, not always the complete internal queue |
| `queueInfo` | Public total, visible, and hidden counts |
| `recentCompleted` | Successful filenames for the run |
| `recentEvents` | Timestamped `info`, `warn`, `error`, and `success` events |
| `counts` | Total, encoded, skipped, failed, and completed counts |
| `totals` | Bytes, savings, timing, speed, and bitrate |
| `progress` | Overall percentage, remaining seconds, and ETA timestamp |
| `lifetime` | Fresh aggregate from all `job_runs` rows |
| `viewer` | Added by authenticated state/event handlers |

Every public clone refreshes resource statistics and lifetime aggregates. Event messages are collapsed to one line and truncated to 420 characters.

### Last-run overlay

When a run reaches `done`, `stopped`, or `error` after processing at least one file, `captureLastBatchSummary()` copies its counts, totals, progress, completed filenames, and events. While idle, `clonePublicState()` overlays those values onto hydrated idle state. This lets an editable queue coexist with the previous batch report.

The overlay is process memory only and does not survive restart. Lifetime aggregates survive in SQLite.

## Queue Data Model

An internal queue item resembles:

```json
{
  "index": 1,
  "name": "episode.mkv",
  "path": "/media/show",
  "fullPath": "/media/show/episode.mkv",
  "status": "pending",
  "encoder": "x264",
  "saveTo": "/media/encoded/show",
  "audioTrack": 1,
  "deleteSource": false,
  "audioTracks": [
    {
      "index": 0,
      "streamIndex": 1,
      "language": "eng",
      "codec": "aac",
      "channels": 2,
      "title": ""
    }
  ]
}
```

`audioTrack` is an index within audio streams, not an absolute FFmpeg stream index. Pass 2 maps it as `0:a:N?`; the optional marker makes missing audio non-fatal. Queue statuses are `pending`, `running`, `encoded`, `skipped`, `failed`, and `stopped`.

### Discovery and merge

`walkFiles()` recursively includes `.mp4`, `.mkv`, `.avi`, `.mov`, `.wmv`, `.flv`, `.mpeg`, `.mpg`, and `.m4v`, case-insensitively.

A manual scan:

1. Discovers and lexically sorts paths.
2. Loads the persisted plan for the user and hostname.
3. Keeps persisted items still present below the selected source root.
4. Preserves their order and overrides.
5. Appends newly discovered paths.
6. Probes audio metadata with four workers.
7. Replaces idle state and persists the merged queue.

Persisted entries whose files no longer exist are cleaned when the plan is loaded.

### Browser grouping

Folder grouping is frontend presentation only. Root-level files are individual selection units. Deeper files are grouped by relative directory. The normal queue and active-run inspection dialog share `public/js/queue-units.js`, so grouping, mixed values, audio-layout summaries, and per-file deletion membership stay consistent. Bulk operations send every underlying file path; the server stores individual queue items.

### Active-run append

`POST /api/queue/inspect` accepts a file or directory path, requires the authenticated user to own the active run, and delegates filesystem policy to `server/queue-append.js`. It probes candidate audio metadata and stores the result in `server/queue-inspections.js` under a random, user- and run-scoped token with a ten-minute lifetime. The token is consumed only after append validation succeeds.

Discovery is restricted to the active source root using both lexical and real-path containment, excludes the staging root, recursively includes the standard video extensions, resolves duplicate paths, and removes paths already present in the internal queue.

The browser shows an indeterminate progress bar while the combined active-run discovery/probe request is pending, then presents inspected files in a modal that reuses the Queue panel's directory grouping, selection, bulk-apply, remove, and drag-order interaction model. Reordering a directory moves all underlying files while preserving their internal order. Both queue editors populate their audio selectors with numeric tracks and languages derived from FFprobe metadata. All inspected rows start selected; those checkboxes define both the bulk-action targets and the subset submitted for append. Each row exposes the full FFprobe audio-stream metadata so channel count is not mistaken for the number of selectable streams. `POST /api/queue/append` consumes the inspection token plus the resulting ordered subset and each row's stored settings, including `deleteSource`. It rechecks active-run ownership, inspection membership, current queue duplicates, and file existence at the synchronous mutation boundary. Audio languages are resolved independently per file, handling inconsistent language indexes; a missing language or numeric track falls back to track `0`. Blank encoder and destination values fall back to the active encoder and that file's source directory.

The append coordinator immediately updates `counts.total`, scan and queue totals, the current-file denominator, derived progress, the persisted queue plan, and the active run snapshot. The runner loop reads `state.queue.length` on every iteration rather than retaining the original scan length, so appended entries are processed in the same run.

Before each `encodeFile()` call, the runner records `activeQueuePath`. `POST /api/queue/reorder-active` requires that path to remain first in the submitted public-queue prefix and only reorders the pending suffix represented by the browser's currently loaded pages. Completed internal entries and the selected encode remain fixed. The endpoint performs validation and mutation synchronously, then persists and publishes the new order.

### Queue persistence

Serialized plans store only existing paths and exclude `encoded` and `skipped`. Failed items remain marked `failed` while idle so their outcome is visible; all retryable items normalize to `pending` when a new run starts. Full path, encoder, destination, audio index, audio metadata, and `deleteSource` are retained. The global deletion setting is stored in per-machine user settings; the per-file values are stored in the queue-plan JSON.

The runner saves the plan after skips, failures, successful encodes, edits, and run termination. It preserves remaining work, not pass-level execution state.

### Public queue and paging

During a run, terminal items are removed from the public queue. `clonePublicState()` includes at most 50 preview entries, prioritizing running and remaining files.

`GET /api/queue?offset=N&limit=M` returns a page. Offset is at least zero; limit is clamped to `1..200`. Omitting `limit` returns the complete public queue, which the editable client needs for grouping and exact reorder validation.

The browser initially creates 50 DOM rows for Queue, Latest Completed, and Run Log. One distinct bottom-scroll gesture appends 50 more. That DOM limit is separate from arrays retained by the server and, for editable queues, by the browser.

## Authentication And Authorization

Passwords use asynchronous `crypto.scrypt`, a random 16-byte salt, and a 64-byte derived hash. Session tokens are random 32-byte values represented as hex.

Sessions expire after seven days of inactivity. Authenticated requests refresh `last_seen_at`; expired sessions are purged during lookup, user listing, and startup.

Normal API requests use:

```http
Authorization: Bearer <token>
```

SSE uses `?token=<token>` because browser `EventSource` cannot set that header. Tokens can therefore appear in proxy access logs.

`authorizeApp()` permits only the exact configured authorized username. `FFMPEG_WEBAPP_USERNAME` overrides `access.authorizedUsername` from `server/app-config.js` at startup. Other accounts may authenticate but receive `403` from app routes.

### Local admin boundary

Admin routes do not use sessions. They accept only socket addresses `127.0.0.1`, `::1`, and `::ffff:127.0.0.1`. This is a network-origin check, not admin authentication.

A reverse proxy connecting from localhost can unintentionally make remote requests appear local. Do not proxy `/admin`, `/admin.html`, or `/api/admin/*` without a stronger auth boundary.

## Run Lifecycle

### Starting

`POST /api/start` validates source access, saves settings, and chooses work in this order:

1. A non-empty persisted queue plan whose source root exactly matches the submitted source root.
2. A non-empty current idle queue whose source root exactly matches.

If neither queue is available, the endpoint returns `400` and does not scan the source directory or create a run. `runJob()` never discovers initial work itself.

`runJob()` clears the last-summary overlay, resets runtime state, creates a `job_runs` row, marks the run `scanning`, and publishes. It loads and saves the supplied queue, changes to `running`, and processes files sequentially. Its loop uses the current queue length so append requests accepted before the loop drains become part of the active run.

### Per-file encoding

`encodeFile()`:

1. Resolves encoder, destination, and numeric audio index.
2. Builds a unique hidden `.ffmpeg-stage-<uuid>.mp4` path in the source-relative directory under `outRoot`.
3. Builds the final `.mp4` under the item's `saveTo`.
4. Skips a final file newer than the source.
5. Probes duration, frames, and audio streams.
6. Fails on probe errors; skips unusable duration.
7. Calculates target size and bitrate.
8. Creates a unique pass-log name under `os.tmpdir()`.
9. Runs pass 1 and pass 2.
10. Requires a non-empty staged output.
11. Promotes output to final path.
12. Deletes the source when final and source differ.
13. Prunes empty source directories up to the root boundary.
14. Updates totals, plan, run snapshot, completed list, and log.
15. Removes pass logs in `finally`.

Per-file failures are recorded and processing continues. Immediate stop exits the file and whole run.

### FFmpeg behavior

Both passes overwrite output, map only the first video stream, remove metadata and chapters, discard subtitles, encode using the selected `libx264` or `libx265` path, and report progress through `pipe:1`.

Pass 1 has no audio and writes MP4 output to `/dev/null`. Pass 2 optionally maps one audio stream, encodes AAC at the configured bitrate, forces two channels with `-ac 2`, and uses `+faststart`.

The app does not preserve subtitles, chapters, attachments, source metadata, additional video streams, or multiple audio streams. Multichannel audio is downmixed to stereo.

FFmpeg is detached for process-group signaling. Stderr retains only the final 12,000 characters. Recognized malformed-H.264 errors are summarized as input corruption; other failures use the last useful stderr line.

### Video encoder selection

The `encoder` setting accepts `x264` or `x265` globally and per queue item. Missing or invalid values normalize to `x264`. The `tune` setting defaults to `film` (Movie) and is saved with each file. Queue editors, persisted plans, active-run additions, and current-file state carry the same setting. Each file captures its encoder before either pass begins.

x264 uses H.264 High profile, 8-bit `yuv420p`, the `avc1` MP4 tag, and FFmpeg `-pass` / `-passlogfile`. x265 retains HEVC Main10, `yuv420p10le`, `hvc1`, dark-scene AQ mode 3, and native x265 pass statistics. Both passes use the same encoder and private pass-log path. Both x264 passes use the selected tune unless it is None; x265 ignores tuning selections.

## Size And Bitrate Calculations

Target size uses decimal megabytes:

```text
rawTargetMb = max(durationSeconds, 0) / 60 * mbPerMin
targetSizeMb = max(1 step, ceil(rawTargetMb / mbStep)) * mbStep
```

The implementation keeps three decimal places during step rounding to reduce floating-point boundary errors.

Each FFmpeg pass starts through `server/encoder-process.js`, which sets its absolute OS process niceness to `nice` after spawning. The FFmpeg PID and detached process group remain the ones used for pause, cancellation, and CPU sampling. Priority failures stop that encoder and surface an error. Existing saved configurations without `nice` use `15`.

Video bitrate is:

```text
totalBits = targetSizeMb * 1,000,000 * 8
averageTotalBps = floor(totalBits / durationSeconds)
videoBpsBeforeOverhead = averageTotalBps - audioKbit * 1,000
videoBps = floor(videoBpsBeforeOverhead * (100 - overheadPct) / 100)
videoKbps = max(floor(videoBps / 1,000), minVideoKbit)
```

The minimum floor can make output exceed the target for short files or aggressive settings.

## Progress, Speed, And ETA

FFmpeg progress provides `out_time_ms`, `speed`, `fps`, and `frame`. Current-pass percentage is output time divided by duration. Speed is exponentially smoothed with 82% prior value and 18% new sample.

Two passes contribute equal halves:

```text
effectiveCompleted = completedFiles + currentFilePassFraction
overallPct = effectiveCompleted / totalFiles * 100
```

The move phase adds no overall fraction, preventing copy progress from inflating batch completion.

ETA rules:

- During encoding, the server samples overall-percent gain over active FFmpeg wall time. Once it has at least 20 seconds and 0.002 percentage points of forward progress, it produces a provisional live ETA, including before the first file completes. A falling percentage caused by appending work resets that sample.
- Non-final ETA blends the live-progress estimate with average encode seconds per successful file times remaining effective files. Completed-file timing gains weight as more files finish, but live progress remains part of the estimate.
- Final-file ETA uses live current-pass remaining time plus estimated remaining passes.
- A one-file batch intentionally remains `N/A` during pass 1, because no completed-pass timing exists yet; pass 2 uses its live file ETA.
- Idle raw state uses zero remaining time; retained summary data may overlay it.

Speed is media duration divided by encode wall time. Average bitrate is output bits divided by encoded media duration.

## Promotion And Destructive Behavior

`promoteStageFile()` first tries `rename()`. On `EXDEV`, it copies to `<final>.part-<pid>-<timestamp>`, reports bytes roughly every 100 ms, renames the complete temporary file, deletes the staged source, and cleans the temporary file after failure.

After successful promotion, the original is deleted only when that queue item's persisted `deleteSource` value is true. Empty source directories are removed only while descendants of `sourceRoot`; the source root is never removed.

An MP4 whose final path exactly equals its source is replaced through staging only when deletion is selected. Otherwise `finalOutputPath()` chooses `<basename>.encoded.mp4` so promotion cannot overwrite the original. It uses the same fallback whenever the requested final path matches a different queued source, regardless of deletion selection, and increments to `.encoded-2.mp4` when needed to avoid another queued source. Recursive scans and active-run inspection exclude these case-insensitive generated suffixes and private staging filenames to prevent repeat-processing loops.

## Pause, Stop, Shutdown, And Restart

- Pause sends `SIGSTOP` to the FFmpeg process group.
- Resume sends `SIGCONT`.
- Immediate stop resumes first, sends `SIGINT`, then `SIGKILL` after 1.5 seconds if needed.
- Stop-after-current is checked before and after each file; the current passes and promotion finish first.
- Node `SIGINT`/`SIGTERM` stops the child group, closes HTTP, and forces exit after 2.5 seconds.

Pause and active pass state are memory-only. Restart does not resume a paused process or partial pass. Shutdown attempts to kill FFmpeg, while the persisted plan keeps unfinished files for a later new run.

There is no startup reconciliation for a `job_runs` row left `running` after a crash or forced kill. Such rows can affect lifetime run counts and last activity until manually corrected.

## SSE And Browser Synchronization

`GET /api/events` authenticates the query token, immediately sends one full state event, registers the response, and removes it on close.

`publish()` sends complete snapshots, not patches. During a run, publications are restricted to clients belonging to `activeUserId`. While idle, authorized clients receive publications without that filter.

The client renders state returned directly by command endpoints as well as SSE, avoiding delayed UI changes after start, stop, pause, and graceful-stop commands.

The browser title displays overall percentage during a run. Temporary disconnections are reported while the existing EventSource reconnects automatically; logout explicitly closes the stream.

## Frontend State And Rendering

The main client keeps its bearer token in `localStorage` as `ffmpeg_webapp_token`, public state in `lastState`, full editable queue in `fullQueue`, paged active queue in `activeQueue`, selection keys, and independent visible counts for the three long lists. A tiny inline pre-render check detects an existing token before the body paints and shows a neutral session-restoration screen instead of flashing the login form. After `/api/me` validates the token, the dashboard shell appears immediately; the heavier `/api/state` hydration continues afterward. Invalid or expired tokens reveal the login form.

Maintained static assets use clean URLs with no manual `?v=N` values. The server sends `Cache-Control: no-cache` and a content ETag, so browsers revalidate on each load, use `304 Not Modified` for unchanged files, and pick up deployments without a version-bump cascade.

Path autocomplete queries after 150 ms and supports mouse and keyboard selection. Audio suggestions come from probed metadata. Applying a language sends that language string; the server resolves each file independently and falls back to index `0` if absent.

The admin client polls every second. It preserves a focused password field and does not overwrite a dirty version input.

## HTTP API

Failures return `{ "error": "..." }`. Empty or invalid JSON is treated as `{}`. There is no body-size limit.

### Authentication

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /api/register` | `{ username, password }` | Creates user/session; returns token and authorization flags |
| `POST /api/login` | `{ username, password }` | Returns token and authorization flags |
| `POST /api/logout` | none | Deletes supplied session |
| `GET /api/me` | bearer token | Viewer, persisted config, and queue count |

### Main application

All require authentication and the protected username.

| Method and path | Input | Behavior |
| --- | --- | --- |
| `GET /api/state` | none | Hydrates idle state and returns public snapshot |
| `GET /api/events?token=...` | query token | Opens SSE with immediate snapshot |
| `POST /api/scan` | config object | Discovers, merges, probes, persists, and returns queue/state; progress is published through SSE |
| `GET /api/queue` | optional `offset`, `limit` | Returns full or paged public queue and state |
| `POST /api/queue` | `{ order: [fullPath...] }` | Reorders after exact membership validation |
| `POST /api/queue` | `{ filePaths, remove: true }` | Removes queue entries, not disk files |
| `POST /api/queue` | `{ filePaths, encoder }` | Applies encoder |
| `POST /api/queue` | `{ filePaths, saveTo }` | Applies expanded destination |
| `POST /api/queue` | `{ filePaths, audioTrack }` | Applies a numeric index or resolves language per file; unavailable choices fall back to track `0` |
| `POST /api/queue/inspect` | `{ path }` | Discovers and probes append candidates; returns files, derived audio metadata, and a short-lived inspection token |
| `POST /api/queue/append` | `{ inspectionId, items: [{ fullPath, encoder, audioTrack, saveTo, deleteSource }] }` | Consumes an inspection and appends the ordered, individually configured subset |
| `POST /api/queue/delete-source` | `{ filePaths, deleteSource, all }` | Persists global or per-file source deletion; the active file is immutable |
| `POST /api/queue/reorder-active` | `{ order: [visibleFullPath...] }` | Reorders the loaded pending prefix while requiring the current encode to remain first |
| `POST /api/start` | config object | Starts only an exact-root loaded/persisted non-empty queue; otherwise returns `400` |
| `POST /api/pause-toggle` | optional `{ enabled }` | Pauses or resumes active FFmpeg |
| `POST /api/stop-after-current` | optional `{ enabled }` | Toggles graceful stop |
| `POST /api/stop` | none | Requests immediate stop |
| `GET /api/path-suggest?q=...` | query | Returns matching child directories |
| `POST /api/vacuum` | none | Runs `VACUUM`; rejected during run |

### Local admin

| Method and path | Body | Behavior |
| --- | --- | --- |
| `GET /admin` | none | Serves localhost-only admin UI |
| `GET /api/admin/state` | none | Resources and users/session counts |
| `POST /api/admin/users` | `{ username, password }` | Creates user |
| `POST /api/admin/users/password` | `{ username, password }` | Resets unprotected user password |
| `POST /api/admin/users/delete` | `{ username }` | Deletes unprotected user and cascaded rows |
| `POST /api/admin/settings` | `{ key: "app_version", value }` | Manually persists, mirrors to `VERSION`, and publishes the display version |
| `POST /api/admin/version` | `{ version }` | Backward-compatible version save using the same SQLite and `VERSION` dual-write path |

Versions are trimmed, limited to 40 characters, allow Unicode such as `0.2.6.2 α`, and reject control characters and newlines.

## SQLite Persistence

`better-sqlite3` opens `database.sqlite`, enables WAL and foreign keys, and runs schema creation/migrations during module load.

| Table | Key | Contents |
| --- | --- | --- |
| `users` | `id`; unique username | Username, password hash, salt, creation time |
| `sessions` | token | User, creation, last activity |
| `user_settings` | `(user_id, machine_name)` | Config JSON and update time |
| `user_queue_plans` | `(user_id, machine_name)` | Source root, remaining queue JSON, update time |
| `job_runs` | `id` | Status, paths, counts, byte/timing totals, timestamps |
| `app_meta` | key | Global values such as `app_version`; the stored display version is synchronized from a nonempty `VERSION` file at startup |

User foreign keys cascade deletes to sessions, settings, plans, and runs.

### Migrations

Startup currently adds/backfills `job_runs.updated_at`, adds/backfills `sessions.last_seen_at`, and rebuilds legacy settings/plan tables without `machine_name`. There is no migration version table. Back up SQLite before schema changes.

### Run snapshots and lifetime statistics

A run row is inserted before discovery and updated throughout execution. It is a mutable snapshot, not an event ledger. Lifetime aggregates include run status counts, processed files, bytes, savings, media duration, wall time, files per run, bitrate, first run, and last activity. Average files/run excludes zero-processed rows.

Database size is `PRAGMA page_count * page_size`, including allocated free pages until vacuumed.

## Resource Statistics

Memory uses `process.memoryUsage()`: heap used, heap total, and RSS.

CPU combines cumulative Node CPU with `/proc/<pid>/stat` ticks for processes in the FFmpeg process group. Samples use monotonic elapsed time, divide by logical CPU count, and clamp to `0..100%`, representing total machine capacity rather than 100% per core.

This is Linux-specific. `PROC_CLK_TCK` defaults to `100`; set `CLK_TCK` if the host differs.

## Failure Semantics

| Condition | Result |
| --- | --- |
| Newer destination | `skipped` |
| Probe throws | `failed` |
| Unusable duration | `skipped` |
| FFmpeg non-zero | `failed`, except immediate stop |
| Missing/empty staged file | `failed` |
| Promotion, copy, or source deletion failure | `failed` |
| Immediate stop | Current item and run `stopped` |
| Stop-after-current | Current item completes; run `stopped` before next |
| Unexpected runner exception | Run `error` |

Failed files remain in the plan; encoded and skipped files are removed. A run can be `done` with failed files because per-file failures are handled and the loop continues.

## Operations

### Backups

Back up `database.sqlite` with its WAL/SHM files while running, or stop the server before copying the main database. Copying only the main file during WAL writes can be incomplete.

### Reverse proxy requirements

- Preserve long-lived SSE responses and query strings.
- Disable buffering for `text/event-stream`.
- Provide TLS and external access controls.
- Block remote access to all admin paths.

### Troubleshooting

| Symptom | Check |
| --- | --- |
| No files | Path is server-local, readable, and extension is supported |
| Missing language | Stream lacks language tag; use numeric audio index |
| Language chooses track 0 | Language absent for that file; fallback is intentional |
| ETA unavailable | No successful timing yet and no usable live speed |
| CPU unavailable | Linux `/proc` missing or first sample not elapsed |
| Admin `404` | Admin requires a direct loopback connection with a loopback host and no proxy forwarding headers |
| Browser stops updating | SSE disconnected; refresh reconnects |
| Queue returns after restart | Remaining plan is intentionally persistent |
| Old run stays `running` | Startup reconciliation is not implemented |
| Database stays large | Vacuum while no run is active |

## Known Limitations

- One global batch; no concurrent jobs or per-user runtime isolation
- Protected username is a source constant
- Admin trust is localhost address only
- No TLS, CSRF protection, rate limiting, account lockout, or password policy
- No request-body size limit
- No automatic SSE reconnect after the custom error handler closes it
- No pass resume or interrupted-run reconciliation
- No subtitles, chapters, attachments, metadata, extra video, or multi-audio preservation
- Audio output is always AAC stereo
- Source traversal ignores symbolic-link entries because discovery accepts only direct `Dirent.isDirectory()` and `Dirent.isFile()` results
- Editable queue paging limits DOM rows, but the browser fetches the full queue for grouping and reorder

## Change Checklist

When behavior changes, review queue fields/statuses/paging, defaults and formulas, FFmpeg mapping, destructive promotion, state and ETA, API contracts, schema/migrations, restart controls, security assumptions, `docs/USER-GUIDE.md`, and `README.md`.

## Queue and lifecycle fixes in v. 0.3.2.0 α

The shared listbox is mounted inside its owning modal dialog before entering the popover top layer. This preserves hit testing under modal inertness. A shared tooltip module handles dynamic hints, keyboard descriptions, viewport positioning and dialog ownership. Native title attributes are not used for hints.

The active queue editor scopes requests to the batch start timestamp and source root. It ignores stale responses, preserves drafts across progress updates and locks conflicting edits during append requests. Path autocomplete invalidates requests immediately when the query changes, loses focus or is dismissed. Queue pagination ignores stale responses, and SSE reconciles changes to queue order without disabling automatic reconnect.

Inspection tokens are scoped to user and run ID. Capacity eviction happens only when creating an inspection; request validation does not consume a token. Start and queue mutations recheck state after asynchronous boundaries. Pause actions retain the requested encoder identity, and delayed force-stop timers cannot signal a replacement child.

Each encode uses a unique hidden MP4 staging name under its staging directory. Generated staging files are excluded from discovery, and temporary staging output is cleaned after failure or completion. This avoids overwriting a source MP4 or another queued source when source and staging paths overlap. Final output naming and explicit source-deletion rules still apply. Account deletion removes dependent sessions and settings transactionally and rejects deletion of accounts with encoding history.

Run the normal Node test suite with `npm test`. Optional pointer-interaction regressions require Node 22 or newer and a local Chromium executable: `CHROMIUM=/path/to/chromium node test/dashboard-browser.cjs`. Browser tests use isolated API fixtures and disposable browser profiles; they do not open the live database or control real encoders. Pull the committed changes on the remote machine and restart its service after the current batch has finished. Startup synchronizes the stored app version from the checked-out VERSION file; admin version edits continue to write both values.
