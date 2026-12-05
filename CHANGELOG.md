# Changelog

## 0.2.0 — 2026-12-05

### Changed

- Session actions now contribute through Harness's shared context menu
  (`ctx.contextMenus`) instead of the legacy slot. Move and Delete keep their
  icons and ordering; Delete picks up the native destructive styling and sits in
  the footer below Archive. The plugin now requires DeepSeek Harness
  `0.2.2-rc.5` or newer.
- Removed the plugin's Rename row. Harness registers its own structured Rename
  action, so the legacy shadow produced a second Rename entry that could not be
  elected away.
- **Organize conversations…** now lives on a workspace's **…** menu and plans
  only that workspace: its conversations plus ungrouped conversations inside its
  folder. Other workspaces are left alone. A conversation outside every
  workspace folder gets **Organize all conversations…** in its own menu.
- Organize reports partial failures with localized reasons, removes the
  conversations that already moved from the preview so a retry cannot re-archive
  them, keeps the dialog open with an `Organized N conversations` confirmation,
  and traps/restores focus like the move dialog.
- Organize apply results keep `sessionId` for the original conversation and add
  `newSessionId` for the copy; a global plan is still available when no
  `workspaceId` is sent.
- Workspace containment checks use the platform path separator, so organize
  works on Windows as well.

### Fixed

- Delete resolves the stored log through the public
  `SessionPersistenceSnapshot.location` instead of the backend's private
  `locate` helper.
- Delete validates that the location is the conversation's own directory before
  removing anything recursively, and refuses an unmaterialized log or a
  malformed Session id.
- Delete no longer clears workspace/archive/pin state before it knows the log is
  removable: the steps are ordered and rolled back when removal fails, and the
  failure reports whether the grouping was restored.
- Delete honors `DSH_HOME` when it removes the projection-cache row.
- A move and a delete for the same conversation can no longer overlap.

### Added

- Host tests for deletion: success, unsafe location, missing log, live session,
  unknown/subagent/malformed ids, detach failure, removal failure with rollback,
  cache cleanup, and the route-level id refusal.
- Host tests for scoped organization: the scope filter, a scoped plan that
  excludes another workspace, and the unknown-workspace refusal.
- Client tests for the footer Delete action and the ungrouped-only global
  organize entry.

## 0.1.13 — 2026-10-28

### Changed

- Replaced the timed, one-time "star the suite" overlay prompt with a quiet,
  user-initiated star link in the plugin's own UI. It never interrupts or
  auto-opens; it links to the Stijnus DSH plugin suite on GitHub.

## 0.1.12 — 2026-10-28

### Added

- A one-time, dismissible "star the suite" prompt in the app overlay links to
  the five Stijnus plugin repositories. It shows at most once per browser and
  the whole suite shares the marker, so installing all five cannot stack five
  prompts.

## 0.1.11 — 2026-10-25

### Changed

- Advertise a catalog category so plugin markets place it under Workflow, and note the repo topics that catalogue discovery needs.

## 0.1.9 — 2026-10-25

- Copy, flush and attach the target before archiving the original. Failed copies leave the original visible.
- Reject active conversations before copying and recheck the source transcript before archival.
- Keep the conversation title in the move dialog instead of showing undefined.
- Cover transfer ordering and append, flush, attach, archive and concurrent-change failures.

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.10] — 2026-10-25

### Fixed

- A folder registered under more than one path spelling — a symlink next to its
  target, for example — is one workspace, not two. The planner now resolves every
  registered path before matching conversations to folders, so an already
  registered folder is reused instead of offered as a new target.
- Applying a group reuses the workspace that already owns its folder under any
  spelling. Before, `apply` computed that check and then called `create()`
  unconditionally, so a symlinked working copy produced a second workspace row
  for the same folder.
- A newly registered workspace that adopts the Sessions stored below its folder
  now releases the ones another workspace already accounts for. One Session
  with two owners makes the stored registry inconsistent, and an inconsistent
  registry stops the whole workspace domain from loading on the next start: the
  app then shows no workspaces and no conversations.

### Added

- `scripts/registry-doctor.mjs` (`npm run registry-doctor`) reports and repairs a
  registry that already has duplicate folder rows or shared conversations.
  Report only by default; `--fix` writes a backup first and requires the app to
  be closed.

