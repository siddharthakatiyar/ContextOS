# Tool-schema compatibility per provider (experimental)

ContextOS's MCP tools describe their inputs with JSON Schema (draft-07, generated into `tool-catalog.json`). MCP clients accept all of it. Provider function-calling APIs accept different subsets, so a harness that calls ContextOS tools through a provider API directly (not through an MCP client) can hit a 400 on schemas the MCP side accepts.

This page records the rules per provider, the checks ContextOS runs against its own catalog, and an opt-in **flat** variant. **The MCP server's output is unchanged**; nothing here runs unless you ask for it.

## Using it

```bash
# Print the catalog in a provider's function-calling format
contextos tools schema --provider openai
contextos tools schema --provider gemini --flat

# Validate against that provider's rules (exit 1 on violations)
contextos tools schema --provider gemini --check
contextos tools schema --provider gemini --flat --check

# Include the deprecated legacy tools
contextos tools schema --provider anthropic --legacy
```

Providers: `anthropic`, `anthropic-strict`, `openai`, `openai-strict`, `gemini`, `deepseek` (strict beta), `xai`. Output envelopes: Anthropic `{name, description, input_schema}`, OpenAI/DeepSeek/xAI `{type:"function", function:{name, description, parameters}}`, Gemini `[{functionDeclarations:[...]}]`. The same functions are exported from `src/mcp/schema-compat.ts` (`checkTool`, `checkCatalog`, `flattenSchema`, `toProviderTools`).

## What the catalog uses

`anyOf` (a string-or-array scope selector, `integer | null`), `additionalProperties` as a schema and `propertyNames` (the `expected_generations` and `ctx_maintain args` key-value objects), `$schema`, numeric `minimum`/`maximum`/`exclusiveMinimum`, `minLength`/`maxLength`, `maxItems`, `enum`, `default`, and optional properties. No `$ref`, `oneOf`, `allOf` or `format`.

## Results for the current catalog

| Provider                 | Raw catalog                                                                   | With `--flat`                                      |
| ------------------------ | ----------------------------------------------------------------------------- | -------------------------------------------------- |
| `anthropic` (non-strict) | passes                                                                        | passes                                             |
| `openai` (non-strict)    | passes                                                                        | passes                                             |
| `xai`                    | passes                                                                        | passes                                             |
| `gemini`                 | fails: `$schema`, `additionalProperties`, `propertyNames`, `exclusiveMinimum` | passes                                             |
| `anthropic-strict`       | fails: open objects, numeric and string bounds, `maxItems`, request limits    | still fails (bounds, open objects, request limits) |
| `openai-strict`          | fails: optional properties, open objects, `propertyNames`                     | still fails (optional properties, open objects)    |
| `deepseek` (strict beta) | fails: as OpenAI strict, plus `minLength`/`maxLength`/`maxItems`              | still fails                                        |

**Strict modes are validated, not generated.** They need every property required (OpenAI, DeepSeek), closed objects, and no key-value objects, which would change what the tools accept. Use non-strict function calling with the flat variant instead. Tools with key-value parameters (`ctx_link`, `ctx_remember`, `ctx_maintain`, `learn_fact`) cannot be expressed in strict mode at all.

## The flat variant

