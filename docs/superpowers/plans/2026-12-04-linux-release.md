# Linux release implementation plan

> **For agentic workers:** Use executing-plans to implement the tasks in this session. Track completed checks below.

**Goal:** Ship a clean Linux x64/arm64 application archive with headless startup and service instructions, while completing the existing Windows-to-cloud API relay deployment.

**Architecture:** Reuse the existing Node manager, encrypted local account store and release allowlist. Linux archives contain prebuilt frontend assets and require a supported system Node.js >=22.12.0; optional Codex/Qoder native components are installed separately from their official distributions. Existing Windows credentials and the local API relay are not included in archives.

**Tech stack:** Node.js built-in modules, Bash, systemd, tar, GitHub Actions.

**Spec:** User authorization on 2026-12-04 supersedes the CentOS 7 target in docs/superpowers/specs/2026-12-03-linux-centos7-deploy-design.md. The current deployment remains Windows local execution with a cloud entry point.

## Global constraints

- Preserve Windows startup and portable publishing behavior; no changes to existing account data or running services.
- Require Node.js >=22.12.0. Linux support targets maintained glibc distributions and x64/arm64; no CentOS 7 or Alpine/musl compatibility claim.
- Never package account directories, API keys, device identities, chat history, local configuration, logs, pet files or local deployment scripts.
- Linux services default to loopback; public reverse proxies expose only the six existing model endpoints and preserve API key authentication.
- Do not push, tag, publish or transfer local credentials. A release archive is a local review artifact.

## Review focus

- Case-sensitive Linux paths must retain their identity.
- A wrong-platform or damaged release must fail before services start or dependencies are installed.
- Shell entry points must handle paths with spaces, honor an explicit Node path and propagate status codes.
- Fresh Linux account stores must work without Windows PowerShell; Windows DPAPI data must fail with a clear re-login message.
- The archive must work without npm/frontend dependencies, and terminate/restart all child services cleanly.

## Task 1: Headless startup and shell entry points

- [x] Add failing tests for Linux identity, shell argument/exit handling and account-store portability.
- [x] Preserve case on Linux, disable automatic browser launch by default outside Windows, add Start/Stop/Status shell commands with LF endings and umask 077.
- [x] Provide explicit unsupported-DPAPI guidance instead of invoking PowerShell on Linux.
- [x] Run focused tests and retain the Windows launcher regression checks.

## Task 2: Linux archive and manifest validation

- [x] Add staging tests for Linux x64/arm64, fresh config, private-file exclusions and cross-platform integrity failures.
- [x] Extend stageRelease with platform/architecture inputs and keep Windows defaults. Linux packages omit bundled Windows runtimes, include prebuilt assets and service documentation, and expose package engine requirements.
- [x] Add release:linux and Linux archive smoke verification; archive creation uses tar and SHA-256 and refuses to overwrite existing releases.
- [x] Run release tests, build a local archive and inspect its entries and checksum.

## Task 3: Linux deployment instructions and CI

- [x] Document source/archive startup, systemd with a dedicated user/HOME, optional native components, SSH management access, API-only HTTPS reverse proxy and upgrades preserving data.
- [x] Add an Ubuntu CI job that tests, builds and starts/stops/restarts an extracted Linux archive, without uploading user files.
- [x] Run the complete existing test suite, the relay checks and frontend typecheck/build. Record the absence of a local Linux engine if no real Linux smoke execution is possible.

## Execution record

- Ruling: implement inline in the existing checkout, preserving running Windows services and leaving changes uncommitted. The user explicitly authorized Linux compatibility work; no remote push/publication is part of this task.
- Ruling: Linux archives use the target host's supported Node instead of bundling another runtime. This reduces package size and avoids incorrectly shipping Windows binaries or promising CentOS 7 support.
- Focused release checks: 10 passed. Shell functional tests executed using Git Bash on Windows; the real Linux store test remains platform-skipped locally.
- Frontend: typecheck and production build passed. A typecheck initially overlapped npm ci and could not find vue-tsc; it was rerun after installation completed and passed.
- Full suite: 240 passed, 4 skipped, 0 failed on the final run. An earlier concurrent full run reported an onboarding-sync test-worker failure without a JS diagnostic; that test passed alone and the subsequent complete suite passed without source changes. This was not treated as a repaired application bug.
- API relay: 4 independent tests passed, covering route isolation, authentication forwarding, SSE and disconnect cancellation. Live local/tailnet tests verified model listing and rejected management routes.
- Independent read-only review found no confirmed blocking defects. Reviewer also exercised AES/DPAPI Linux platform branches in an isolated fixture without reading real account data.
- Local Linux x64 archive: 194 tar entries, 4,106,440 bytes; SHA-256 verified. No accounts, keys, local runtime scripts, Windows binaries or pet directories appeared in the archive.
- Verification boundary: Docker Linux daemon is unavailable and WSL reports no usable distro; no actual Linux kernel or arm64 smoke run has been executed. The Ubuntu CI workflow has been added but not triggered or pushed.
- Public-server boundary: existing SSH host key is not verified locally, so server configuration was not changed. runtime/Cloud-Agent-Prompt.txt contains the exact tailnet upstream, Host requirement, API restrictions and IP HTTPS setup handoff.

## Existing deployment verification

- Windows Tailscale IP: 100.81.194.57; cloud peer: 100.86.227.30.
- API-only tailnet relay: http://cc.taile06c24.ts.net:18889 (Host header required when connecting by IP).
- Local gateway: 127.0.0.1:18887; relay backend: 127.0.0.1:18890.
- Gateway models returned 244 entries with the existing key; missing key returned 401; management/key recovery/config/traversal paths returned 404.
- Codex-specific model listing returned codex_login_required; no account changes or model-generation requests were made.
- Baseline suite: 235 passed, 3 skipped, 0 failed. Local relay tests: 4 passed.
- Cloud public reverse proxy and IP TLS certificate remain for the user's cloud agent to configure and validate.
