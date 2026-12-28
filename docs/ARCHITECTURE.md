# Architecture: Pi Model Router Extension

The `pi-model-router` is an extension-first model router for the `pi` coding agent. It registers a custom logical provider (`router`) that exposes "profiles" as models (e.g., `router/balanced`). For every turn, the router intelligently selects an underlying concrete model based on task complexity, conversation phase, and user-defined rules.

## Core Concepts

### 1. Profiles & Tiers

The router is organized into **Profiles** (e.g., `balanced`, `cheap`, `deep`). Each profile defines up to three **Tiers** (at least one required):

- **High**: Reserved for architecture, design, complex debugging, and planning. Uses high-reasoning models.
- **Medium**: The default for standard implementation, multi-file edits, and focused fixes.
- **Low**: Used for summaries, changelogs, formatting, and simple read-only lookups.

### 2. Virtual Model Implementation

The extension uses `pi.registerVirtualModel` (and `pi.unregisterVirtualModel`) to register each configured profile under the `router` provider (`router/<profile>`). Pi cleanly separates **Selection** (`model_change` entries keep `router/<profile>`) from **Dispatch** (each assistant message records the physical `provider`, `model`, and `thinkingLevel`). This provides:

- Native footer display (`profile • level → physical-model • level`) and per-physical-model cost breakdown in `/session` and `/export`.
- Safe conversation replay across different physical models and providers.
- Native pre-request auto-compaction when routing to a physical model whose context window is smaller than the current transcript.
- Accurate Pi `1.9.1+` `<model>` system prompt identity via `context_with_system`: replaces Pi's virtual `router/<profile>` model section with the routed physical model's real name, ID, and provider (collapsing virtual-only profile switches and omitting redundant patches when routing to the previously active physical model to preserve prompt caches).

## Routing Decision Flow

For every request sent to a `router/*` virtual model, `route(request, ctx)` inspects `request.reason`:

