# pi-model-router

Smart per-turn model router extension for the [pi-coding-agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) that optimizes your AI budget and usage limits without sacrificing quality by dynamically routing each turn to the optimal LLM tier. It automatically selects between high, medium, and low-tier models based on task intent, session budget, context size, and custom rules — complete with automatic fallbacks and phase awareness.

## What it does

- **Native Virtual Models**: Registers each profile as a Pi [virtual model](https://pi.dev/docs/latest/virtual-models) (`router/<profile>`). Selection stays on the virtual model while each assistant message records the real physical model, preserving replay safety, native footer display, per-model `/session` & `/export` cost tracking, automatic pre-request compaction when routing to smaller-context models, and accurate Pi `1.9.1+` `<model>` system prompt identity (via `context_with_system`) for the routed physical model.
- **Per-Turn, Steering & Cache-Aware Routing**: Intelligently chooses between `high`, `medium`, and `low` tiers on new user turns, stays sticky across tool-result continuations and mid-run steering messages to preserve prompt caches and thinking signatures, avoids money-losing downgrades off warm prompt caches (dialing thinking effort down in-place when `supportsMidConvoEffort` allows cache-safe effort changes, and tracking Pi `cache_warm` refreshes), escalates one tier up after unresolved lower-tier tool failures or user corrections, routes background `direct` requests (like compaction summaries) cleanly, and steps through fallback chains on retries.
- **Task-Aware Heuristics**: Detects planning vs. implementation vs. lightweight tasks using keyword analysis, word count, tool-error signals, and conversation history.
- **Advanced Controls**: Includes built-in support for:
  - **Native Classifier & LLM Intent Classification**: Supports Pi's native [decision models](https://pi.dev/docs/latest/models#use-decision-models) (`"auto"`, TypeSafe Jev, Radius decision models, GitHub Copilot `gpt-6-luna-decisions` & `microsoft-decision-1`, OpenCode Zen/Go `jev-1.14` / `jev-1.16` / `gemini-decision-1` / `gemini-decision-2` / `gpt-6-luna-decision`, Baseten decision models, Cloudflare Clef / Clef 2 / Clef Omni, OpenAI GPT-6 Luna, OpenRouter System One classifiers, custom Pi `1.11.0+` `models.json` `"type": "classifier"` models — with per-model image limit awareness — and `llama.cpp` decision/logprob classifiers) with probability-aware phase bias, as well as standard chat LLMs. Classifier token usage and cost are recorded via Pi's `pi.appendUsage()` API so they appear in Pi's footer, `/session` breakdown, and `/export` headers.
  - **Custom Rules**: Define keyword-based tier overrides for specific patterns (e.g., `deploy` → `high`).
  - **Cost Budgeting**: Set a session spend limit across assistant turns, classifier calls, tool usage, compaction, and branch summaries; high tier downgrades to medium once exceeded.
  - **Rate-Limit, Strict-Tool & Overflow-Aware Fallback Chains**: Automatically tracks provider `429` / `503` / `529` `Retry-After` cooldowns via Pi's `after_provider_response` hook to route around rate-limited models, preserves primary models across Pi's post-compaction context-overflow retries and Claude 5.6+ `schema_enforcement_failed` strict-tool fallback retries, and rotates through fallback chains on provider failures.
- **Phase Memory**: Biased stickiness (including warm-cache classifier hysteresis) to keep you in the same tier during multi-turn planning or implementation work.
- **Thinking Control**: Full control over reasoning/thinking levels per tier and profile. Changing pi's thinking level (e.g. via `shift+tab`) automatically applies as an all-tier override for the active router profile.
- **Persistent State**: Pins, thinking overrides, costs, and debug history are remembered across agent restarts and conversation branches while respecting Pi's active session model.

## Installation

### As a user

Install from npm:

```bash
pi install npm:@yeliu84/pi-model-router
```

### For development

Clone this repo and install from source:

```bash
pi install .
```

Or load directly for one run:

```bash
pi -e ./extensions/index.ts
```

## Configuration

Copy the example config to one of:

- `~/.pi/agent/model-router.json` (Global — respects `--agent-dir` and `PI_CODING_AGENT_DIR`)
- `.pi/model-router.json` (Project-specific)

### Basic Config Shape

```json
{
  "$schema": "https://raw.githubusercontent.com/yeliu84/pi-model-router/main/model-router.schema.json",
  "classifierModel": "auto",
  "maxSessionBudget": 1.0,
  "profiles": {
    "auto": {
      "high": { "model": "openai/gpt-6.3-astra", "thinking": "high" },
      "medium": { "model": "openai/gpt-6.2-sol", "thinking": "medium" },
      "low": { "model": "openai/gpt-6-luna", "thinking": "low" }
    }
  }
}
```

### Configuration Fields

| Field                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`                  | (Optional) JSON Schema URL for editor autocompletion and validation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `autoPinFirstTurnDecision` | (Optional) Automatically pin the active profile to the tier selected on the first turn of a conversation (`default: false`). Run `/router pin auto` at any time to unpin and return to dynamic per-turn routing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `classifierModel`          | (Optional) Model used to categorize intent. Supports `"auto"` (uses available Pi native decision models — sorting by Pi `1.9.0+`'s cross-provider `Model.rank` so primary classifiers outrank demoted `llama.cpp` cache/draft entries, and preferring vision-capable classifiers and vision-capable cross-provider fallbacks honoring per-model `inputLimits.images.maxPerRequest` / `maxPerMessage` when images are attached — including Jev, Radius, GitHub Copilot `gpt-6-luna-decisions` / `microsoft-decision-1`, OpenCode Zen/Go, Baseten, Clef / Clef 2, OpenAI GPT-6 Luna, OpenRouter System One, custom Pi `1.11.0+` `models.json` `"type": "classifier"` entries, or `llama.cpp`), a native classifier ID (e.g. `"typesafe/jev-latest"` or `"opencode-go/jev-1.16"`), a chat LLM, or a model alias. Omit for local heuristics. |
| `maxSessionBudget`         | (Optional) USD budget for the session. Forces `medium` tier once exceeded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `phaseBias`                | (0.0 - 1.0) Stickiness of the current phase. Higher = more stable. Default `0.5`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `rules`                    | List of custom keyword rules (e.g. `{ "matches": "deploy", "tier": "high" }`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `models`                   | (Optional) Map of model aliases to definitions with `model`, `contextWindow`, `maxTokens`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `profiles`                 | Map of profile definitions, each containing optional `high`, `medium`, and `low` tiers (at least one required). Tier models can reference aliases from `models`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Local & Custom Models (`llama.cpp`, Ollama, LM Studio)

#### 1. Using Pi's built-in `/llama` integration

If you connect a running `llama-server` instance in Pi via `/llama` or `LLAMA_BASE_URL` (defaulting to `http://127.0.0.1:9931` in Pi `1.6.0`+; Pi `1.8.0`+ discovers unloaded models from the Hugging Face cache and `--models-dir` with their trained `context_length` when router autoloading is enabled, Pi `1.9.0`+ populates `LLAMA_BASE_URL` models at startup and ranks loaded models/presets above `hf cache` duplicates and draft models, and Pi `1.10.0`+ reads per-model thinking effort levels from `chat_template_caps.reasoning_effort_levels` across loaded, sleeping, and previously loaded models), Pi registers its models under the `llama.cpp` provider. Reference them in `model-router.json` as `"llama.cpp/<model-id>"` (model IDs containing slashes, such as HuggingFace repo names, are supported):

```json
{
  "profiles": {
    "local": {
      "high": { "model": "anthropic/claude-opus-5-6" },
      "medium": { "model": "llama.cpp/Qwen3.5-27B-Q4_K_M.gguf" },
      "low": { "model": "llama.cpp/Qwen/Qwen3-Coder-Next-GGUF" }
    }
  }
}
```

#### 2. Defining local servers in `~/.pi/agent/models.json`

If you configure a custom OpenAI-compatible local provider in `~/.pi/agent/models.json` (e.g., `llama-server`, Ollama, or LM Studio), include a non-empty placeholder `"apiKey"` (such as `"local"`) in the provider entry so Pi's model registry resolves authentication for routed requests (Pi `1.11.0`+ also lets `models.json` providers declare `"type": "classifier"` decision models alongside chat models, even sharing the same model `id`):

```json
{
  "providers": {
    "llama-local": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [
        {
          "id": "qwen3-coder",
          "name": "Qwen3 Coder (Local)",
          "contextWindow": 65536,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

Then reference `"llama-local/qwen3-coder"` in your `model-router.json` tiers or `models` aliases.

## Commands

| Command                           | Description                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `/router`                         | Show detailed status, current profile, spend, and settings.                                                        |
| `/router status`                  | Alias for `/router` (show current status).                                                                         |
| `/router profile [name]`          | Switch to a profile or open an interactive picker when omitted (enables router if off).                            |
| `/router pin [t\|a]`              | Pin a tier (`high`/`medium`/`low`/`auto`) for the active profile, or open an interactive picker when omitted.      |
| `/router fix [tier]`              | Correct the _last_ decision and pin that tier for the current profile, or open an interactive picker when omitted. |
| `/router thinking <level>`        | Override thinking level for all tiers (e.g. `/router thinking max`). Not all tier models may support every level.  |
| `/router thinking <tier> <level>` | Override thinking level for a specific tier (e.g. `/router thinking low off`).                                     |
| `/router disable`                 | Disable the router and switch back to the last non-router model.                                                   |
| `/router widget <on\|off>`        | Toggle the persistent state widget (supports `toggle`).                                                            |
| `/router debug <on\|off>`         | Toggle turn-by-turn routing notifications (supports `toggle`, `clear`, `show`).                                    |
| `/router reload`                  | Hot-reload the configuration JSON.                                                                                 |
| `/router help`                    | Show usage help for all subcommands.                                                                               |

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md): Deep dive into the routing logic and modular design.
- [Sample Configuration](model-router.example.json): Diverse profile examples (`auto`, `cheap`, `deep`, `anthropic`).
