# Agent install, kind, and monitoring matrix

Audited on 2026-12-01 against `main` at `6f77b95`. This page audits three
different surfaces that are easy to confuse:

1. **Launch/installation registry** — `AGENT_REGISTRY` in
   `apps/cli/src/agents/registry.ts` has **24 entries**: 13 CLI, 8 desktop,
   1 extension, 1 shell, and 1 custom entry. `/api/agents/catalog` and the
   installation inventory expose this list.
2. **Version/upgrade catalog** — `AGENT_CATALOG` in
   `apps/cli/src/environment/catalog.ts` filters the registry to its **13 CLI**
   entries. Twelve are managed through npm; Hermes is a manual publisher
   install and is not sent to npm.
3. **Monitoring catalog** — `TOOL_NAMES` in `apps/cli/src/domain/types.ts` has
   the **22 named products**. Six have transcript or input adapters (Claude,
   Codex, DeepSeek Harness, Gemini, Antigravity, Cursor); the other 16 are
   process-monitor-only. `shell` and `custom` are managed-PTY launch presets,
   not process-monitored products.

The registry comment records an AgentRouter audit on 2026-11-11. The latest
retained agent-matrix evidence used here is dated 2026-11-12; no newer
agent-matrix log is present. This page does not claim that every publisher URL,
npm package, authenticated model, or local installation was re-tested on
2026-12-01.

## Status vocabulary

| Label | Meaning in this page |
| --- | --- |
| **AUTO** | The current environment runs `npm i -g <package>@latest`; the in-app environment panel can install or upgrade it. Windows and WSL use separate npm prefixes. |
| **MANUAL** | The repository opens the publisher's installer or editor marketplace and does not invent a package or command. Hermes is manual but supplies its own platform-specific installer command. |
| **N/A** | No installable third-party product: `shell` and `custom`. |
| **UNKNOWN** | Runtime installation detection could not establish `installed` or `not-found`, or no repository evidence exists for the requested property. It is never silently converted into a positive claim. |
| **LICENSED** | Reserved for a documented per-product licence restriction. This checkout contains no per-product licence audit, so no agent is labelled licensed here; third-party licence terms remain **UNKNOWN** and publisher-controlled. |

`kind` is the registry's launch classification, not every installation surface.
For example, `codex` is a CLI entry but its installation detector also checks
the Codex desktop app. `claude`, `cline`, and `kilo` are CLI entries whose
publisher editor extensions are independently detected. A shared extension
host cannot prove activity for an individual extension; only installation is
reported in that case.

## CLI entries and the version catalog (13)

All thirteen are `kind: cli` and have `launchable: true` by kind. `available`
becomes true only after the executable resolves. `npm i -g` installs into the
active environment's global npm prefix; a native Windows install and a Linux
install inside WSL are separate package environments.