- **`direct` requests** (e.g., compaction summaries): Routed directly to the `medium` (or pinned) tier without mutating session routing state or running the classifier.
- **`continuation` & mid-run steering requests** (tool-result continuations and mid-tool-loop steering messages within an active run): Preserves the previous routed model for the turn to maintain provider prompt caches and thinking signatures (unless a new pin, budget cap, custom rule, explicit tier hint, or image attachment requires switching).
- **`retry` requests** (automatic retry after a failed request): Preserves the active model when retrying after Pi's automatic context-overflow / length compaction recovery (provided the compacted history fits) or after Pi `1.11.0+`'s Claude 5.6 `schema_enforcement_failed` strict-tool fallback (`anthropic_strict_tools_fallback` / `bedrock_strict_tools_fallback`), and otherwise advances to the next available model in the tier's `fallbacks` chain after `request.failed.model`.
- **`user` requests** (new user prompt or post-reply follow-up): Executes the full tier selection pipeline against the authoritative user prompt (ignoring injected `custom_message` entries and compaction/branch summary wrappers):
  1. **Budget Check**: If `maxSessionBudget` is configured and session spend exceeds it, downgrades `high` tier requests to `medium`.
  2. **Manual Pin**: Uses the tier pinned via `/router pin` or `/router fix`.
  3. **Custom Rules**: Matches keyword-based rules defined in config against the user prompt.
  4. **Classifier (Optional)**: When `classifierModel` is configured, prefers Pi's native decision models (`ctx.modelRegistry.classify()` via credential-filtered `getAvailableOfType('classifier', ...)` — stably sorting `"auto"` candidates by Pi `1.9.0+`'s cross-provider `Model.rank` so primary classifiers outrank demoted cache/draft entries, and preferring vision-capable classifiers and vision-capable cross-provider fallbacks honoring per-model `inputLimits.images.maxPerRequest` / `maxPerMessage` when images are attached — TypeSafe Jev, Radius `pi-decision` models, GitHub Copilot `gpt-6-luna-decisions` / `microsoft-decision-1`, OpenCode Zen/Go `jev-1.14` / `jev-1.16` / `gemini-decision-1` / `gemini-decision-2` / `gpt-6-luna-decision`, Baseten decision models, Cloudflare Clef / Clef 2 / Clef Omni, OpenAI GPT-6 Luna, OpenRouter System One, custom Pi `1.11.0+` `models.json` `"type": "classifier"` models, or `llama.cpp` classifiers, with compact role-labeled trajectory history including tool error status, image filtering, `sessionId` correlation, and text-only fallback) and falls back to chat LLM classification (`ctx.modelRegistry.streamSimple()` with `disableContinuation: true` and `cacheRetention: "none"` so one-shot classifier prompts never pay prompt-cache write surcharges). Classifier usage and cost are recorded via `pi.appendUsage()` (`kind: "router-classifier"`) so Pi's native footer and `/session` breakdown include classifier spend without double-counting in `maxSessionBudget`.
  5. **Heuristics & Task-Failure Escalation (Fallback)**: Uses fast local heuristics (keyword/length/tool-use analysis) if the classifier is off or fails, escalating one tier up (`low → medium`, `medium → high`) when a lower-tier turn ended with an unresolved tool error or unambiguous user failure feedback.
  6. **Biased Stickiness & Cache-Aware Switching**: The `phaseBias` setting modulates heuristic thresholds (including keeping short exploratory follow-ups in `planning`) and native classifier probabilities (scaling downgrade hysteresis with warm cached context size from 20k–100k tokens whenever switching tiers would lose the warm prompt cache, and biasing borderline retries upward after a prior task failure). The router also detects warm prompt caches (using Pi's `getPromptCacheTtlMs` / 5-minute fallback and excluding post-compaction cold prefixes), prefers warm cross-tier fallbacks on non-upgrades, and suppresses downgrades when rebuilding the full prefix on the cheaper model is estimated to cost more than a cached read on the warm model — dialing thinking effort down in-place on models with `supportsMidConvoEffort` (and flooring `'off'` to `'low'` on `anthropic-messages` / `openai-responses` models where `'off'` drops in-band effort items) so warm-cache holds still save reasoning latency and output tokens (always bypassed by pins, rules, budget caps, explicit low-tier hints, upgrades, vision needs, cooldowns, and context limits).
  7. **First-Turn Auto-Pin (Optional)**: When `autoPinFirstTurnDecision` is enabled, the router automatically pins the active profile to the tier selected on the first turn of a conversation. Users can run `/router pin auto` at any time to unpin and return to dynamic per-turn routing.

## Module Architecture

The extension is modularized for maintainability:

- `extensions/index.ts`: Orchestrator. Manages state, hooks into `pi` events, and wires modules together.
- `extensions/provider.ts`: Implements the `router` provider and the delegation/retry loop.
- `extensions/routing.ts`: Core decision logic, heuristics, and the LLM classifier.
- `extensions/config.ts`: Loads, merges, and normalizes the JSON configuration.
- `extensions/commands.ts`: Registers all `/router` subcommands and their autocompletions.
- `extensions/ui.ts`: Manages the status line and the optional state widget.
- `extensions/state.ts`: Handles session-persisted state and snapshots.
- `extensions/types.ts`: Centralized interface and type definitions.

## State & Persistence

The router state is persisted using `pi.appendEntry` with a custom type `router-state`, and out-of-band classifier usage is recorded via `pi.appendUsage` (`kind: "router-classifier"`). This allows the router to:

- Restore pins, thinking overrides, and profile metadata across agent relaunches while treating Pi's active session model (`ctx.model`) as the source of truth.
- Maintain independent pins and state for different conversation branches.
- Track accumulated session costs accurately across turns, classifiers, compactions, and `/tree` branch summaries (including root-level summaries) while keeping Pi's native footer and `/session` stats in sync.

## Reliability: Fallback Chains & Rate-Limit Cooldowns

Each tier in a profile can define an optional `fallbacks` list. If the primary model fails (e.g., due to rate limits or provider downtime), the router automatically retries the next model in the chain before surfacing an error to the user. Using Pi `1.6.1`+'s `after_provider_response` hook, the router also tracks HTTP `429` / `503` / `529` `Retry-After` cooldown windows per physical model and routes new, `retry`, and `direct` requests around actively rate-limited models until their cooldown expires or a response succeeds.