## [0.1.8] - 2026-10-25

### Fixed

- The confirming Rename shadow uses priority -1, which outranks the built-in
  row (a numerically lower priority wins). 0.1.7's priority 1 registered but
  lost the election, leaving the built-in Rename as the active row.

## [0.1.7] - 2026-10-25

### Fixed

- The confirming Rename row now registers with a distinct shadowing priority,
  so it replaces the built-in row instead of failing registration. In 0.1.6 the
  same-priority registration aborted the Client half, which also removed the
  plugin's other menu entries until reload.

## [0.1.6] - 2026-10-25

### Changed

- The conversation row's **Rename** row is now provided by the plugin and always
  opens a confirmation dialog: the title is prefilled and saved only after the
  user confirms; Cancel leaves it untouched. It shadows the built-in Rename row
  so the menu keeps a single entry. The built-in rename shortcut still opens the
  native rename dialog.

## [0.1.5] - 2026-10-25

### Added

- **Delete conversation…** next to Archive in the conversation row menu. A
  confirmation dialog states that the stored log is removed permanently and
  that archiving is the recoverable alternative; nothing is deleted until the
  user confirms.
- Deleting detaches the conversation from its workspace, clears archive/pin
  membership, removes the log directory and its projection-cache row, and
  removes the row from connected Clients. Deletion is refused for a
  conversation that is currently open (a live Session holds the log) and for
  subagent child sessions, with a stable error code.
- `POST /delete-session` with `{ sessionId }` for the confirmed deletion.

## [0.1.4] - 2026-10-25

### Added

- **Organize conversations…** in every conversation's row menu. The Host builds
  a dry-run preview of the workspaces it would create or reuse and the
  conversations it would move; nothing changes until the user selects the
  groups and confirms. Grouping uses each conversation's recorded project
  folder, and falls back to an unambiguous title match against project folders
  under catch-all workspaces and the user's GitHub folder. Already grouped,
  ambiguous, and generic locations (home, /tmp) are reported as staying put.
- `POST /organize` with `{ mode: 'plan' }` and `{ mode: 'apply', targets }` for
  computing and applying the selection.

## [0.1.3] - 2026-10-25

### Fixed

- Moving a real conversation no longer leaves DeepSeek delivery markers naming
  the source Session. Copies now rewrite
  `session-log-deepseek/delivery-accepted` markers to the moved Session id, so
  the copied log loads instead of failing with "current-generation delivery
  marker names the wrong Session". Message content that merely mentions the old
  id is preserved untouched.

## [0.1.2] - 2026-10-25

### Changed

- README: added npm version, npm provenance (SLSA v1), release workflow and
  license badges, plus a **Release provenance** section that documents OIDC
  trusted publishing and how to verify an attestation.
- RELEASING.md: recorded the configured GitHub Actions trusted publisher, the
  tokenless OIDC flow, and the `dist.attestations` / `npm audit signatures`
  verification commands.
- Documentation-only release; no runtime or behaviour change.

Published from GitHub Actions by the tag-triggered trusted-publishing workflow;
the npm tarball for this version carries a SLSA
`https://slsa.dev/provenance/v1` attestation.

## [0.1.1] - 2026-10-25

### Changed

- Published from GitHub Actions through npm trusted publishing (OIDC) with a
  SLSA provenance attestation. No runtime or behaviour change; this release
  validates the tag-triggered release workflow.

## [0.1.0] - 2026-10-25

### Added

- **Move to workspace…** in a conversation's sidebar row menu: copies the full
  transcript into a new Session bound to the chosen workspace, archives the
  original in its old workspace, restores its pinned state, and opens the moved
  conversation.
- **New workspace…** inside the move dialog: picks a folder through the composed
  directory picker, registers it as a workspace, and selects it as the target.
- In-place attach when the conversation's recorded directory is already the
  chosen workspace's directory (the session ID is preserved).
- Authenticated same-origin `POST /move-to-workspace` Host endpoint with stable
  failure codes, including a running-work refusal that names what to stop.
- English and Chinese labels, plugin icon, and a format-1 market index.

[Unreleased]: https://github.com/Stijnus/dsh-move-to-workspace/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/Stijnus/dsh-move-to-workspace/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Stijnus/dsh-move-to-workspace/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Stijnus/dsh-move-to-workspace/releases/tag/v0.1.0
