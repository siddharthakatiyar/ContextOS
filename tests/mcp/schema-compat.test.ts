import { describe, expect, it } from 'vitest';
import { workspaceToolCatalog } from '../../src/mcp/tool-catalog.js';
import {
  PROVIDER_IDS,
  checkCatalog,
  checkTool,
  flattenSchema,
  flattenOptionsFor,
  flattenTool,
  toProviderTools,
  type ProviderId,
  type ToolLike
} from '../../src/mcp/schema-compat.js';

const load = async (legacy: boolean) => (await workspaceToolCatalog(legacy)).tools as ToolLike[];

// Providers whose rules the raw catalog must satisfy as-is. A new tool that breaks one of these
// fails here; fix the tool's schema (or, for a deliberate exception, discuss it in review).
const RAW_CLEAN: ProviderId[] = ['anthropic', 'openai', 'xai'];
// Providers the flat variant must satisfy completely.
const FLAT_CLEAN: ProviderId[] = ['anthropic', 'openai', 'xai'];
// Strict modes are validated, not generated: they need every property required and closed objects,
// which no flat variant adds. The rule kinds the catalog is known to hit are pinned so that a new
// kind of violation (for example a `oneOf`) fails, while ordinary new tools do not.
const STRICT_KNOWN_RULES: Record<string, string[]> = {
  'anthropic-strict': [
    'additional-properties',
    'keyword:exclusiveMinimum',
    'keyword:maxItems',
    'keyword:maxLength',
    'keyword:maximum',
    'keyword:minLength',
    'keyword:minimum',
    'keyword:propertyNames',
    'request-limit:optionalParams',
    'request-limit:tools',
    'request-limit:unionParams'
  ],
  'openai-strict': ['additional-properties', 'all-required', 'keyword:propertyNames'],
  deepseek: [
    'additional-properties',
    'all-required',
    'keyword:maxItems',
    'keyword:maxLength',
    'keyword:minLength',
    'keyword:propertyNames'
  ]
};
const rules = (tools: ToolLike[], p: ProviderId) =>
  [...new Set(checkCatalog(tools, p).map((v) => v.rule))].sort();

describe.each([false, true])('tool-schema compatibility (legacy=%s)', (legacy) => {
  it.each(RAW_CLEAN)('raw catalog satisfies %s', async (provider) => {
    expect(checkCatalog(await load(legacy), provider)).toEqual([]);
  });

  it.each(FLAT_CLEAN)('flat catalog satisfies %s', async (provider) => {
    expect(
      checkCatalog(
        (await load(legacy)).map((t) => flattenTool(t, flattenOptionsFor(provider))),
        provider
      )
    ).toEqual([]);
  });

  it('flat catalog for gemini only reports the required free-form map of ctx_link', async () => {
    const flat = (await load(legacy)).map((t) => flattenTool(t, flattenOptionsFor('gemini')));
    expect(checkCatalog(flat, 'gemini').map((v) => `${v.tool}${v.path}:${v.rule}`)).toEqual([
      'ctx_link/properties/expected_generations:object-needs-properties'
    ]);
  });

  it.each(Object.keys(STRICT_KNOWN_RULES))(
    'strict profile %s hits only known rule kinds',
    async (p) => {
      const tools = await load(legacy);
      const known = new Set(STRICT_KNOWN_RULES[p]);
      const unexpected = rules(
        tools.map((t) => flattenTool(t)),
        p as ProviderId
      ).filter((r) => !known.has(r));
      expect(unexpected).toEqual([]);
      expect(rules(tools, p as ProviderId).filter((r) => !known.has(r))).toEqual([]);
    }
  );

  it('flat output has no unions, additionalProperties, $ref or formats', async () => {
    const text = JSON.stringify(
      (await load(legacy)).map((t) => flattenTool(t)).map((t) => t.inputSchema)
    );
    for (const banned of ['anyOf', 'oneOf', 'additionalProperties', '$ref', '$schema', '"format"'])
      expect(text).not.toContain(banned);
  });
});

describe('default catalog is untouched', () => {
  it('flattening copies instead of mutating the catalog', async () => {
    const tools = await load(true);
    const before = JSON.stringify(tools);
    tools.map((t) => flattenTool(t));
    toProviderTools(tools, 'gemini', { flat: true });
    expect(JSON.stringify(tools)).toBe(before);
    expect(before).toContain('additionalProperties');
  });
});

