# Changelog

## 0.3.0

**`remoteAutoReload.reloadWhenDirty` now defaults to `true`.** Unsaved editors no
longer turn a recovery into a question. VS Code's backup tracker backs up every
modified working copy when the shutdown reason is `RELOAD` — unconditionally,
whatever `files.hotExit` is set to, as long as it is not `off` — and restores
them once the window comes back. The prompt was guarding against a loss that does
not happen, at the price of an outage that sat there until someone answered it.

Set it back to `false` to keep being asked. Do that if you run with
`"files.hotExit": "off"`, which is the one configuration where those backups are
not taken.

## 0.2.0

**Removed `remoteAutoReload.enabled`.** VS Code already ships per-extension
disable, and **Pause Watching This Window** covers a single window, so there were
three switches for one job. If you had it set to `false`, that key now does
nothing and windows are watched again — disable the extension, or pause the
window, instead.

**Removed the `RemoteAutoReload: Reload Window Now` command.** It was a second
name for VS Code's own **Developer: Reload Window**. A keybinding pointing at
`remoteAutoReload.reloadNow` will no longer resolve; point it at
`workbench.action.reloadWindow`.

## 0.1.0

First release.
