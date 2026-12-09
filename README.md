# cindy-fx-plugin

A Cindy plugin that runs tasks with the locally installed [fx](https://github.com/vercel-labs/fx) agent as the execution engine (ACP passthrough).

When enabled, Cindy tasks are executed by the local fx binary, consuming **your fx provider quota instead of Cindy AI credits**, and can use the models your fx configuration exposes — Vercel AI Gateway, a ChatGPT or Grok subscription, Google, or an OpenAI-compatible custom connection such as Ollama/OpenRouter.

- [Repository](https://github.com/isaced/cindy-fx-plugin)
- [Releases](https://github.com/isaced/cindy-fx-plugin/releases)
- [fx upstream](https://github.com/vercel-labs/fx)
- [fx ACP documentation](https://fx.sh/docs/using-fx/acp)

This plugin is not affiliated with Vercel Labs or the fx project.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

| Dependency | Notes |
|---|---|
| Cindy | ≥ 0.1.155 |
| fx | `curl -fsSL https://fx.sh/setup.sh \| bash` (installs `~/.local/bin/fx`; macOS/Linux, x86_64/arm64), then sign in with `fx login` in a terminal |
| Node.js | ≥ 18, only to run this plugin's worker/bridge scripts (Cindy provides a runtime for them). The fx binary itself is native and needs no runtime |

## Install

1. Install fx and sign in (see above). Verify with `fx status --json` that `auth` is not `"missing"`.
2. Download `fx-x.y.z.cindy` from [Releases](https://github.com/isaced/cindy-fx-plugin/releases) and install it in Cindy, or package it from source (see [Development](#development)).
3. Open the plugin settings page once to confirm the engine shows as installed (with fx path/version) and models are listed. Account, usage, and model toggles are managed under **Cindy → Settings → Model Providers → fx**.

To update, install the newer `.cindy` over the old one. After an update the plugin brain may be off until woken — open the settings page once if the model list looks stale (see [Troubleshooting](#troubleshooting)).

> **Note on the plugin id:** version 1.0.x is already published on the Cindy marketplace under the plugin id `fx`, so the id deliberately stays `fx` for upgrade continuity — renaming a published id would require a server-side migration (`plugin-id-migrations.json` plus a server PR). For the official plugins repository this means the plugin directory is also named `fx/` to match the id, as its contract requires (directory name must equal `ghost.json.id`).

## How it works

The plugin implements no model logic. It does three things:

1. **Engine discovery and state publishing** (`main.js`, the browser-sandbox brain): on startup and on harness-refresh events, it detects the local fx binary, probes available models, maps fx modes to Cindy permission tiers, and publishes engine state to Cindy via `PUT /harnesses`. Cindy reads this stored record to render the engine and its model list; it does not call the plugin at display time.
2. **ACP byte-stream forwarding** (`fx-acp.cjs`): for each task it locates `fx`, spawns `fx acp`, and forwards the ACP JSON-RPC stream between stdin/stdout line by line. Lines pass through byte-identical, with three narrow adaptations:
   - error responses matching a known class get `error.data._meta.cindy` classification metadata injected (`usage-limit` / `auth-required` / `overloaded`);
   - Cindy's `_session/steering` (mid-turn steering) is translated to fx's steering prompt (`_meta.fx.steer`) and the response mapped back to a Cindy steering outcome, so in-task steering works when fx offers it;
   - standalone `[context] ...` notice chunks (fx context-budget notices that Cindy would otherwise show as stray assistant text) are dropped.

   Exit sequencing drains stdout before exiting so the last message is not lost.
3. **Node worker** (`node/worker.cjs`): JSON-RPC handlers for `detect` (binary + version + sign-in state via `fx --version` / `fx status --json`), `probeModels` (a throwaway `fx acp` session whose `configOptions` model/mode lists are read back, plus best-effort reasoning efforts from `fx models ls --json`), `accountStatus`, `usage` (mapped from `fx usage --json`), and `echo`.

```
Cindy ──stdin/stdout──> fx-acp.cjs ──spawn──> fx acp ──> your fx provider
```

Because fx already presents tool calls unwrapped on ACP (real `name`, descriptive `title`, top-level `rawInput`, `_meta.fx.toolCall.mcp` for MCP tools), the bridge needs no tool-call rewriting — unlike CLIs that wrap MCP calls in a generic meta-tool.

## Configuration

The plugin does not inherit the full host environment. fx reads its own profile (`~/.fx`) and credentials, which is how sign-in normally reaches it. The variables below are honored when present in the plugin's environment:

| Variable | Meaning |
|---|---|
| `FX_PATH` | Path to the fx binary, or to a directory containing `fx` (a leading `~/` is expanded) |
| `FX_HOME` | fx profile directory. Normally set for you by Cindy's `--cindy-account-dir`; do not point it at your home directory (fx refuses `FX_HOME=$HOME`) |

fx binary lookup order: `FX_PATH` → `PATH` → `~/.local/bin/fx`, `~/.fx/bin/fx`, `/usr/local/bin/fx`, `/opt/homebrew/bin/fx`.

Account display is identity-light by design: `fx status --json` exposes no email/name, so the account row shows the team, connected provider(s), or auth source label reported by fx.

### Modes

Cindy only accepts its own permission-tier ids (`default` / `acceptEdits` / `auto` / `plan`) in a published harness entry, so the brain maps fx's native ACP modes onto them:

| fx mode | Published as |
|---|---|
| `ask` | `default` (per-action confirmation) |
| `auto` | `auto` (routine work runs without asking; other actions go through fx's automatic safety review) |
| `full-access` | — (not published; Cindy appends its own full-access tier to the menu) |

The published `defaultMode` follows fx's current mode. A mode change made in fx is saved to `~/.fx/settings.json` by fx itself, so it also affects later terminal sessions.

### Models

Model probing reads fx's `session/new` `configOptions`. Cindy accepts at most 200 models in a published entry — publishing more rejects the whole entry — so the probe caps the list at 200 and keeps the session's current model first. (A default AI Gateway setup can advertise ~274 models in fx; the first 200 in fx's order are published.) Reasoning efforts are attached best-effort from `fx models ls --json`, filtered to Cindy's tiers (`minimal`…`max`); providers that report none (including most custom connections) simply get no effort selector.

### Usage

Usage is mapped from `fx usage --json` when fx reports something Cindy's snapshot can represent: an AI Gateway budget window, Codex limit windows, or a Grok allowance window (plus prepaid USD credits as a balance). Providers that report none of these (including most custom connections) show no usage row. Probes are throttled (5-minute active / 60-minute idle cache) and never throw.

## Limitations

- **Same-account remote workspaces are not supported.** `fx acp` has no option to disable fx's built-in tools, so fx would read/write files on *this* computer instead of the remote workspace. The harness therefore does not advertise `remoteWorkspace`, and the bridge fails closed (exit 1) if Cindy passes `--cindy-remote-workspace`.
- **Cross-account guest workspaces are not supported** in v1: `--cindy-guest-workspace` also fails closed.
- **fx ships macOS/Linux builds only**, so the engine can only run where fx itself runs.
- **ACP passthrough:** apart from the adaptations in [How it works](#how-it-works) (error classification, steering translation, `[context]` notice filtering), messages are forwarded untouched, so anything `fx acp` itself does not support is likewise unsupported here. One `fx acp` connection serves one session at a time (an fx limitation), which matches one Cindy task per process.
- **Chat-channel permission gates not declared:** the bridge does not declare Cindy's `permissionGate` capability, because fx executes its built-in tools internally and cannot honestly promise a host approval before every tool call. Ordinary direct tasks are unaffected; restricted chat-channel turns that require the gate report the engine as not supporting it.

## Troubleshooting

**Model list is empty.** Cindy renders the model list from the last state the plugin brain published, so the brain must have run and published successfully. Open the plugin settings page once (it wakes the brain, which detects fx and publishes), wait a few seconds, then reopen the model picker. Also confirm the settings page shows the engine as installed and signed in; if fx is not found, set `FX_PATH` (see [Configuration](#configuration)).

**Sending a message produces no reply.** First check fx standalone: `fx status --json` should not report `"missing"` auth, and `fx ask "hi"` should answer. Then reinstall the latest `.cindy` (the bridge/worker entries must match the installed version) and retry. If it still hangs, note the time and check Cindy's log for the session — bridge and worker diagnostics go to stderr, which Cindy records redacted in the main log.

**Not signed in.** Run `fx login` in a terminal (or `fx login vercel --api-key` / set `AI_GATEWAY_API_KEY` for API-key providers), then refresh the settings page. `fx acp` cannot open a sign-in flow itself.

**Cindy passes many MCP tools.** fx always-loads client MCP tool schemas only up to its `mcp_selected_schema_bytes` budget (64 KiB by default); tools beyond that stay available through fx's toolbox search instead of being loaded into every prompt. This is fx's normal context budgeting, not dropped tools.

## Development

Run the tests (no network, no fx quota needed — a fake `fx` binary is used, including a simulation of how Cindy loads entries via `require()` from its bootstrap):

```bash
node --test tests/
```

Package a release artifact (`.cindy` is a zip; output lands in `release/`):

```bash
./scripts/package.sh   # writes release/fx-<version>.cindy, version read from ghost.json
```

Release convention: packaged `.cindy` files are **not committed** (`release/` and `*.cindy` are gitignored). Releases are automated by [`.github/workflows/release.yml`](.github/workflows/release.yml): bump `version` in `ghost.json` → sanity-check locally with `./scripts/package.sh` and `node --test tests/` → commit and push → tag `v<version>` (must match `ghost.json`) and push the tag. The workflow verifies the tag/version match, rebuilds the package, checks its contents, and publishes a GitHub Release with `fx-<version>.cindy` attached (release notes generated from commits).

```
ghost.json           Plugin manifest (id fx, harness declaration, locales, icon)
icon.png             Plugin icon (original "fx" lettermark created for this plugin; not the official fx logo)
locales/             en / zh-CN / ja / ko manifest strings (name, description, whenToUse, tool descriptions)
provisioning.json    Official-repo provisioning entry (opt-in audience for fx)
main.js              Brain: CLI detection, model probing, state publishing (browser sandbox)
fx-acp.cjs           ACP entry: locate fx, spawn `fx acp`, forward the stream
fx-acp-lib.cjs       Bridge helpers (fx location, error classification, steering, arg parsing); side-effect free
node/worker.cjs      Node worker (detect / probeModels / usage / accountStatus / echo RPCs)
node/worker-lib.cjs  Worker helpers (fx location, status/usage mapping, probe parsing, efforts); side-effect free
settings.html/js     Settings page: status display and manual refresh
tests/               node:test suites (bridge, worker RPC, usage/account mapping, bootstrap loading, manifest readiness)
scripts/package.sh   Build release/fx-<version>.cindy
```

The plugin is prepared to the standards of [makecindy/cindy-official-plugins](https://github.com/makecindy/cindy-official-plugins) (four complete locales, opt-in provisioning entry, manifest-contract clean), so it can be contributed there as the `fx/` directory. Two adaptations apply only to that submission: omit this repository's `LICENSE` when copying the directory in (the official packaging injects the repository Apache-2.0 `LICENSE`/`NOTICE`, and the contract rejects plugin-local copies), and sign PR commits off with DCO (`git commit -s`).

## License

MIT. The fx agent itself is a separate Apache-2.0 project (https://github.com/vercel-labs/fx).