describe('rule detection', () => {
  const tool = (inputSchema: Record<string, unknown>, name = 'demo'): ToolLike => ({
    name,
    inputSchema
  });
  it('flags a bad tool name and a non-object root', () => {
    const v = checkTool(tool({ type: 'string' }, 'bad name!'), 'anthropic');
    expect(v.map((x) => x.rule).sort()).toEqual(['name-pattern', 'root-not-object']);
  });
  it('flags open objects and optional properties in strict modes', () => {
    const t = tool({ type: 'object', properties: { a: { type: 'string' } } });
    expect(
      checkTool(t, 'openai-strict')
        .map((x) => x.rule)
        .sort()
    ).toEqual(['additional-properties', 'all-required']);
    expect(checkTool(t, 'openai')).toEqual([]);
  });
  it('flags a union beside type for Anthropic strict and type arrays for Gemini', () => {
    const t = tool({
      type: 'object',
      properties: { a: { type: ['string', 'null'] }, b: { type: 'string', anyOf: [{}] } },
      additionalProperties: false
    });
    expect(checkTool(t, 'gemini').some((x) => x.rule === 'type-array')).toBe(true);
    expect(checkTool(t, 'anthropic-strict').some((x) => x.rule === 'anyof-beside-type')).toBe(true);
  });
  it('flags keywords DeepSeek rejects and request limits', () => {
    const t = tool({
      type: 'object',
      properties: { a: { type: 'string', minLength: 1 } },
      required: ['a'],
      additionalProperties: false
    });
    expect(checkTool(t, 'deepseek').map((x) => x.rule)).toEqual(['keyword:minLength']);
    const many = Array.from({ length: 21 }, (_, i) =>
      tool({ type: 'object', properties: {}, additionalProperties: false }, `t${i}`)
    );
    expect(checkCatalog(many, 'anthropic-strict').map((x) => x.rule)).toEqual([
      'request-limit:tools'
    ]);
  });
  it('knows every provider', () => {
    for (const p of PROVIDER_IDS) expect(checkTool(tool({ type: 'object' }), p)).toBeDefined();
  });
});

describe('flattenSchema', () => {
  it('narrows unions, drops nullability and describes key-value objects', () => {
    const flat = flattenSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        project: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        until: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
        gens: {
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { type: 'integer', minimum: 0 }
        },
        mail: { type: 'string', format: 'email' }
      },
      additionalProperties: false
    }) as { properties: Record<string, Record<string, unknown>> };
    expect(flat.properties.project.type).toBe('string');
    expect(String(flat.properties.project.description)).toContain('array of string');
    expect(flat.properties.until).toEqual({ type: 'integer', minimum: 0 });
    expect(flat.properties.gens.type).toBe('object');
    expect(String(flat.properties.gens.description)).toContain('values are integer >= 0');
    expect(flat.properties.mail).toEqual({ type: 'string' });
    expect(JSON.stringify(flat)).not.toContain('$schema');
  });
  it('flags empty objects for gemini and omits optional free-form maps in its flat variant', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        map: { type: 'object', additionalProperties: { type: 'integer' } }
      },
      additionalProperties: false
    };
    const t: ToolLike = { name: 'x', description: 'd', inputSchema: schema };
    expect(checkTool(t, 'gemini').some((v) => v.rule === 'object-needs-properties')).toBe(true);
    const flat = flattenTool(t, flattenOptionsFor('gemini'));
    expect(checkTool(flat, 'gemini')).toEqual([]);
    expect(Object.keys((flat.inputSchema as { properties: object }).properties)).toEqual(['a']);
    const req = flattenTool(
      { ...t, inputSchema: { ...schema, required: ['map'] } },
      flattenOptionsFor('gemini')
    );
    expect(checkTool(req, 'gemini').some((v) => v.rule === 'object-needs-properties')).toBe(true);
  });
  it('relaxes constraint keywords (documented), it does not only narrow', () => {
    const flat = flattenSchema({
      type: 'object',
      properties: { n: { type: 'number', exclusiveMinimum: 0 } }
    }) as { properties: { n: Record<string, unknown> } };
    expect(flat.properties.n).toEqual({ type: 'number' });
  });
  it('inlines local $ref and cuts recursion', () => {
    const flat = flattenSchema({
      type: 'object',
      $defs: { node: { type: 'object', properties: { next: { $ref: '#/$defs/node' } } } },
      properties: { root: { $ref: '#/$defs/node' } }
    });
    expect(JSON.stringify(flat)).not.toContain('$ref');
    expect(JSON.stringify(flat)).toContain('Recursive reference omitted');
  });
});

describe('provider envelopes', () => {
  const t: ToolLike = { name: 'x', description: 'd', inputSchema: { type: 'object' } };
  it('wraps tools per wire format', () => {
    expect(toProviderTools([t], 'anthropic')[0]).toEqual({
      name: 'x',
      description: 'd',
      input_schema: { type: 'object' }
    });
    expect(toProviderTools([t], 'openai-strict')[0]).toMatchObject({
      type: 'function',
      function: { name: 'x', strict: true }
    });
    expect(toProviderTools([t], 'gemini')).toEqual([
      { functionDeclarations: [{ name: 'x', description: 'd', parameters: { type: 'object' } }] }
    ]);
  });
});
