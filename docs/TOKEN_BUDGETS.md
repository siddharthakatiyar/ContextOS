# Per-model token budgets (experimental)

Token budgets (`get_context` `max_tokens`, `contextos query --max-tokens`) are counted with `gpt-tokenizer`. A caller can add a **model hint** so the budget is measured the way its model counts.

```jsonc
// get_context arguments
{ "prompt": "how does auth work", "max_tokens": 2000, "model": "claude-sonnet-4" }
```

```jsonc
// ~/.contextos/config.json or .contextos/config.json: default when no per-call hint is given
{ "tokenBudget": { "model": "gpt-4o" } }
```

A per-call `model` overrides `tokenBudget.model`. The CLI equivalent is `contextos query --model <name>`.

## How a hint is resolved

Matching is case-insensitive on the name after any `provider/` prefix.

| Hint                                                                     | Tokenizer               | Margin | Basis    |
| ------------------------------------------------------------------------ | ----------------------- | ------ | -------- |
| `gpt-4o`, `gpt-4.1`, `gpt-4.5`, `gpt-5*`, other `gpt-*`, `o1`/`o3`/`o4*` | `o200k_base`            | 1.00   | exact    |
| `gpt-4`, `gpt-4-*`, `gpt-3.5*`                                           | `cl100k_base`           | 1.00   | exact    |
| `claude-*`                                                               | `o200k_base` as a proxy | 1.25   | estimate |
| `gemini-*`                                                               | `o200k_base` as a proxy | 1.15   | estimate |
| `deepseek-*`                                                             | `o200k_base` as a proxy | 1.15   | estimate |
| `grok-*`                                                                 | `o200k_base` as a proxy | 1.15   | estimate |
| anything else, or no hint                                                | today's behaviour       | 1.00   | n/a      |

- **Exact** families are counted with the tokenizer that ships with `gpt-tokenizer`, so the packed output never exceeds `max_tokens` by that tokenizer's count.
- **Estimated** families have no local tokenizer. The packed output is sized so that `o200k_base` count × margin ≤ `max_tokens`. The margins are conservative values chosen so that the real count is expected to stay at or below the budget on source code and English prose; they are not measurements of those tokenizers, and text with many short identifiers or non-Latin scripts can exceed them. Leave headroom if you need a hard guarantee.
- The margin applies to everything counted against the budget, including the response envelope that `max_tokens` bounds (`structuredContent.tokens` reports the margin-adjusted figure).
- Nothing is downloaded, no network call is made, and no dependency is added.

## Determinism

Resolution is a pure function of the hint, so the same hint, query, index state and configuration give the same bytes ([DETERMINISM.md](DETERMINISM.md)). Different hints may pack differently on purpose.

## Tests

`tests/utils/token-model.test.ts` checks, on a fixed corpus, that exact families never exceed the budget by their own tokenizer and that, for estimated families, estimate × margin never exceeds the budget. `tests/mcp/deterministic-output.test.ts` checks `get_context` end to end.
