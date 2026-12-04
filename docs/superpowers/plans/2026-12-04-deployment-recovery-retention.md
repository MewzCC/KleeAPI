# Windows/Linux deployment recovery and image retention

**Goal:** Fix the deployment audit findings, preserve Windows support, and automatically expire generated images after 14 days.

**Spec:** User request in this chat: fix the reported issues, clean generated images every two weeks, complete Windows/Linux compatibility.

**Architecture:** Use an OS-owned installation lock (Windows named pipe / Linux abstract Unix socket) independently of the disposable manager JSON file. Keep authenticated loopback shutdown and atomic state writes. Discover Trae profiles by platform. Sweep only generated image directories at startup and daily; retain images for 14 days.

**Constraints:** Node >=22.12; no new runtime dependencies; no upload, migration, or deletion of pet data; no real account login or paid model requests. Preserve existing local services and credentials. Work on `zcc/deployment-recovery-retention`, leave changes reviewable without committing or publishing.

## Tasks

- [x] Manager recovery: add isolated subprocess tests for stale live PID, corrupt state, concurrent starts, damaged state while active, and lock release after a crash. Implement the OS lock before startup and atomic state replacement; never kill a process based on the saved PID.
- [x] Trae discovery: test Windows APPDATA, Linux XDG_CONFIG_HOME/default .config, macOS Application Support, explicit directory overrides, and same-account/source checks. Use platform directories and give a clear headless limitation when no official desktop identity exists.
- [x] Image retention: test the 14-day boundary, fresh images, failed tasks, legacy and per-account CLI images, and symlink/outside-directory protection. Add startup/daily cleanup owned by the Codex pool lifecycle and update UI/docs.
- [x] Deployment checks implemented: configure native x64 and arm64 Linux CI builds and lifecycle checks; add actual systemd and Nginx verification using a temporary installation. Exercise recovery in both Windows and Linux package checks. Keep optional authenticated upstream tests separate. CI execution is pending; see verification boundary below.
- [x] Local verification: run focused regressions, full Node suite, frontend typecheck/build, packaging integrity checks and an isolated Windows lifecycle run. Record the unavailable local Linux kernel and the exact pending checks.

## Review focus

- Corrupt state while a manager is still active must never allow a second manager.
- Lock ownership must survive concurrent starts and be released by the OS after forced termination.
- Cleanup must not follow symlinks or delete fresh files, auth data, unknown files, or pet data.
- Linux profiles must never fall back to another account's device identity.
- CI must run each archive on the matching architecture and clean up all test services.

## Execution record

- Ruling: implement directly in the existing checkout on a new branch; the user has authorized the fixes and no publication is needed.
- Ruling: interpret two-week cleanup as 14-day retention, checked at startup and daily, so short-lived installations also clean old images.
- Local environment: Windows Node 24.15; Docker Linux daemon unavailable and WSL has no usable distribution at task start.
- RED/GREEN: stale PID and truncated state reproduced; Windows sharing-denied atomic replacement reproduced and fixed with bounded retries; simultaneous background launches reproduced three preparations and now perform only one under ownership.
- RED/GREEN: 14-day cleanup, daily scheduling and pool shutdown, active/fresh files, failed tasks, legacy/account attachments, directory link replacement during a sweep, and a blocked first deletion all covered. All focused regressions passed.
- Independent read-only review caught quoted WorkingDirectory in the temporary systemd unit, parent preparation outside ownership, a lock probe that could block real startup, asynchronous deletion races and whole-sweep error handling. Fixed these; the temporary unit now runs systemd-analyze verify before installation.
- Cleanup boundary: async traversal with synchronous ancestor/type/dev/ino/mtime rechecks before mutation, no recursive deletion, per-entry failure isolation. Service-owned private directories are required; Node core cannot provide a uniform Windows/Linux handle-relative delete guarantee against a malicious same-user filesystem writer.
- First full parallel test run: manager rename-sharing failures (fixed) and a codex-accounts.test.mjs worker exit without a JS diagnostic. That file passed independently and subsequent complete suites passed; no unsupported claim that the worker exit was repaired.
- Final full Node suite: 255 passed, 4 skipped, 0 failed (259 total). Typecheck and frontend production build passed; Vite retains its existing large-chunk warning.
- Latest clean Windows ZIP: verified .cmd startup without system Node/npm, occupied-port rejection, repeated start, four authenticated empty stores, 12 static assets, shutdown, reused PID recovery and damaged-state recovery.
- Linux x64 and arm64 archives: SHA-256, full manifest hashes, correct target metadata, shell LF endings and private-file exclusions verified locally (119 manifest files per archive).
- Workflow YAML parsing, Node verifier syntax and git diff --check passed.
- Verification boundary: no usable local Linux kernel; Docker Desktop was launched but its Linux daemon remained unavailable. Native Node 22/24 Linux x64/arm64, systemd/Nginx, and optional real upstream accounts have not been executed here. No remote push, CI trigger, or publication was performed.
- Changes remain uncommitted on zcc/deployment-recovery-retention. Existing user services, account stores and pet files were not replaced or migrated.

## Follow-up verification on Docker Desktop

- User committed the implementation as 8b64d68 before the follow-up turn. Docker deployment iteration is recorded in `2026-12-04-docker-deploy.md`.
- Recovered the current local Docker Linux engine by preserving only stale IPC runtime directories. No factory reset, data-volume/VHDX deletion, Windows account migration or pet operations.
- Fresh Windows regression and clean ZIP lifecycle/recovery passed again. Actual Linux x64 archive lifecycle passed on Node 22 and 24; Linux full suite passed (255/4 skipped at that point).
- Actual Nginx API route isolation, Host and authentication checks passed in Linux. Added a standalone `--nginx` verifier option for containers without systemd.
- Fixed the real GNU tar C-locale Chinese-filename quoting failure; the full smoke command passed with C.UTF-8.
- After Docker iteration changes, Windows and Linux complete suites each passed 260 tests with 4 platform/opt-in skips. Bundled official Codex native offline protocol tests separately passed 2/2 in a network-disabled Linux container.
- Remaining boundary: bare-metal systemd and native ARM CI have not been run. The optional arm64 emulation check stalled while downloading its base image and its own client was canceled; it is not counted as a successful ARM run. Real-account authorization and paid calls were not attempted.