| ID / label | Command and default argv | Package | Windows-native install | WSL/Linux install | Monitoring capability |
| --- | --- | --- | --- | --- | --- |
| `claude` / Claude Code | `claude` | `@anthropic-ai/claude-code` | **AUTO** `npm i -g @anthropic-ai/claude-code@latest` | **AUTO** same command in WSL/Linux | Process + Claude JSONL transcript; input via console/PTY, or opt-in Stop Hook. Stop Hook is disabled by default. |
| `codex` / Codex | `codex` | `@openai/codex` | **AUTO** `npm i -g @openai/codex@latest` | **AUTO** same command in WSL/Linux | Process + thread/goal state; input through Codex App Server when the thread is safely associated. A Codex desktop app is also recognised by the installation detector. |
| `gemini` / Gemini CLI | `gemini` | `@google/gemini-cli` | **AUTO** `npm i -g @google/gemini-cli@latest` | **AUTO** same command in WSL/Linux | Process + JSON/JSONL transcripts; **monitor-only**. No automatic continuation or prompt input. |
| `grok` / Grok Build | `grok` | `@xai-official/grok` | **AUTO** `npm i -g @xai-official/grok@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**, no transcript/input adapter. |
| `opencode` / OpenCode | `opencode` | `@opencode/cli` | **AUTO** `npm i -g @opencode/cli@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. Legacy `opencode-ai` installations remain recognized. |
| `openclaw` / OpenClaw | `openclaw` (default argv: `tui`) | `openclaw` | **AUTO** `npm i -g openclaw@latest --allow-scripts=openclaw` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. The package requires the explicit `--allow-scripts=openclaw` install argument, and the gateway must already be configured for the TUI. |
| `qwen` / Qwen Code | `qwen` | `@qwen-code/qwen-code` | **AUTO** `npm i -g @qwen-code/qwen-code@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. |
| `hermes` / Hermes Agent | `hermes` | none — Python distribution | **MANUAL** `iex (irm https://hermes-agent.nousresearch.com/install.ps1)` | **MANUAL** `curl -fsSL https://hermes-agent.nousresearch.com/install.sh \| bash` | Process only; **monitor-only**. The upgrader refuses to pass this Python tool to npm. |
| `pi` / Pi | `pi` | `@earendil-works/pi-coding-agent` | **AUTO** `npm i -g @earendil-works/pi-coding-agent@latest --ignore-scripts` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. |
| `crush` / Crush | `crush` | `@charmland/crush` | **AUTO** `npm i -g @charmland/crush@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. |
| `dsh` / DeepSeek Harness | `dsh` | `@deepseek-ai/dsh` | **AUTO** `npm i -g @deepseek-ai/dsh@latest` | **AUTO** same command in WSL/Linux | Process + harness session projection; input through the authenticated harness loopback API. Missing credentials or a failed handshake falls back to **monitor-only**. |
| `cline` / Cline | `cline` | `cline` | **AUTO** `npm i -g cline@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. The installation detector also recognises `saoudrizwan.claude-dev` as a VS Code extension. |
| `kilo` / Kilo Code | `kilo` | `@kilocode/cli` | **AUTO** `npm i -g @kilocode/cli@latest` | **AUTO** same command in WSL/Linux | Process only; **monitor-only**. The installation detector also recognises `kilocode.kilo-code` as a VS Code extension. |

## Desktop and extension entries (9)

These entries are **not PTY-launchable**, even if a caller supplies a command
override. Their installation is a publisher action, not an npm preview.

| ID / label | Kind | Command | Windows install | WSL/Linux install | Monitoring capability |
| --- | --- | --- | --- | --- | --- |
| `roo` / Roo Code | `extension` | none | **MANUAL** [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=RooVeterinaryInc.roo-cline) | **MANUAL** install in the editor; WSL-side extensions are detected under `~/.vscode-server/extensions` when present | Process only when an independently executed Roo extension entry is visible; a shared extension host does not identify individual extension activity. Installation detector uses extension ID `rooveterinaryinc.roo-cline`. |
| `claude-app` / Claude App | `desktop` | none | **MANUAL** [publisher download](https://claude.ai/download) | **MANUAL** publisher terms; desktop GUI monitoring in WSL is not claimed | Process only; separate from the `claude` CLI and its Stop Hook. Detector checks `Claude.exe` standard locations, registry, AppX, and running executable. |
| `trae` / Trae | `desktop` | none | **MANUAL** [publisher download](https://www.trae.cn/) | **MANUAL** publisher terms; WSL GUI not claimed | Process only; **monitor-only**. Detector checks `Trae.exe` in standard locations and Windows uninstall entries. |
| `zcode` / ZCode | `desktop` | none | **MANUAL** [publisher download](https://zcode.z.ai/cn) | **MANUAL** publisher terms; WSL GUI not claimed | Process only; **monitor-only**. Detector checks `ZCode.exe` through standard locations and Windows uninstall entries. |
| `workbuddy` / WorkBuddy 国内版 | `desktop` | none | **MANUAL** [China publisher download](https://www.workbuddy.cn/) | **MANUAL** publisher terms; WSL GUI not claimed | Process only; **monitor-only**. Detection uses `WorkBuddy.exe`. A shared image cannot prove the regional edition. |
| `workbuddy-intl` / WorkBuddy 国际版 | `desktop` | none | **MANUAL** [international publisher download](https://www.workbuddy.ai/) | **MANUAL** publisher terms; WSL GUI not claimed | Process only; **monitor-only**. Detection uses the distinct `WorkBuddyAI.exe`; argv alone cannot prove the edition. |
| `craft-agents` / Craft Agents | `desktop` | none | **MANUAL** [publisher releases](https://github.com/craft-ai-agents/craft-agents-oss/releases) | **MANUAL** publisher terms; WSL GUI not claimed | Process only; **monitor-only**. Detector checks `Craft Agents.exe` / `craft-agents.exe`. |
| `antigravity` / Antigravity | `desktop` | none | **MANUAL** [publisher download](https://antigravity.google/download) | **MANUAL** publisher terms; WSL GUI not claimed | Process + `conversation_summaries.db` metadata, with FTS5 output when present; **monitor-only**. Older encrypted/protobuf stores and unknown schemas are unavailable rather than guessed. |
| `cursor` / Cursor | `desktop` | none | **MANUAL** [publisher download](https://cursor.com/downloads) | **MANUAL** publisher terms; WSL GUI not claimed | Process + exported JSONL, composer/bubble database, or native sidecar metadata; **monitor-only**. The same tool identity also covers an independently launched `cursor-agent` CLI. Some native daemon output can be unavailable; no summary is presented as a transcript. |

## Shell and custom entries (2)

| ID / label | Kind | Command | Install | Monitoring capability |
| --- | --- | --- | --- | --- |
| `shell` / 终端 | `shell` | `powershell.exe` on Windows; `$SHELL` or `/bin/bash` elsewhere | **N/A** | Managed PTY/window only. It is not a registered agent product, has no transcript adapter, and is not discovered as an external agent process. |
| `custom` / 自定义智能体 | `custom` | Caller-supplied executable and argv | **N/A** | Managed PTY/window only. No catalogue version, no installation detection, no transcript adapter, and no external process discovery. |

## Install roots and platform boundaries

The repository does not hard-code an npm global prefix. That is deliberate:
`npm prefix -g` is the authoritative install root and can be different between
native Windows and each WSL distribution.

| Surface | Windows-native path | WSL/Linux path |
| --- | --- | --- |
| npm CLI | Active Windows `npm prefix -g`; for the three compatibility installers, bypass wrappers are under `%LOCALAPPDATA%\ai-cli-bypass\bin`. | Active npm prefix **inside the distribution**; normally distinct from Windows. The same package installed on one side is not visible to the other. |
| Hermes | Publisher installer chooses its own location; verify with `Get-Command hermes`. | Publisher script chooses its own location; verify with `command -v hermes` inside the distribution. |
| Desktop app | Publisher installer's location. Inventory checks `%LOCALAPPDATA%\Programs\<folder>\<exe>`, `%LOCALAPPDATA%\<folder>\<exe>`, `%ProgramFiles%\...`, `%ProgramFiles(x86)%\...`, Windows uninstall registry entries, AppX entries where defined, and the running executable. | Install detector has Linux executable candidates under `/usr/bin`, `/usr/local/bin`, `~/.local/bin`, `/opt/<exe>/<exe>`, `/usr/share/<exe>/<exe>`, and `~/.local/share/<exe>/<exe>`. Live WSL GUI monitoring is not claimed. |
| Editor extension | Marketplace installation into the editor's extension root. Inventory scans `.vscode`, `.vscode-insiders`, `.cursor`, `.windsurf`, `.trae`, and `.vscode-oss` extension directories. | Adds `.vscode-server/extensions` and `.vscode-server-insiders/extensions`; installation is still **MANUAL**. |

A successful `PATH` lookup is not an installation claim. The launch catalogue
reports `available` separately from installation evidence, and desktop/extension
entries stay unlaunchable even when installed. Conversely, a detected desktop
app or extension does not create a live session; live process discovery is
independent.

The six compatibility installers for Claude Code, Codex CLI, and OpenCode are a
separate legacy surface. On Windows they create the wrappers above and record
ownership under `%LOCALAPPDATA%\ai-cli-bypass\state`. The Linux root scripts
replace the command resolved by `command -v` with a wrapper and are intended for
the root/sudo workflow documented in the main README; they are not a general
WSL package manager.

## Monitoring semantics

Monitoring requires a matching live process in the current Windows user account
or in the one WSL distribution selected by `wslDistribution` (empty by default).
Historical transcripts alone never create a process. WSL sessions carry the
distribution in their ID, so a Linux PID cannot collide with an unrelated
Windows PID. The source transcript and SQLite files are read-only; WSL SQLite
uses a temporary local snapshot including WAL sidecars.

| Capability group | Tools | What is verified |
| --- | --- | --- |
| Process + transcript + input | `claude`, `codex`, `dsh` | Claude: JSONL association and console/PTY/optional Stop Hook input. Codex: thread/goal state and App Server input. DSH: session projection and authenticated loopback API input; otherwise monitor-only. |
| Process + transcript, monitor-only | `gemini`, `cursor`, `antigravity` | Location, workspace, title, recorded activity, bounded readable output where the product stores it. Busy/idle is shown only from explicit tool metadata; otherwise it is **UNKNOWN**. |
| Process only, monitor-only | `grok`, `opencode`, `qwen`, `openclaw`, `hermes`, `pi`, `crush`, `cline`, `kilo`, `claude-app`, `trae`, `zcode`, `workbuddy`, `workbuddy-intl`, `craft-agents`, `roo` | Process identity and configured monitoring switch. No transcript or input adapter is claimed. |
| Managed PTY only | `shell`, `custom` | Real PTY input/output in the managed window. No external process monitoring. |

Important limits from the current code and retained evidence:

- Claude Stop Hook is off by default and must be installed and enabled; an
  already-running Claude process must be restarted after changing it.
- Codex input is App Server only when a thread can be safely associated. An
  unassociated Codex process remains **monitor-only**.
- DSH input needs the harness's own local credential and a successful cookie
  handshake. Any failed step leaves the session **monitor-only** with a stated
  reason.
- Gemini, Antigravity, and Cursor never receive automatic continuation or prompt
  input. Their Settings switches control monitoring only.
- A shared Roo/VS Code extension host does not establish per-extension live
  activity; extension installation and process activity are separate claims.
- The default external process provider implements Windows and a selected WSL
  distribution. A native Linux/macOS live process provider is not implemented.
- WSL desktop GUI applications are not part of the verified monitoring claim;
  the supported WSL path is for CLI processes and their product data.

## Reproduce the matrix

From a clean checkout with Node.js and npm:

```bash
npm ci
npm run build
node --test --test-concurrency=1 \
  apps/cli/dist/test/agent-registry.test.js \
  apps/cli/dist/test/environment-catalog.test.js \
  apps/cli/dist/test/process-identity.test.js \
  apps/cli/dist/test/additional-monitor-runtime.test.js
```

Print the launch catalog, both platform install commands, and the catalog
counts directly from the compiled source:

```bash
node --input-type=module <<'NODE'
import { AGENT_REGISTRY, agentInstallCommand } from './apps/cli/dist/src/agents/registry.js';
import { AGENT_CATALOG } from './apps/cli/dist/src/environment/catalog.js';
import { MONITOR_ONLY_TOOL_NAMES, TOOL_NAMES } from './apps/cli/dist/src/domain/types.js';

for (const platform of ['win32', 'linux']) {
  console.log(`\n[${platform}]`);
  for (const entry of AGENT_REGISTRY) {
    console.log([
      entry.id,
      entry.kind,
      entry.command ?? '-',
      entry.packageName ?? '-',
      agentInstallCommand(entry, platform) ?? entry.installUrl ?? '-',
    ].join('\t'));
  }
}
console.log({
  registry: AGENT_REGISTRY.length,
  cli: AGENT_REGISTRY.filter((entry) => entry.kind === 'cli').length,
  desktop: AGENT_REGISTRY.filter((entry) => entry.kind === 'desktop').length,
  extension: AGENT_REGISTRY.filter((entry) => entry.kind === 'extension').length,
  versionCatalog: AGENT_CATALOG.length,
  npmManaged: AGENT_CATALOG.filter((entry) => entry.updateSource === 'npm').length,
  namedToolNames: TOOL_NAMES.length,
  processOnly: MONITOR_ONLY_TOOL_NAMES.length,
});
NODE
```

Expected counts are `registry: 24`, `cli: 13`, `desktop: 8`, `extension: 1`,
`versionCatalog: 13`, `npmManaged: 12`, `namedToolNames: 22`, and
`processOnly: 16`.

Check the actual installation roots and status from the host being audited:

```powershell
# Windows PowerShell: do not assume a prefix
npm prefix -g
Get-Command claude, codex, gemini, opencode -ErrorAction SilentlyContinue |
  Select-Object Name, Source

# The app's read-only inventory is exposed by the local service
Invoke-RestMethod http://127.0.0.1:48920/api/agents/catalog |
  ConvertTo-Json -Depth 12
```

```powershell
# Run from Windows PowerShell
wsl.exe --distribution Ubuntu-22.04 -- bash -lc 'npm prefix -g; command -v claude codex gemini opencode'
```

```bash
# Run inside the intended WSL distribution
npm prefix -g
command -v claude codex gemini opencode
```

The catalog API returns `installation.status` as `installed`, `not-found`, or
`unknown`; `installation.path` is the actual path behind positive evidence.
`unknown` is the correct result when registry, AppX, running-process, PATH, or
extension metadata could not be read. Do not convert it to `not-found`.

## Evidence and non-claims

- Registry/version counts and links: `apps/cli/test/agent-registry.test.ts`,
  `apps/cli/test/environment-catalog.test.ts`, and the implementation note in
  `docs/implementation/agentrouter-agents.md`.
- Process identity and monitor groups: `apps/cli/test/process-identity.test.ts`,
  `apps/cli/test/additional-tool-discovery.test.ts`, and
  `apps/cli/test/agentrouter-discovery.test.ts`.
- Transcript readers and bounded output: `apps/cli/test/observed-tool-sessions.test.ts`
  and `apps/cli/test/additional-monitor-runtime.test.ts`.
- Live process-only monitoring for Gemini, Antigravity, and Cursor is recorded
  in `docs/verification/2026-11-10-additional-monitors.md`. It verifies real
  process rows and monitor-only behavior, not a billable model turn.
- Selected-WSL Codex process discovery and App Server association are recorded
  in `docs/verification/2026-11-12-project-and-application-detection.md`.
  The local snapshot there reported 19 installed, 3 not found, and 0 unknown;
  that is a historical host snapshot, not a universal support claim.
- No per-product licence was audited. No model request, global agent install, or
  network re-audit is claimed for this page. `UNKNOWN`, `MANUAL`, and explicit
  non-claims above must not be replaced with guessed packages, paths, licences,
  transcripts, or input capabilities.