`--flat` (or `flattenSchema`) rewrites each input schema so it has no unions, `additionalProperties`, `propertyNames`, `$ref`/`$defs`, `$schema`, `format`, `const`, exclusive bounds or `multipleOf`. It **narrows** unions but **relaxes** constraint keywords it cannot express, so the flat schema is neither a subset nor a superset of the real one. The server always validates the real schema: a call that is valid against the flat variant can still be rejected at runtime with a normal validation error. Narrowed: unions. Relaxed (dropped): value-schema `additionalProperties`, `propertyNames`, `patternProperties`, `format`, `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `allOf`, `not`, `if`/`then`/`else`.

- `anyOf` / `oneOf`: `null` branches are dropped; if several branches remain, the simplest scalar branch is kept and the description says what the full tool also accepts (for example "also accepts array of string").
- Key-value objects (`additionalProperties: {...}`) become plain `{"type": "object"}` and the description states the key and value types. Gemini rejects an `object` without non-empty `properties` ("properties: should be non-empty for OBJECT type"), and `checkTool` flags it (`object-needs-properties`, non-root objects). For Gemini only, the flat variant therefore **omits optional free-form object parameters** (the parent description says which); omitting an optional parameter is always valid for the real tool. A _required_ free-form object cannot be expressed for Gemini and is reported as a violation; today that is only `ctx_link`'s `expected_generations`, so Gemini cannot use `ctx_link` as-is (leave it out of the Gemini tool list).
- Local `$ref`s are inlined; recursion is cut to a plain object.
- `±Number.MAX_SAFE_INTEGER` bounds (an artefact of integer schemas) are removed.

It is lossy by design: a model using the flat schema cannot send the array form of a scope selector. It is not the default anywhere.

## Rules per provider

Quotes are from the pages as read on 2026-12-05. Where a page did not state a rule, it is not enforced here.

### Anthropic

Source: [Define tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use), [Strict tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use), [Structured outputs, JSON Schema limitations](https://platform.claude.com/docs/en/build-with-claude/structured-outputs).

- Name: "Must match the regex `^[a-zA-Z0-9_-]{1,128}$`". `input_schema` is a JSON Schema object with root `type: "object"`.
- Non-strict: no keyword restrictions are documented.
- `strict: true`: supports `anyOf`, `allOf` (limited), `$ref`/`$defs`, `enum`/`const`, formats `date-time time date duration email hostname uri ipv4 ipv6 uuid`, `minItems` 0 or 1, and requires `additionalProperties: false`. Not supported: recursive schemas, `oneOf`, `not`, `anyOf` in the same object as `type`/`properties`, `minimum`/`maximum`/`multipleOf`, `minLength`/`maxLength`, other array constraints, `additionalProperties` other than `false`.
- Request limits for strict schemas: 20 strict tools, 24 optional parameters, 16 union-typed parameters (combined across the request).

### OpenAI

Source: [Function calling](https://developers.openai.com/api/docs/guides/function-calling), [Structured outputs, supported schemas](https://developers.openai.com/api/docs/guides/structured-outputs).

- Non-strict: no keyword restrictions are documented. The 64-character name limit is the commonly enforced one and is not stated on the pages read; it is checked here conservatively.
- `strict: true`: "`additionalProperties` must be set to `false` for each object"; "All fields in `properties` must be marked as `required`" (optional means a null union). Root must be an object and not `anyOf`. Supported: `anyOf`, `$ref`/`$defs`, `pattern`, selected `format`s, number bounds, `minItems`/`maxItems`. Not supported: `allOf`, `not`, `if`/`then`/`else`, `dependentRequired`/`dependentSchemas`. At most 5000 properties and 10 nesting levels. This check also treats `oneOf`, `propertyNames` and `patternProperties` as unsupported because they are not in the supported list.

### Google Gemini

Source: [Function calling](https://ai.google.dev/gemini-api/docs/function-calling) ("Only a subset of the OpenAPI schema is supported"), [Schema object](https://ai.google.dev/api/caching#Schema).

- The Schema object lists `type`, `format`, `title`, `description`, `nullable`, `enum`, `items`, `properties`, `required`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `minProperties`, `maxProperties`, `anyOf`, `propertyOrdering`. Anything outside that list is flagged. Type arrays are flagged; use `nullable`. An `object` without non-empty `properties` is flagged (Gemini answers "properties: should be non-empty for OBJECT type"); the root is exempt.
- Very large or deeply nested schemas may be rejected; the docs advise about 10-20 tools per request. Newer API surfaces accept full JSON Schema (`parametersJsonSchema`); this check targets the `parameters` Schema object.

### DeepSeek

Source: [Tool calls](https://api-docs.deepseek.com/guides/tool_calls) (the older `/guides/function_calling` URL returns 404).

- Strict mode is beta: use `base_url="https://api.deepseek.com/beta"` and set `strict: true` on every function. Non-strict calls have no documented schema restrictions.
- Strict: supported types `object string number integer boolean array enum anyOf`; "All properties of every `object` must be set as `required`, and the `additionalProperties` attribute ... must be set to `false`". `$ref`/`$def` supported. String `minLength`/`maxLength` and array `minItems`/`maxItems` are unsupported. This check also treats `allOf`, `oneOf`, `not`, `propertyNames` and `patternProperties` as unsupported because they are not in the supported list.

### xAI (Grok)

Source: [Function calling](https://docs.x.ai/docs/guides/function-calling), [Structured outputs](https://docs.x.ai/docs/guides/structured-outputs).

- Root must be an object or a union of objects, else a 400 naming the tool. Up to 1,000 tools per request.
- Keywords such as `anyOf`, `oneOf`, `allOf`, `$ref`/`$defs`, bounds, `pattern`, `additionalProperties`, `propertyNames` are enforced; `not`, `if/then/else`, `multipleOf`, `uniqueItems` are accepted but not enforced. Empty `enum`/`anyOf`, `items` as an array and recursive `$ref` through `definitions` are rejected. The catalog uses none of those, and the check here covers the root rule.

## Keeping it true

`tests/mcp/schema-compat.test.ts` runs every provider's rules against the generated catalog (standard and legacy). A new tool that breaks a rule the catalog already satisfies for `anthropic`, `openai` or `xai`, or for `gemini` after flattening (apart from `ctx_link`'s required map), fails the test. For the strict profiles it pins the rule kinds the catalog is known to hit, so a new kind of violation (for example a `oneOf`) fails. Provider rules change; re-read the sources above before changing a profile in `src/mcp/schema-compat.ts`.
