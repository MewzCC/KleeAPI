# Docker Desktop / Linux container deployment

**Goal:** Finish the previous compatibility verification, then provide a locally buildable Docker image and Compose deployment that also works on Windows Docker Desktop's Linux engine.

**Architecture:** Build a clean Linux release in a Node 24 multi-stage image, run as the node user with a read-only root filesystem, and persist platform data, config, runtime and CLI HOME in named volumes. The application keeps its loopback listeners; container-local TCP relays bind only non-loopback container addresses and preserve HTTP Host/Origin and streaming. Compose publishes only to host 127.0.0.1. Environment-selected ports are identical inside the app and on the host, so browser redirects and origin checks keep working.

**Requirements:** No upload/publication, no real-account login or paid requests, no automatic copying of Windows DPAPI accounts, and no inclusion or migration of pets. Preserve the existing Windows deployment. Node >=22.12. Generated images retain the prior 14-day policy. Use only local Docker builders during this task.

## Tasks

- [x] Finish previous native checks: Windows full suite and clean ZIP; Linux full suite, Node 22/24 lifecycle and Nginx; record arm64 emulation separately from native ARM CI. Fix GNU tar C-locale quoting in the verifier.
- [x] Add tested container configuration and TCP relay lifecycle. Validate environment ports before persisting config, preserve existing settings, force loopback backend mode, reject foreign Host/Origin through existing app checks, and preserve streaming/disconnect cancellation.
- [x] Add Dockerfile, deny-by-default .dockerignore, Compose with private host bindings and named volumes, and optional login callback port override. Pin official CLI package versions; use fresh container credentials. Build context must exclude private config, data, logs, runtimes and pets.
- [x] Add isolated Docker verification: build, non-root/read-only checks, four services/admin/auth/Host/Origin, model listing, storage persistence through recreation, 14-day cleanup and graceful shutdown. Use a unique project and disposable volumes, never the user's Windows data or services.
- [x] Document Docker Desktop startup, callback port conflicts, fresh authorization, data backup/update and local image usage. Run Windows/Linux regressions and review before completion.

## Choices

- Docker default ports: gateway 18897, WorkBuddy 18801, Trae 17874, Qoder 17875, all on 127.0.0.1. They avoid the current native deployment's defaults.
- Official login callback publishing (Trae 18080 / Codex 1455) is a separate Compose override; the existing Windows Trae callback already owns 18080. Enable it only after releasing those callback ports.
- Native CLI versions verified from their npm package metadata: @openai/codex 0.174.0, @qoder-ai/qodercli 1.1.105. Actual account authorization remains a separate user action.
- The Docker daemon and Compose network are trusted local administration boundaries; never publish the management ports on 0.0.0.0. Public API access should use the existing route-limited HTTPS proxy.

## Previous verification / environment record

- User committed the prior fixes as 8b64d68; started this turn from a clean working tree.
- Fresh Windows suite: 255 passed, 4 skipped. Clean ZIP lifecycle and both state recovery scenarios passed again.
- Docker Desktop 4.88.0 initially crashed on stale zero-byte AF_UNIX reparse points. Preserved only IPC directories in LOCALAPPDATA as timestamped .klee-backup directories; no factory reset, image/container/volume deletion, VHDX changes, or pet operations.
- Docker engine became available as linux/x86_64. A later Docker CLI quit request forced another startup; repeated socket-only preservation after all old processes exited. Existing image store retained.
- Linux Node 24 full suite: 255 passed, 4 skipped. Linux x64 extracted-package lifecycle passed on Node 22 and 24. Actual Nginx route/auth/Host/isolation checks passed. Bare-metal systemd execution remains for CI; ordinary containers have no systemd PID 1.
- Found and reproduced a verifier bug: GNU tar under C locale escapes the Chinese readme filename and trips the unsafe-path assertion. Fixed by setting LC_ALL=C.UTF-8 in the tar subprocess; the same full Linux smoke command then passed.

## Final implementation and verification

- Docker image built successfully both with direct Docker build and the documented Compose build command on this Docker Desktop. Runtime is node UID 1000, read-only, with writable platform data/config/runtime/CLI HOME named volumes and tmpfs /tmp.
- Container config and byte-preserving relay tests passed on Windows and Linux, including UTF-8 BOM, invalid/duplicate/reserved ports, corrupt config preservation, SSE and upstream cancellation.
- Independent review found and fixed bridge peer access, test image-tag pollution, ambient port variable precedence, BOM handling and a missing Windows release documentation link. Compose now disables inter-container communication on its dedicated bridge; a peer-container regression reproduced access before the fix and confirmed blocking after it.
- Isolated verification uses an owned per-run image tag for builds, explicitly overrides test environment ports, pins its local builder/context, disables image pulls for reuse, and uses the same image for peer/native tests. Cleanup tolerates a not-yet-created test tag without masking a build failure.
- Default isolated build+verification passed with ambient KLEE_GATEWAY_PORT=18887. The existing klee-api:local image ID was unchanged by verification. Temporary project, volumes and owned test tag were cleaned up.
- Complete suites: Windows 260 passed / 4 skipped / 0 failed; Linux Node 24 260 passed / 4 skipped / 0 failed. Native Codex offline protocol checks separately passed 2/2 with network disabled, including real image bytes, tool isolation, cancellation and multi-account concurrency.
- Production Compose project `klee-api` is now running locally as `klee-api-app-1`, image `klee-api:local`, healthy. Host management URL http://127.0.0.1:18897/admin returns 200; unauthenticated private endpoint returns 401. Dedicated bridge option enable_icc=false was inspected. Native Windows services were not stopped for this deployment.
- Dockerfile, Compose/login override, workflow YAML, Node syntax and git diff --check passed. Added an image build/deployment check workflow without image publication.
- Boundary: real account authorization/model calls, bare-metal systemd and ARM images are not claimed as verified. ARM base-image pull stalled and only that verifier client was canceled. Docker Desktop 4.88 stale AF_UNIX startup failure was worked around with preserved IPC backups; stability across another Desktop quit/restart is not claimed.
- Changes remain uncommitted on `zcc/docker-desktop-deploy`; no push or remote publication occurred.
