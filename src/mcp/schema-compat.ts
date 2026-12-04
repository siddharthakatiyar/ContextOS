/**
 * Experimental: per-provider function-calling schema compatibility for the MCP tool catalog.
 *
 * `checkTool` / `checkCatalog` validate tool definitions against the documented subset of JSON
 * Schema each provider accepts (rules and sources: docs/TOOL_SCHEMA_COMPATIBILITY.md).
 * `flattenSchema` produces an opt-in "flat" variant. It NARROWS unions (keeps one branch) but
 * RELAXES constraint keywords it cannot express (value-schema `additionalProperties`,
 * `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `format`, `propertyNames`,
 * `patternProperties`, `allOf`, `not`, `if`/`then`/`else`), so it is neither a subset nor a
 * superset of the real schema. The server still validates the real schema: a call that is valid
 * against the flat variant can be rejected at runtime with a normal validation error. The MCP
 * server's own output is never changed by this module.
 */

export const PROVIDER_IDS = [
  'anthropic',
  'anthropic-strict',
  'openai',
  'openai-strict',
  'gemini',
  'deepseek',
  'xai'
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ToolLike {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface Violation {
  provider: ProviderId;
  tool: string;
  /** JSON-pointer-like location inside inputSchema; empty for tool-level or request-level rules. */
  path: string;
  rule: string;
  message: string;
}

interface Profile {
  label: string;
  docs: string[];
  /** Tool name constraint, when documented. */
  namePattern?: RegExp;
  /** Keywords the API is documented to reject. */
  unsupported: ReadonlySet<string>;
  /** When set, any keyword outside this set is flagged (OpenAPI-subset providers). */
  allowedOnly?: ReadonlySet<string>;
  /** `type: [..]` arrays are rejected. */
  rejectTypeArrays?: boolean;
  /** Non-root `object` schemas must have non-empty `properties` (Gemini). */
  objectNeedsProperties?: boolean;
  /** Strict mode: every object must have `additionalProperties: false`. */
  closedObjects?: boolean;
  /** Strict mode: every declared property must be listed in `required`. */
  allRequired?: boolean;
  /** Root schema must not be anyOf/oneOf. */
  rootNoUnion?: boolean;
  /** `anyOf` next to `type`/`properties` is rejected. */
  anyOfAloneOnly?: boolean;
  /** `minItems` may only be 0 or 1. */
  minItemsZeroOrOne?: boolean;
  maxDepth?: number;
  maxProperties?: number;
  /** Request-level limits across all tools sent together. */
  requestLimits?: { tools?: number; optionalParams?: number; unionParams?: number };
}

const set = (...k: string[]): ReadonlySet<string> => new Set(k);

export const PROFILES: Record<ProviderId, Profile> = {
  anthropic: {
    label: 'Anthropic (non-strict tool use)',
    docs: ['https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use'],
    namePattern: /^[a-zA-Z0-9_-]{1,128}$/,
    unsupported: set()
  },
  'anthropic-strict': {
    label: 'Anthropic (strict: true)',
    docs: [
      'https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use',
      'https://platform.claude.com/docs/en/build-with-claude/structured-outputs'
    ],
    namePattern: /^[a-zA-Z0-9_-]{1,128}$/,
    unsupported: set(
      'oneOf',
      'not',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'multipleOf',
      'minLength',
      'maxLength',
      'maxItems',
      'propertyNames',
      'patternProperties'
    ),
    closedObjects: true,
    anyOfAloneOnly: true,
    minItemsZeroOrOne: true,
    requestLimits: { tools: 20, optionalParams: 24, unionParams: 16 }
  },
  openai: {
    label: 'OpenAI (non-strict function calling)',
    docs: ['https://developers.openai.com/api/docs/guides/function-calling'],
    namePattern: /^[a-zA-Z0-9_-]{1,64}$/,
    unsupported: set()
  },
  'openai-strict': {
    label: 'OpenAI (strict: true)',
    docs: [
      'https://developers.openai.com/api/docs/guides/function-calling',
      'https://developers.openai.com/api/docs/guides/structured-outputs'
    ],
    namePattern: /^[a-zA-Z0-9_-]{1,64}$/,
    unsupported: set(
      'allOf',
      'oneOf',
      'not',
      'if',
      'then',
      'else',
      'dependentRequired',
      'dependentSchemas',
      'propertyNames',
      'patternProperties'
    ),
    closedObjects: true,
    allRequired: true,
    rootNoUnion: true,
    maxDepth: 10,
    maxProperties: 5000
  },
  gemini: {
    label: 'Google Gemini (function declarations, OpenAPI subset)',
    docs: [
      'https://ai.google.dev/gemini-api/docs/function-calling',
      'https://ai.google.dev/api/caching#Schema'
    ],
    unsupported: set(),
    allowedOnly: set(
      'type',
      'format',
      'title',
      'description',
      'nullable',
      'enum',
      'items',
      'properties',
      'required',
      'minimum',
      'maximum',
      'minLength',
      'maxLength',
      'pattern',
      'minItems',
      'maxItems',
      'minProperties',
      'maxProperties',
      'anyOf',
      'default',
      'example',
      'propertyOrdering'
    ),
    rejectTypeArrays: true,
    objectNeedsProperties: true
  },
  deepseek: {
    label: 'DeepSeek (strict mode, beta)',
    docs: ['https://api-docs.deepseek.com/guides/tool_calls'],
    unsupported: set(
      'allOf',
      'oneOf',
      'not',
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
      'propertyNames',
      'patternProperties'
    ),
    closedObjects: true,
    allRequired: true
  },
  xai: {
    label: 'xAI (Grok)',
    docs: [
      'https://docs.x.ai/docs/guides/function-calling',
      'https://docs.x.ai/docs/guides/structured-outputs'
    ],
    unsupported: set()
  }
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const SCHEMA_CHILD_KEYS = ['items', 'additionalProperties', 'propertyNames', 'not'] as const;
const SCHEMA_ARRAY_KEYS = ['anyOf', 'oneOf', 'allOf'] as const;

/** Visit every schema node with its path. */
function walkSchema(node: unknown, path: string, visit: (n: Json, p: string) => void): void {
  if (!isObj(node)) return;
  visit(node, path);
  if (isObj(node.properties))
    for (const [k, v] of Object.entries(node.properties))
      walkSchema(v, `${path}/properties/${k}`, visit);
  for (const key of SCHEMA_CHILD_KEYS) walkSchema(node[key], `${path}/${key}`, visit);
  for (const key of SCHEMA_ARRAY_KEYS)
    if (Array.isArray(node[key]))
      (node[key] as unknown[]).forEach((b, i) => walkSchema(b, `${path}/${key}/${i}`, visit));
  for (const key of ['$defs', 'definitions'])
    if (isObj(node[key]))
      for (const [k, v] of Object.entries(node[key] as Json))
        walkSchema(v, `${path}/${key}/${k}`, visit);
}

const typeOf = (n: Json): string[] =>
  Array.isArray(n.type) ? (n.type as string[]) : typeof n.type === 'string' ? [n.type] : [];

/** Validate one tool against one provider profile. */
export function checkTool(tool: ToolLike, provider: ProviderId): Violation[] {
  const p = PROFILES[provider];
  const out: Violation[] = [];
  const add = (path: string, rule: string, message: string) =>
    out.push({ provider, tool: tool.name, path, rule, message });
  const schema = tool.inputSchema;
  if (p.namePattern && !p.namePattern.test(tool.name))
    add('', 'name-pattern', `Tool name must match ${p.namePattern}.`);
  if (!isObj(schema) || !typeOf(schema).includes('object'))
    add('', 'root-not-object', 'The root of the parameters schema must be an object.');
  if (p.rootNoUnion && (schema.anyOf || schema.oneOf))
    add('', 'root-union', 'The root schema must not be anyOf/oneOf.');
  let properties = 0;
  let maxDepth = 0;
  walkSchema(schema, '', (n, path) => {
    const here = path || '/';
    for (const key of Object.keys(n)) {
      if (p.unsupported.has(key))
        add(here, `keyword:${key}`, `\`${key}\` is not supported by ${p.label}.`);
      else if (p.allowedOnly && !p.allowedOnly.has(key) && !['$ref', '$defs'].includes(key))
        add(here, `keyword:${key}`, `\`${key}\` is outside the schema subset of ${p.label}.`);
    }
    if (
      (n.$ref !== undefined || n.$defs !== undefined || n.definitions !== undefined) &&
      p.allowedOnly
    )
      add(here, 'keyword:$ref', `\`$ref\`/\`$defs\` are not part of the ${p.label} schema subset.`);
    if (
      p.objectNeedsProperties &&
      path !== '' &&
      typeOf(n).includes('object') &&
      !(isObj(n.properties) && Object.keys(n.properties).length > 0)
    )
      add(
        here,
        'object-needs-properties',
        'An object schema needs non-empty `properties` (Gemini: "properties: should be non-empty for OBJECT type").'
      );
    if (p.rejectTypeArrays && Array.isArray(n.type))
      add(here, 'type-array', 'Type arrays are not accepted; use a single type (and `nullable`).');
    const isObject = typeOf(n).includes('object') || isObj(n.properties);
    if (isObject && p.closedObjects && n.additionalProperties !== false)
      add(here, 'additional-properties', 'Every object needs `additionalProperties: false`.');
    if (isObject && p.allRequired && isObj(n.properties)) {
      const required = new Set(Array.isArray(n.required) ? (n.required as string[]) : []);
      for (const name of Object.keys(n.properties))
        if (!required.has(name))
          add(
            `${here}/properties/${name}`,
            'all-required',
            'Every property must be listed in `required`.'
          );
    }
    if (p.anyOfAloneOnly && n.anyOf && (n.type !== undefined || n.properties !== undefined))
      add(
        here,
        'anyof-beside-type',
        '`anyOf` may not share a schema object with `type`/`properties`.'
      );
    if (p.minItemsZeroOrOne && n.minItems !== undefined && n.minItems !== 0 && n.minItems !== 1)
      add(here, 'min-items', '`minItems` may only be 0 or 1.');
    if (isObj(n.properties)) properties += Object.keys(n.properties).length;
    maxDepth = Math.max(maxDepth, here.split('/properties/').length - 1);
  });
  if (p.maxProperties && properties > p.maxProperties)
    add('', 'max-properties', `At most ${p.maxProperties} properties are allowed.`);
  if (p.maxDepth && maxDepth + 1 > p.maxDepth)
    add('', 'max-depth', `At most ${p.maxDepth} levels of nesting are allowed.`);
  return out;
}

/** Counts used by request-level limits (tools sent together). */
export function requestStats(tools: ToolLike[]) {
  let optionalParams = 0;
  let unionParams = 0;
  for (const tool of tools) {
    walkSchema(tool.inputSchema, '', (n) => {
      if (isObj(n.properties)) {
        const required = new Set(Array.isArray(n.required) ? (n.required as string[]) : []);
        for (const [name, child] of Object.entries(n.properties)) {
          if (!required.has(name)) optionalParams++;
          if (isObj(child) && (Array.isArray(child.anyOf) || Array.isArray(child.type)))
            unionParams++;
        }
      }
    });
  }
  return { tools: tools.length, optionalParams, unionParams };
}

/** Validate a whole catalog (per-tool rules plus request-level limits). */
export function checkCatalog(tools: ToolLike[], provider: ProviderId): Violation[] {
  const out = tools.flatMap((t) => checkTool(t, provider));
  const limits = PROFILES[provider].requestLimits;
  if (limits) {
    const stats = requestStats(tools);
    for (const key of ['tools', 'optionalParams', 'unionParams'] as const) {
      const limit = limits[key];
      if (limit !== undefined && stats[key] > limit)
        out.push({
          provider,
          tool: '*',
          path: '',
          rule: `request-limit:${key}`,
          message: `${stats[key]} ${key} in one request exceeds the documented limit of ${limit}; send a subset.`
        });
    }
  }
  return out;
}

const SCALAR_ORDER = ['string', 'integer', 'number', 'boolean'];
const SAFE_INT = Number.MAX_SAFE_INTEGER;

function describeBranch(b: Json): string {
  const t = typeOf(b)[0] ?? 'value';
  return t === 'array'
    ? `array of ${isObj(b.items) ? (typeOf(b.items)[0] ?? 'value') : 'value'}`
    : t;
}

interface FlattenOptions {
  /** Omit optional object parameters that have no `properties` (free-form maps); see docs. */
  omitFreeFormObjects?: boolean;
}

function flatten(node: unknown, defs: Json, opts: FlattenOptions = {}): unknown {
  if (Array.isArray(node)) return node.map((x) => flatten(x, defs, opts));
  if (!isObj(node)) return node;
  let n: Json = { ...node };
  if (typeof n.$ref === 'string') {
    const target = n.$ref.replace(/^#\/(\$defs|definitions)\//, '');
    const rest = { ...n };
    delete rest.$ref;
    const resolved = isObj(defs[target]) ? (defs[target] as Json) : { type: 'object' };
    n = { ...resolved, ...rest };
    // Local refs are inlined one level at a time; a self-reference is cut to a plain object.
    delete n.$defs;
    delete n.definitions;
    defs = { ...defs, [target]: { type: 'object', description: 'Recursive reference omitted.' } };
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (!Array.isArray(n[key])) continue;
    const { [key]: branches, ...rest } = n;
    const live = (branches as unknown[])
      .map((b) => flatten(b, defs, opts))
      .filter((b): b is Json => isObj(b) && !(typeOf(b).length === 1 && typeOf(b)[0] === 'null'));
    if (live.length === 0) {
      n = rest;
    } else {
      const rank = (b: Json) => {
        const i = SCALAR_ORDER.indexOf(typeOf(b)[0] ?? '');
        return i === -1 ? SCALAR_ORDER.length : i;
      };
      const [pick, ...others] = [...live].sort((a, b) => rank(a) - rank(b));
      n = { ...pick, ...rest };
      if (others.length > 0) {
        const note = `Flat schema: only the ${describeBranch(pick)} form is described; the full tool also accepts ${others.map(describeBranch).join(', ')}.`;
        n.description = [typeof n.description === 'string' ? n.description : '', note]
          .filter(Boolean)
          .join(' ');
      }
    }
  }
  if (Array.isArray(n.type)) {
    const non = (n.type as string[]).filter((t) => t !== 'null');
    n.type = non[0] ?? 'string';
  }
  if (n.const !== undefined) {
    n.enum = [n.const];
    delete n.const;
  }
  for (const key of ['minimum', 'maximum'])
    if (n[key] === SAFE_INT || n[key] === -SAFE_INT) delete n[key];
  if (isObj(n.additionalProperties)) {
    const value = flatten(n.additionalProperties, defs, opts) as Json;
    if (!isObj(n.properties) || Object.keys(n.properties).length === 0) {
      const note = `Flat schema: an object whose keys are strings and whose values are ${describeBranch(value)}${typeof value.minimum === 'number' ? ` >= ${value.minimum}` : ''}.`;
      n.description = [typeof n.description === 'string' ? n.description : '', note]
        .filter(Boolean)
        .join(' ');
    }
  }
  for (const key of [
    '$schema',
    '$defs',
    'definitions',
    'additionalProperties',
    'propertyNames',
    'patternProperties',
    'format',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'allOf',
    'not',
    'if',
    'then',
    'else'
  ])
    delete n[key];
  if (isObj(n.properties)) {
    const required = new Set(Array.isArray(n.required) ? (n.required as string[]) : []);
    const kept: [string, unknown][] = [];
    const omitted: string[] = [];
    for (const [k, v] of Object.entries(n.properties)) {
      const f = flatten(v, defs, opts);
      if (
        opts.omitFreeFormObjects &&
        !required.has(k) &&
        isObj(f) &&
        typeOf(f).includes('object') &&
        !(isObj(f.properties) && Object.keys(f.properties).length > 0)
      )
        omitted.push(k);
      else kept.push([k, f]);
    }
    n.properties = Object.fromEntries(kept);
    if (omitted.length > 0) {
      const note = `Flat schema: the optional free-form object parameter(s) ${omitted.join(', ')} are not available in this variant.`;
      n.description = [typeof n.description === 'string' ? n.description : '', note]
        .filter(Boolean)
        .join(' ');
    }
  }
  if (n.items !== undefined) n.items = flatten(n.items, defs, opts);
  return n;
}

/**
 * Flat variant of an input schema: no unions, `additionalProperties`, `$ref`, `$schema` or formats.
 * Unions are narrowed (the simplest non-null branch is kept); unsupported constraint keywords are
 * dropped, which relaxes the schema; key-value objects become plain objects described in the
 * `description`. The server still validates the real schema, so a flat-valid call can be rejected
 * at runtime. Lossy by design; see docs/TOOL_SCHEMA_COMPATIBILITY.md.
 */
export function flattenSchema(schema: Json, opts: FlattenOptions = {}): Json {
  const defs = {
    ...(isObj(schema.$defs) ? schema.$defs : {}),
    ...(isObj(schema.definitions) ? schema.definitions : {})
  };
  return flatten(schema, defs, opts) as Json;
}

export function flattenTool<T extends ToolLike>(tool: T, opts: FlattenOptions = {}): T {
  return { ...tool, inputSchema: flattenSchema(tool.inputSchema, opts) };
}

/** Flatten options for a provider (Gemini rejects objects without `properties`). */
export const flattenOptionsFor = (provider: ProviderId): FlattenOptions => ({
  omitFreeFormObjects: provider === 'gemini'
});

export type WireFormat = 'anthropic' | 'openai' | 'gemini';
const WIRE: Record<ProviderId, WireFormat> = {
  anthropic: 'anthropic',
  'anthropic-strict': 'anthropic',
  openai: 'openai',
  'openai-strict': 'openai',
  gemini: 'gemini',
  deepseek: 'openai',
  xai: 'openai'
};

/** Wrap catalog tools in the provider's function-calling envelope. `flat` is opt-in. */
export function toProviderTools(
  tools: ToolLike[],
  provider: ProviderId,
  opts: { flat?: boolean } = {}
) {
  const ts = tools.map((t) => (opts.flat ? flattenTool(t, flattenOptionsFor(provider)) : t));
  const strict = provider.endsWith('-strict') || provider === 'deepseek';
  switch (WIRE[provider]) {
    case 'anthropic':
      return ts.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        input_schema: t.inputSchema,
        ...(strict ? { strict: true } : {})
      }));
    case 'gemini':
      return [
        {
          functionDeclarations: ts.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            parameters: t.inputSchema
          }))
        }
      ];
    default:
      return ts.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description ?? '',
          parameters: t.inputSchema,
          ...(strict ? { strict: true } : {})
        }
      }));
  }
}
