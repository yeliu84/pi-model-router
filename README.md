<div align="center">

# pi-model-router

**Spend less. Hit fewer rate limits. Keep frontier quality when it counts.**

A smart per-turn model router for [pi-coding-agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) that automatically matches every prompt to the right model tier.

[![npm version](https://img.shields.io/npm/v/@yeliu84/pi-model-router?style=flat-square&color=blue)](https://www.npmjs.com/package/@yeliu84/pi-model-router)
[![license](https://img.shields.io/npm/l/@yeliu84/pi-model-router?style=flat-square)](./LICENSE)

</div>

---

## Why pi-model-router?

Running your flagship model on every prompt burns through budgets and rate limits fast. Switching models by hand breaks your flow.

**pi-model-router** lives inside Pi as a virtual model (`router/auto`) and routes every turn behind the scenes:

| Tier       | Used for                                         | Result                                           |
| :--------- | :----------------------------------------------- | :----------------------------------------------- |
| **High**   | Architecture, planning, tricky debugging         | Maximum reasoning when it matters                |
| **Medium** | Feature implementation, multi-file edits, fixes  | Fast, capable default for daily coding           |
| **Low**    | Summaries, quick lookups, formatting, changelogs | Near-instant responses at a fraction of the cost |

### Key benefits

- **Lower cost, longer rate-limit runway** — Saves flagship tokens for hard turns and caps spend with an optional session budget.
- **Zero manual model juggling** — Stay on `router/auto` while Pi routes each turn based on intent, conversation phase, and your custom rules.
- **Cache-smart switching** — Stays sticky during tool loops and avoids downgrades that would blow away a warm prompt cache and cost _more_ than staying put.
- **Built-in resilience** — Escalates a tier when a smaller model gets stuck, tracks provider rate limits, and rotates through fallback models automatically.
- **Feels native to Pi** — Works seamlessly with Pi's footer, `/session` & `/export` cost breakdowns, `shift+tab` thinking controls, and conversation branches.

---

## Quick Start

### 1. Install

```bash
pi install npm:@yeliu84/pi-model-router
```

### 2. Create a config

Save a config file at `~/.pi/agent/model-router.json` (global) or `.pi/model-router.json` (per-project):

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

> **Tip:** Start from [`model-router.example.json`](./model-router.example.json) for ready-made profiles (`auto`, `cheap`, `deep`, `anthropic`), model aliases, fallback chains, and keyword rules.

### 3. Activate and code

Select `router/auto` via `/model` in Pi, or run:

```text
/router profile auto
```

That's it. Keep coding as usual — Pi's footer shows both your active profile and the physical model serving each turn.

---

## Everyday Usage

Control routing on the fly without leaving your session:

| Command                                | What it does                                                               |
| :------------------------------------- | :------------------------------------------------------------------------- |
| `/router`                              | Show current profile, active pin, session spend, and settings              |
| `/router profile [name]`               | Switch profiles (opens a picker if omitted)                                |
| `/router pin [tier\|auto]`             | Lock to `high`, `medium`, or `low` — or `auto` to resume dynamic routing   |
| `/router fix [tier]`                   | Correct the last routing decision and pin that tier                        |
| `/router thinking [tier] <level>`      | Override thinking effort globally or for one tier (`shift+tab` also works) |
| `/router widget <on\|off>`             | Toggle the persistent router status widget                                 |
| `/router debug <on\|off\|show\|clear>` | Inspect turn-by-turn routing decisions and reasons                         |
| `/router reload`                       | Hot-reload `model-router.json` without restarting Pi                       |
| `/router disable`                      | Pause the router and return to your last standard model                    |

---

## Tailoring Your Setup

### Config options at a glance

| Field                      | Default    | What it controls                                                                                                                       |
| :------------------------- | :--------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| `profiles`                 | _required_ | Named profiles (`router/<name>`), each mapping `high`, `medium`, and `low` tiers to models, thinking levels, and optional `fallbacks`. |
| `classifierModel`          | heuristics | Intent classifier: `"auto"` (uses Pi's available decision models), a specific model ID, or omit for fast local heuristics.             |
| `maxSessionBudget`         | unlimited  | Session spend cap in USD; automatically downgrades `high` turns to `medium` once reached.                                              |
| `rules`                    | `[]`       | Keyword overrides, e.g. `{ "matches": ["deploy", "production"], "tier": "high" }`.                                                     |
| `phaseBias`                | `0.5`      | Stickiness (`0.0`–`1.0`) to stay on the current tier during multi-turn work.                                                           |
| `autoPinFirstTurnDecision` | `false`    | Pin the first turn's tier for the rest of the conversation (unpin anytime with `/router pin auto`).                                    |
| `models`                   | `{}`       | Reusable model aliases so profiles stay short and DRY.                                                                                 |

### Mixing in local models (`llama.cpp`, Ollama, LM Studio)

<details>
<summary>Use local models for <code>medium</code> or <code>low</code> tiers</summary>

**With Pi's `/llama` integration:** reference any connected `llama.cpp` model directly by ID:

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

**With Ollama, LM Studio, or another OpenAI-compatible server:** register the provider in `~/.pi/agent/models.json` (include a non-empty placeholder `"apiKey"` like `"local"`):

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

</details>

### Developing locally

<details>
<summary>Run from source</summary>

```bash
# Install from a local clone
pi install .

# Or load for a single session
pi -e ./extensions/index.ts
```

</details>

---

## Learn More

- **[Example Config](./model-router.example.json)** — Multi-profile setup with aliases, fallback chains, and rules.
- **[Architecture Guide](./docs/ARCHITECTURE.md)** — Deep dive into routing logic, classifiers, cache awareness, and Pi internals.
- **[Changelog](./CHANGELOG.md)** — Release history and updates.
