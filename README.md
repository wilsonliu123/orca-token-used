# Token Pulse

Token Pulse is an Orca sidebar plugin for tracking token usage, generation speed, model pricing, 14-provider official quotas, and live input/output telemetry across Claude Code (including `claude-agent-teams`), Codex, Gemini CLI, Antigravity, and Pi.

## Install

From Orca's plugin directory, search for **Token Pulse**. You can also install the repository directly:

```bash
orca plugin install wilsonliu123/orca-token-used
```

The plugin uses Orca's `trusted-worker` profile. Orca will show the requested access and ask you to approve it before the worker runs.

## Features

- Compact 4-tab navigation (**Live**, **Sessions**, **Stats** with Today/Week/Month switcher, and **Quotas**) with a slim sticky tab bar (persistent header and navigation shell patched in place across background refreshes with zero tab flicker, roving `tabindex`, and `ArrowLeft`/`ArrowRight` keyboard navigation), `>=24×24px` interactive hit targets (WCAG 2.2 AA `2.5.8`), locale-aware CJK typography and font fallbacks (`zh-TW`/`zh-CN`/`ja`/`ko`), and de-carded hairline telemetry layouts (`1px` dividers, `2px` left status/agent accent rails, `tabular-nums` alignment, and Scheme A cross-plugin semantic colors aligned with Bot Fleet across native light/dark Orca themes) engineered for 360px sidebars.
- **Flat Precision Live HUD & Quotas Meters** on **Live** and **Quotas**: Pure-DOM linear meters with dynamic `quotaAlertPercent` threshold lines, 100% end-cap highlights, a 16-point inline SVG TPS sparkline, compact rate formatting, unified `N RUN` / `WORKING (N)` counts, a single `@container (min-width: 560px)` narrow/wide breakpoint (`171px` narrow / `130px` wide HUD showing 2 full Live Agent cards and 4 full Quotas cards at `360×600`, or 6 cards in a `900px` `row dense` grid), high-frequency poll-safe provider dropdown with severity dots, unified `5h / long` readouts, Auto-source indicator, and 100% opaque Liquid Glass surfaces, strict `0-rAF` idle overhead, `@media (forced-colors: active)` support, and zero new `backdrop-filter` layers across up to 14 providers (Claude, Codex with honest 6-locale `5h local est.` and `Official: weekly only`, Antigravity multi-pool grids, Grok, OpenCode Go, Cursor, Copilot, Gemini, and other active Orca-configured providers — auto-hiding unavailable dynamic providers and never faking `0%`).
- Frameless **Live Race** dynamic multi-lane **3/4 3D F1 track** (1 car per horizontal lane, expanding smoothly up to 6 lanes and internally scrollable at 7+ lanes with preserved scroll position) featuring HiDPI PBR 3/4 elevated-perspective 3D F1 cars (`58×27` main chassis, `30×14` wingman LOD, bounded LRU sprite cache), textured procedural asphalt with clean 1.5px monochrome track edge strips, high-contrast F1 timing badges (carbon on dark, frosted daylight silver on light), a sticky zero-collision `[1]`–`[8]` numbered car slot pool (`9+` overflow uses hollow inverted rings and diagonal chassis stripes), 1:1 numbered badges across track cars and Live Session rows (hollow `↳ N·a` badges for nested subagent wingmen, neutral `✓` chips for completed sessions), calibrated 6-theme palettes across **Orca Dark**, **Orca Light**, **Liquid Glass · Dark**, **Liquid Glass · Light** (frosted ice-groove track with 8 calibrated high-contrast racing car colors), **Terminal**, and **Low-Vision 3A**, inline orthogonal state indicators (`working`, `thinking`, `waiting`, `blocked`, plus a 4-phase checkered finish animation with 0px right-edge clipping and `prefers-reduced-motion`/3A support), neutral-marked text-underline **Orcabot** filters, bidirectional hover/focus spotlight with an unclipped external tooltip portal, click-to-open Live I/O detail, `>= 2px` `:focus-visible` outlines, and full 6-locale labels.
- **Daylight Light Mode** (`Orca Light` & `Liquid Glass · Light`): Crisp `#ffffff` Live HUD and Quotas cards on `Orca Light` (`>= 5.02:1` WCAG AA alert contrast), solid `#ffffff` provider dropdowns on `Liquid Glass · Light`, daylight asphalt / ice-groove 3D F1 track, and bright frosted-silver F1 timing badges — with zero dark slabs anywhere on light themes.
- Live output and input 60-second waveforms in the **Live I/O** detail view with inline back navigation and automatic 1-second discrete waveform updates under `prefers-reduced-motion` and Low-Vision 3A.
- Chart-first day, week, and month **Stats** summaries with a 50/50 **Token Mix** / **Source Mix** split band and horizontal ranked **Agent**, **Model**, **Project**, and progressive-disclosure **Orcabot** breakdowns (with dynamic headings, grouping Antigravity reasoning-effort variants under their base model in Stats and Quotas 7d model breakdowns while preserving raw per-turn pricing and Live/Sessions labels).
- Honest 3-state usage source provenance attribution (`Orca`, `External` with concrete client labels such as `Codex App`, `AGY IDE`, `VS Code`, and `External CLI`, and `CLI` for shared-folder historical terminal sessions) with an instant **Stats** source filter (`All` / `Orca` / `External & CLI`), 3-color breakdown bars and tooltips on mixed rows (keeping 100% Orca views quiet), and subtle source badges on non-Orca **Live** and **Sessions** rows — using zero additional permissions or capabilities.
- Inline **Cache hit rate** (`Hit XX%` / localized 6-locale hit labels, highlighted below 50%) across the Live HUD, Live rows, Live I/O detail, Sessions history, and Stats summaries.
- Claude Code (including `claude-agent-teams` and multi-account config homes), Codex (including multi-rollout session merging and cold-archived `.jsonl.zst` rollouts), Gemini CLI, Antigravity, and Pi (`~/.pi/agent/sessions/**/*.jsonl` v3 JSONL with native cost) transcript parsing with provider logos and reasoning effort metadata.
- Antigravity background task tracking: Live rows keep sessions `working` while background tasks run and display a compact command strip with live elapsed time, with the full task list in the I/O detail view.
- Nested subagent rows under parent sessions with recursive multi-layer ancestor-chain active propagation (including 4-layer Antigravity Teamwork trees), auto-expanded active subagent drawers, unified `WORKING` / `N RUN` family counting (with 1:1 Live Race car alignment and status-bar/header pulse sync), and cost-focused **Sessions** history with **All** / **Worktree** scope toggle, **Newest** (`TODAY` / `EARLIER` time groups) / **Cost** sorting, non-truncating relative timestamps, and **Orcabot** attribution.
- Orca agent and terminal titles from the host API, with decoupled non-nested Live row interactions: clicking a row opens its I/O detail view (while preserving text selection), and a sibling `↗` button focuses the linked terminal.
- Current model labels and provider-aware USD estimates (showing `—` when a model rate is unavailable and `$x.xx*` when an aggregate includes unpriced usage, with mixed-source breakdown bars falling back to token share when cost coverage is incomplete), with one-click pricing sync in the footer.
- **Quotas** tab with flat precision linear meters (with non-color `⚠` / `[!]` severity markers across all themes, top-bar risk summary with pinned `+N` overflow when alerts trigger, header-right `N × 429` rate-limit badges, and `role="alert"` error banners) for 5-hour, weekly (7-day), and monthly (30-day) limits across up to 14 providers (Codex, Antigravity multi-pool / `Local only` view, Claude, plus dynamic Orca-configured providers such as Grok, OpenCode Go, Cursor, Copilot, Gemini, Kiro, MiniMax, Z.AI, and OpenRouter using anti-jitter Scheme A sorting and strict zero-fake-zero rules), paired with separated local rolling 5h/7d token/USD usage and a single interactive `[👥 ×N ▸]` multi-account scope pill toggling the sibling account breakdown panel.
- **100x load & polling engine**: Instant in-memory snapshot rendering on sidebar open backed by a plugin-owned SQLite WAL `DiskIndexCache` (with automatic JSON fallback, `0700`/`0600` permissions, `16 MiB` cap, and self-healing corruption recovery), slot-scoped `agy-sessions` `brain/<id>` primary-key DB queries, incremental historical Aggregator baselines, view-sliced `view.set` / `dashboard.get` IPC with content-hash deduplication, and Zero-CLS DOM patching that preserves mounted Live Race canvases and open provider dropdowns across updates.
- Status-bar summary with quota waterlines in the tooltip, a compact quota badge appended when `quotaAlertPercent` triggers across 5h, 7d, or 30d monthly windows, and unified warning/danger severity thresholds synced across the status bar and Quotas dashboard gauges (plus configurable daily spend warnings).
- Online pricing refresh from OpenRouter and models.dev covering Anthropic, OpenAI, Google, and DeepSeek models (including Vertex, Bedrock, and `openai-codex` gateway IDs), with offline built-in rates and honest unavailable-cost indicators (`—` / `$x.xx*`).
- Localized panel UI in Traditional Chinese, Simplified Chinese, English, Japanese, Korean, and Czech.
- Built-in unified 5-theme panel switcher dropdown (icon-only trigger in the top-right header) with **Follow Orca** (syncs with Orca's native light/dark theme at full WCAG 2.2 AA/AAA contrast), **Liquid Glass · Light** and **Liquid Glass · Dark** (v2 authentic Apple Liquid Glass optical light-field canvases, floating 4-tab water-drop capsule with elastic active slider, Chromium edge-only SVG refraction filter, frosted ice-groove F1 Live Race track with 8 high-contrast racing car colors, plus `prefers-reduced-motion` and `forced-colors` accessibility fallbacks), **Terminal** (fixed dark charcoal monospace monitor with CJK monospace fallbacks), and **Low-Vision 3A** (pure-black WCAG AAA high-contrast dark mode with enlarged text, reduced motion, non-opacity dashed spotlight dimming, `2.5px` `#fde047` + `1px #000` focus rings, pure-white F1 wheel/wing outlines, and explicit text status tags), persisted via Orca plugin `storage:own` (`tp.theme.v1`) with automatic legacy `localStorage` and `'glass' -> 'glass-dark'` migration, 6-locale labels, and narrow-width (`360px`) compatibility.
- Seasonal **Winter Grand Prix** micro-elements automatically activate on Dec 24–25 in your OS local timezone (reindeer-antler leader crown, wind-swept F1 mini Santa hats on active non-leader cars, finish-line ice crystal, and brand emblem star, adapted across all 5 themes including Terminal wireframe and zero-red Low-Vision 3A) and auto-remove cleanly at local Dec 26 00:00 with zero extra permissions or menu switches.

## Reading Live TPS

**Live TPS** adds up the output rates of individual agents and subagents across
workspaces. Each card shows that session's own output. When a parent is waiting
for a working child or deep nested subagent, its family stays in **Working**
(counted in `N RUN`) and active subagent drawers expand automatically so you can
see which session is producing tokens. Every session contributing to the total
has a card, even when the recent list exceeds 12 entries.

The current rate uses the last 8 seconds of reported usage. A working agent can
show 0 tok/s between usage reports. A finished session shows 0 tok/s and keeps
its average generation rate. In the I/O detail view, the curves show the last
60 seconds of reported input and output.

## Views

### Wide Panel Highlights (Flat Precision HUD, 3/4 3D F1 Race, Daylight Light & Quotas)

| View | Screenshot |
| --- | --- |
| Live Dark — Flat Precision Telemetry HUD & 3/4 3D F1 Race | ![Live Dark Precision HUD and 3/4 3D F1 Race](assets/token-pulse-live.png) |
| Live Light — Orca Light (pure-white precision HUD & daylight 3D F1 track) | ![Live Orca Light](assets/token-pulse-light.png) |
| Live Light — Liquid Glass · Light (floating water-drop nav & ice-groove 3D F1 track) | ![Live Liquid Glass Light](assets/token-pulse-glass-light.png) |
| Quotas — Precision Linear Meters (risk summary, Claude, honest Codex `5h local est.`, Grok, OpenCode Go & Antigravity multi-pool) | ![Quotas Precision Linear Meters](assets/token-pulse-quotas.png) |
| Live I/O Detail — 60s Output/Input Waveforms & Background Tasks | ![Live I/O Detail](assets/token-pulse-detail.png) |

### Compact Sidebar Views (360px)

These compact sidebar captures show the narrow 360px navigation set and the status-bar summary:

| View | Screenshot |
| --- | --- |
| Live overview (Dark) | ![Live overview Dark](assets/user-live-overview.png) |
| Live overview (Light) | ![Live overview Light](assets/user-live-light.png) |
| Sessions | ![Sessions](assets/user-sessions.png) |
| Today | ![Today](assets/user-today.png) |
| Week | ![Week](assets/user-week.png) |
| Month | ![Month](assets/user-month.png) |
| Quotas | ![Quotas](assets/user-quotas.png) |
| Status bar | ![Status bar](assets/user-status-bar.png) |

All screenshots are rendered directly from the compiled plugin UI using 100% synthetic demo data.

## Data access and privacy

The worker reads agent-owned transcripts and model settings in read-only mode.
Depending on which agents are installed, the paths include:

- Claude Code: `~/.claude/projects/**/*.jsonl`, `~/.claude/settings.json`, plus Orca-managed Claude homes under `<Orca data>/claude-accounts/*` and `claude-observed-config-dirs.json` (with inode deduplication and path-escape checks).
- Codex: `~/.codex/sessions/**/*.jsonl` (plus cold-archived `.jsonl.zst` rollouts) and `~/.codex/config.toml`.
- Gemini CLI: `~/.gemini/tmp/**/chats/session-*.json` and `~/.gemini/settings.json`.
- Antigravity: `~/.gemini/antigravity*/brain/**`, `~/.gemini/antigravity-cli/sessions/*/brain/**`, `<Orca data>/agy-sessions/*/brain/**`, `<Orca data>/antigravity-chat/**`, and `<Orca data>/antigravity-accounts/*/**`.
- Pi: `~/.pi/agent/sessions/**/*.jsonl` (v3 JSONL sessions with native cost metadata; skipped and purged from caches when `enablePi` is off).
- Orca-managed Codex homes under `<Orca data>/codex-runtime-home/` and
  `<Orca data>/codex-accounts/`, for their Codex transcripts and model settings.

Token Pulse uses Orca's public workspace, agent, and terminal APIs for status,
workspace selection, and terminal focus (`workspace:write` is used exclusively for click-to-focus terminal jump when you click a session's `↗` button). The `history:read` permission lets
`agent.listSessions` supply recent conversation titles and workspace assignments.
Per-turn usage, TPS, costs, and subagent relationships come from the agent's own
files. When Orca cannot supply a session match, the session uses its transcript
metadata. Terminal focus is available when the host supplies a terminal linked
to the session. Token Pulse reads local tab labels from the Orca CLI's public
terminal layout and matches them by terminal handle, and resolves local Orcabot
worktree attribution via `orca worktree ps` with a 60-second cache. Custom Codex and Claude
homes are discovered through `CODEX_HOME` and `CLAUDE_CONFIG_DIR` when those
variables are available to the plugin worker.
To read quota windows and pool usage, Token Pulse also runs
`orca account list --json` with a five-minute cache (plus up to three bounded
warm-up retries at 12s, 18s, and 25s right after Orca starts when a provider's
initial quota snapshot is still warming up). It honors `ORCA_BIN` (and defaults
to `ORCA_CLI_COMMAND` when provided), resolves Orca's bundled
`resources\bin\orca.exe` across both desktop and `bun-aot` runtimes on Windows,
and falls back to existence-checked bundled CLI paths on `ENOENT` across
platforms. If the worker has neither `APPDATA` nor `ORCA_USER_DATA_PATH` on
Windows, the CLI uses the user's default roaming app data folder.

The settings files are parsed only for model and account-home metadata. Token Pulse uses local paths and `orca account list --json` output internally to display quotas and match sessions, and does not modify accounts or transmit credentials, emails, prompts, responses, transcript contents, or local paths.

The only outbound requests are public pricing reads from:

- `https://openrouter.ai/api/v1/models`
- `https://models.dev/api.json`

Transcript contents, prompts, responses, and local paths are not sent to those endpoints. Token Pulse has no analytics, telemetry, advertising, or account sign-in flow.

## Settings

| Setting | Default | Description |
| --- | ---: | --- |
| Live pricing sync interval | 6 hours | How often online model rates are refreshed. |
| Live transcript refresh interval | 2 seconds | How often active transcripts are tailed. |
| Daily spend warning threshold | $0 (off) | Highlights the status bar in danger tone when today's estimated spend reaches this USD amount. |
| Quota warning threshold | 85% | Highlights the status bar in warning/danger tone, appends a compact quota badge to the status bar when triggered, and syncs Quotas dashboard gauge severity thresholds when any provider 5h, weekly (7d), or monthly (30d) quota reaches this percentage (0 = off). |
| Track Claude Code / Codex / Antigravity / Gemini CLI / Pi | on | Per-agent switch. When off, the agent's transcripts and settings are not read, its already loaded sessions are immediately removed from both the plugin's history storage and local SQLite WAL disk index (rebuilt from the transcripts when it is switched back on), and it is not shown (Live, Sessions, Stats, Quotas, open detail). Two Orca calls cannot be filtered by agent and stay shared: Orca's session history list (`agent.listSessions`) is still requested while any agent is on, and rows of switched-off agents are discarded before they are stored (the request is skipped when every agent is off). Orca's `account list --json` is a single call that returns every provider together with its rate limits (the per-agent form has none), so it still runs while any core quota provider is on; switched-off providers are discarded and never cached, and cached quota data (including dynamic providers) is cleared once every core quota provider is off. |

## Development

```bash
orca plugin dev watch .
orca plugin validate .
orca plugin test .
```

The plugin requires Orca `>=1.4.259`.

## Releases

Pass the next unused version to the release script. Add `--dry-run` to preview
the release without publishing it.

```text
scripts/publish-plugin.sh <version> [--dry-run]
```

The script updates the manifest, validates and tests the plugin, and pushes
`main` and the matching `vX.Y.Z` tag. Orca automatically checks new tags on
public repositories with the `orca-plugin` topic. After publishing, verify the
listed version and commit in the [community catalog](https://github.com/stablyai/orca-community-plugins/blob/main/orca-catalog.json).

## License

MIT
