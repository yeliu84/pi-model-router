# Changelog

All notable changes to `@yeliu84/pi-model-router` are documented in this file.

## [0.6.3] - 2027-01-02

- update readme

## [0.6.2] - 2026-12-28

### Added

- Cache-safe warm-cache effort dial-down: when the warm-cache cost guard keeps an active physical model whose API encodes mid-conversation effort updates in-band (`supportsMidConvoEffort` on Anthropic Messages, OpenAI Codex Responses, and non-OAuth OpenAI Responses), dials thinking effort down in-place toward the requested tier's level while skipping warm-cache classifier hysteresis on shared-model profiles where downgrading preserves the cached prefix.
- Automatic one-tier failure escalation (`low → medium`, `medium → high`) in local heuristics and native/chat classifier prompts after unresolved lower-tier tool errors or unambiguous user failure feedback, plus compact role-labeled classifier trajectory history (`formatClassifierHistory`) and `cacheRetention: "none"` on one-shot chat-LLM classifier requests.

### Changed

- Updated peer-tested Pi packages to `1.12.0` (including compatibility with Claude Opus 5.6 and Claude Sonnet 5.6 across Radius, Amazon Bedrock, GitHub Copilot, Cloudflare AI Gateway, and OpenRouter batch, plus OpenRouter's vision-capable `subquadratic/subq-snap-1.3` System One classifier) and `oxfmt` to `^0.85.0`.
- Bounded `formatClassifierHistory` snippet extraction to `O(snippet)` incremental whitespace scanning so large tool results or pasted logs avoid full-message string allocations during classification, and deduplicated repeated entries in configured `thinkingLevels` arrays.

### Fixed

- Preserved prompt caches across the `'off'` thinking boundary on `openai-responses` models that permit `'off'` (matching `anthropic-messages`, since `openai-responses` omits `configuration_update` items when `thinkingLevel` is `'off'`, while still allowing in-band `'off'` on `openai-codex-responses`), floored default `'off'` thinking to `'low'` on warm shared-model downgrades for in-band effort APIs, respected `thinkingLevelMap.off === null` and explicit cache-breaking thinking overrides during warm-cache holds, stopped `hasUnresolvedPriorToolError` at synthetic compaction / `branch_summary` boundaries, and guarded `estimateMessagesTokens` against `toolCall` blocks with `undefined` arguments.

## [0.6.1] - 2026-12-23

### Added

- Preserved the active routed model on Pi `1.11.0`'s Claude 5.6 `schema_enforcement_failed` strict-tool fallback retries (`anthropic_strict_tools_fallback` / `bedrock_strict_tools_fallback` diagnostics) so remediated non-strict retries retain the primary model and prompt cache, while still rotating to tier fallbacks if a subsequent attempt fails.

### Changed

- Updated peer-tested Pi packages to `1.11.0` (including compatibility with Claude Opus 5.6 / Sonnet 5.6, Gemini Helium, Cloudflare Clef 2, and custom `models.json` `"type": "classifier"` definitions and `classifierModelOverrides`), `oxfmt` to `^0.84.0`, and `typescript` to `^7.1.2`.
- Honored per-model `inputLimits.images.maxPerRequest` and `inputLimits.images.maxPerMessage` in `selectClassifierImages` (including skipping 0-image classifiers during `"auto"` vision selection), and resolved explicit `classifierModel` references via credential-filtered `getAvailableOfType('classifier', provider)` so unavailable native classifiers (such as `openai/gpt-6-luna` under ChatGPT OAuth or dual `chat` + `classifier` `models.json` entries) fall through cleanly without failing network requests.
- Updated `model-router.example.json`, `model-router.schema.json`, `README.md`, and `docs/ARCHITECTURE.md` for Pi `1.11.0` (`anthropic/claude-opus-5-6`, `anthropic/claude-sonnet-5-6`, Cloudflare Clef 2, and `models.json` decision models).

### Fixed

- Hardened `mergeConfig` and `normalizeConfig` against `null` / non-object `profiles`, profile entries, tier overrides, and `models` maps, canonicalized whitespace around `"provider/model"` references across aliases, tiers, fallbacks, and `classifierModel`, and added warnings for malformed tier, fallback, and `classifierModel` values.
- Rejected unsafe `Object.prototype` profile keys and blank target identifiers in `isRoutingDecision`, guarded `/router fix` when `lastDecision.profile` is no longer configured, matched `/router` subcommands and `/router thinking <tier>` completions case-insensitively while preserving mixed-case profile shorthand, and guarded chat-LLM classification against virtual (`router/*` / `pi-virtual`) or unauthenticated models.
- Displayed the active routed target in the status bar instead of remaining stuck on `-> waiting` when a profile is pinned to an unconfigured tier or downgraded from `[pin:high]` by `maxSessionBudget`.

## [0.6.0] - 2026-12-17

### Added

- Cache-aware routing: detects warm provider prompt caches across explicit cache-write and silent prefix-caching APIs (using Pi's `getPromptCacheTtlMs` with a 5-minute fallback, honoring `cache_warm` usage refreshes, and excluding post-compaction / `context_edit` cold prefixes), suppresses downgrades when rebuilding the full prefix on a cheaper model is estimated to cost more than a cached read on the warm model, scales native classifier downgrade hysteresis with warm cached context size (20k–100k tokens), and prefers warm cross-tier fallbacks on non-upgrades. Always bypassed by manual pins, custom rules, budget caps, explicit low-tier hints, upgrades, vision needs, cooldowns, and context limits.
- Mid-run steering stickiness: preserves the active routed model and prompt cache across mid-tool-loop steering messages within an active agent run unless a pin, budget cap, custom rule, explicit tier hint, or image attachment requires switching.

### Changed

- Treated Pi's active session model (`ctx.model`) as the source of truth during `session_start` and `/tree` (`session_tree`) restore instead of overwriting it with a previously persisted router profile, while still restoring pins, thinking overrides, and profile metadata.
- Improved `phaseBias` heuristic stickiness so short exploratory follow-ups remain in `planning` when appropriate.

### Fixed

- Unregistered virtual `router/*` models on `session_shutdown` (`reason: 'reload'`) to prevent stale registrations across extension reloads, encoded profile IDs safely in virtual model registration keys, avoided sticking to models removed from tier configs after `/router reload`, and flushed trailing usage while persisting and refreshing UI state cleanly on `/router reload`.
- Hardened config normalization, config merging, thinking overrides, and persisted `router-state` restoration against `Object.prototype` keys (`__proto__`, `constructor`, `prototype`, `toString`, etc.), blank profile/alias names, malformed routing rules, malformed `RoutingDecision` / `pinByProfile` / `thinkingByProfile` entries, and non-finite `accumulatedCost` / `timestamp` values.
- Attributed post-snapshot trailing branch usage during session restore using the snapshot's saved `enabled` state, cleared `routerEnabled` / `selectedProfile` when `model_select` targets an unknown router profile, and formatted unset `selectedProfile` cleanly in `/router profile`.

## [0.5.12] - 2026-12-11

### Changed

- Updated peer-tested Pi packages to `1.10.0` (including full compatibility with Pi `1.10.0`'s `gpt-6.3-astra` models, `llama.cpp` chat-template reasoning effort levels via `chat_template_caps.reasoning_effort_levels`, Qwen Token Plan `off`-level support, and updated `before_agent_start` `<model>` prompt options).
- Updated `model-router.example.json` and `README.md` to showcase `openai/gpt-6.3-astra` and document Pi `1.10.0`'s `llama.cpp` chat-template thinking levels.

### Fixed

- Refreshed virtual model registration (`thinkingLevels`, `contextWindow`, `maxTokens`, and `input`) immediately on `model_select`, `/router thinking`, and `/router status` so dynamic catalog updates (such as Pi `1.10.0` `llama.cpp` models loaded via `/llama` or finishing background startup discovery) take effect before the next turn and before `pi.setThinkingLevel()` clamps against the virtual model.
- Prevented `/router thinking` from mutating Pi's active thinking level when the router is disabled or a non-router physical model is selected.
- Prevented `clampThinkingLevel` from clamping a non-`'off'` request (such as `'minimal'`) down to `'off'` when `supported` explicitly includes `'off'` alongside reasoning levels, and rejected non-finite `phaseBias` values (`NaN` / `Infinity`) in `normalizeConfig`.

## [0.5.11] - 2026-12-11

### Changed

- Updated peer-tested Pi packages to `1.9.1`.
- Adopted Pi `1.9.1`'s `<model>` system prompt section via a `context_with_system` handler that replaces Pi's virtual `router/<profile>` model identity with the routed physical model's real `name`, `id`, and `provider` (ensuring models like Qwen4 35B A3B reason reliably while preserving prompt caches across continuations, virtual profile switches, and physical-to-router switches onto the same physical model).

### Fixed

- Fell back to configured tier/alias `reasoning` metadata when `modelRegistry` is bound but a tier model has not loaded into the catalog yet (e.g., local `llama.cpp` models at startup), inherited `reasoning: false` from model aliases cleanly without injecting default `'medium'` into `resolvedThinkingLevels`, and prevented virtual model `thinkingLevels` from being prematurely locked to `['off']`.
- Added component-cost summation fallback (`input + output + cacheRead + cacheWrite`) in `extractUncountedMessageCost` when legacy usage entries omit `cost.total` (matching Pi `1.9.1`'s usage accounting) while continuing to honor explicit `cost.total === 0`.
- Cleared stale `inFlightModel` / `inFlightModelRef` state at the start of non-`direct` routing attempts (so aborted or failing routes never leak stale state), rejected non-finite numeric config values (`Infinity` / `NaN`), and avoided overwriting `lastNonRouterModel` when `switchToRouterProfile` fails to switch models.

## [0.5.10] - 2026-12-10

### Changed

- Updated peer-tested Pi packages to `1.9.0` (including full compatibility with Pi `1.9.0`'s `google-ai-ultra` / `google-interactions` provider and `LLAMA_BASE_URL` startup model discovery) and `oxfmt` to `^0.82.0`.
- Adopted Pi `1.9.0`'s cross-provider `Model.rank` ordering in `"classifierModel": "auto"` so primary classifiers (`rank: 0` / unset) consistently outrank demoted entries (such as `llama.cpp` `hf cache` duplicates and `draft for <preset>` models) for text, vision, and cross-provider fallback selection.

### Fixed

- Scoped unsupported thinking-level warnings in `/router thinking <tier> <level>` strictly to the targeted tier instead of warning about unrelated tiers in the profile (e.g., models with `thinkingLevelMap.off: null` when setting `/router thinking low off`).
- Checked model availability and credentials when evaluating vision-capable tiers and candidates, preserved fallback chains when no vision model is available across tiers, reported accurate unavailability fallback reasons, and preferred lower vision-capable tiers over re-escalating to `high` when `maxSessionBudget` is exceeded.
- Reported the true maximum `contextWindow` and `maxTokens` across configured tiers on registered virtual models instead of inflating small-context profiles (such as local `llama.cpp` setups) to `128K` / `16K` defaults.
- Prevented `direct` background routing requests from persisting `router-state` entries, isolated persisted and restored `thinkingByProfile` / `debugHistory` snapshots from subsequent in-place mutations (keeping `/tree` branch history intact), synced restored thinking levels strictly from the active profile's decision and active `thinkingByProfile` override during `session_start` / `/tree` restore, and flushed trailing router usage before disabling the router via `/router disable`.

## [0.5.9] - 2026-12-03

### Added

- Recorded native and chat-LLM classifier token usage and cost via Pi `1.8.0`'s `pi.appendUsage()` (`kind: "router-classifier"`), keeping Pi's footer totals and `/session` per-model breakdown in sync while preventing double-counting in `maxSessionBudget`.

### Changed

- Updated peer-tested Pi packages to `1.8.0` and `oxfmt` to `^0.81.0`, adopted `ClassifierOptions.sessionId` across native decision providers (including Pi `1.8.0`'s OpenCode Zen/Go and Baseten vision-capable decision models), and preferred vision-capable cross-provider fallbacks for `"classifierModel": "auto"` when images are attached.
- Lazily evaluated transcript heuristics in `decideRouting` so pinned turns, custom rules, and early keyword matches skip unnecessary conversation scans.

### Fixed

- Counted billed classifier attempts even when classification errors fall back to heuristics or chat-LLM responses fail to parse, immediately enforced `maxSessionBudget` if classifier spend crosses the threshold on the same turn, and guarded mid-stream chat-LLM classifier aborts.
- Synced trailing branch `UsageEntry` records (e.g., Pi `1.8.0` subagent `pi.appendUsage()` and `cache_warm` entries) on continuations and before `router-state` snapshots/model switches so out-of-turn usage enforces `maxSessionBudget`, is never buried behind snapshots, and never leaks non-router spend across switches.
- Attributed freshly generated `/tree` `branch_summary` usage (including root-level summaries created before any prior `router-state` snapshot) strictly by whether the active model was a router profile, and guarded usage cost totals against non-finite values.
- Kept just-failed models strictly behind cooled-down fallbacks during non-recovery retries, reported accurate intra-tier vision fallback reasoning, and isolated fallback model `resolveThinkingLevels` from the primary tier's thinking-level map.
- Suppressed delayed `thinking_level_select` echoes across internal and external model switches, fixed `/router thinking` tier-scoped completions and `auto` default reset sync, guarded `/router <profile>` notifications on switch failure, and returned usage errors for invalid `/router widget` / `/router debug` modes.

## [0.5.8] - 2026-11-27

### Added

- Interactive `ctx.ui.select()` tier picker (`blockedKind: 'question'`) when running `/router fix` without arguments in UI-capable sessions.
- Vision-aware candidate selection and cross-provider fallback for `"classifierModel": "auto"` across configured native decision providers (including built-in Radius `pi-decision` classifiers in Pi `1.7.0`).

### Changed

- Updated peer-tested Pi packages to `1.7.0` and documented `--agent-dir` / `PI_CODING_AGENT_DIR` global configuration resolution.
- Optimized heuristic routing hot paths and stabilized continuation state reasoning across fallback chains to avoid nested `(Original: ...)` growth and redundant session state entries.

### Fixed

- Preserved in-flight physical model cooldown tracking (`inFlightModelRef`) across `direct` summarization requests and Pi's pre-request threshold auto-compaction inside `prepareRequest`, and cleared stale in-flight state on `agent_end`.
- Prevented multi-turn session budget double-counting when projected messages are shallow-cloned by `context_edit`, `blockImages`, or `context` hooks.
- Respected `context_edit` omissions (`replacement: null`) and non-omitted error assistant boundaries when resolving authoritative user prompts on `sessionManager.getBranch()`.
- Guarded async classifier routing against mid-flight Escape/abort signals so cancelled turns do not auto-pin first-turn heuristic fallback decisions or mutate router state, rejected non-`router` virtual targets (`api === 'pi-virtual'`) in fallback chains, and preserved colons in chat-LLM classifier `Reasoning:` lines.

## [0.5.7] - 2026-11-27

### Added

- Rate-limit cooldown tracking via Pi `1.6.1`'s `after_provider_response` hook (reading HTTP `429` / `503` / `529` status and `Retry-After` / `retry-after-ms` headers across providers) to automatically route around cooling-down models and surface active cooldowns in `/router status` and the status widget.
- Interactive `ctx.ui.select()` pickers (with Pi `1.6.1`'s `blockedKind: 'question'` program status) when running `/router profile` or `/router pin` without arguments in UI-capable sessions.
- Support and documentation for Pi `1.6.1`'s new native decision models (`github-copilot/gpt-6-luna-decisions` with image input and Radius `pi-decision` models with `sessionId` correlation), plus `disableContinuation: true` on chat-LLM classifier calls to avoid mutating Anthropic message threads.

### Changed

- Preserved the active primary model on post-compaction context-overflow and truncated-length recovery retries (`isContextOverflow` / `stopReason === 'length'`) when the compacted conversation fits, rotating to larger-context fallbacks only when the request still exceeds the model's context window.
- Resolved projected user prompts and attached images across `ctx.sessionManager.getBranch()` (preserving `context_edit` / `context` redactions while skipping trailing `custom_message` / `!bash` injections and synthetic compaction/branch summary wrappers) so extension-injected context does not skew heuristic or classifier routing.
- Dynamically resolved virtual model `input` modalities (`['text']` vs `['text', 'image']`) from configured tier and fallback models, and added downward vision-tier fallback when higher tiers are text-only.
- Updated peer-tested Pi packages to `1.6.1`, `oxfmt` to `^0.80.0`, and `vitest` to `^5.1.2`.

## [0.5.6] - 2026-11-22

### Changed

- Omitted `off` from registered virtual model `thinkingLevels` when all configured tiers in a profile explicitly disallow `off` (such as `openai/gpt-6.2-astra` and `openai/gpt-6.2-sol` added in Pi `1.6.0`).
- Deduplicated session state snapshotting, usage cost accounting, and unsupported thinking-level warning helpers across router modules.
- Updated example configurations in `model-router.example.json` and `README.md` to current Pi `1.6.0` catalog models and `/llama` default port details.
- Updated peer-tested Pi packages to `1.6.0`, `oxfmt` to `^0.79.0`, and `vitest` to `^5.1.1`.

### Fixed

- Re-tallied post-snapshot branch costs cleanly and cleared snapshot deduplication state during in-session `/tree` navigation (`restoreStateFromSession`).
- Hardened virtual router state comparison and persisted state snapshotting against partial or nullish `lastDecision` entries.

## [0.5.5] - 2026-11-11

### Added

- Support and documentation for GitHub Copilot's native classifier model (`github-copilot/microsoft-decision-1`, added in Pi `1.5.1`).
- Session budget cost accounting for `compaction`, `branch_summary`, and out-of-turn `usage` session entries (aligning `maxSessionBudget` with Pi's session cost totals), while preventing non-router turns/compactions from leaking into router spend.
- Package `CHANGELOG.md` for Pi `1.5.0`+ Extension Updates notifications on `pi update --extensions`.

### Changed

- Avoided appending redundant `pi.virtual-model-state` session entries when a routed request preserves the existing virtual router state (such as consecutive tool-result continuations or unchanged pinned turns).
- Updated development and peer-tested Pi packages to `1.5.2`, `oxfmt` to `^0.78.0`, and `vitest` to `^5.1.0`.

## [0.5.4] - 2026-10-26

### Added

- `autoPinFirstTurnDecision` configuration option to automatically pin the active profile to the tier selected on the first turn of a conversation (`#28`).

### Fixed

- Preserved working fallback models across same-tier user turns and rotated consecutive retry candidates cleanly (`#28`).
- Kept Pi's thinking level display synchronized during routing without triggering self-echo thinking overrides (`#29`).

## [0.5.3] - 2026-10-26

### Changed

- Simplified virtual model and classifier integration for Pi `1.4.0` native `registerVirtualModel` and `classify` APIs.
- Deduplicated persisted state snapshots, model lookups, thinking overrides, and cost formatting.

## [0.5.2] - 2026-10-19

### Changed

- Migrated to Pi's native virtual models (`pi.registerVirtualModel` / `pi.unregisterVirtualModel`) and native classifier models (`ctx.modelRegistry.classify`).
- Improved thinking level clamping and dynamic model registry capability resolution.

## [0.5.1] - 2026-10-14

### Fixed

- Ignored `thinking_level_select` events emitted during internal model switches (`#27`).
- Accepted headers-only authentication and merged custom headers from `models.json` for routed models (`#23`, `#26`).
- Refreshed virtual model capabilities on `turn_start` for dynamically registered local models such as `/llama` (`#24`).
- Delegated to custom provider `streamSimple` handlers when available (`#19`, `#21`).

## [0.5.0] - 2026-10-14

### Added

- Resolved supported thinking levels dynamically from Pi's runtime `modelRegistry` (including `max`).
