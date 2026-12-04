import { registeredProjectPaths } from '../core/workspace/project-paths.js';
import fs from 'fs';
import path from 'path';
import { defaultConfig } from './defaults.js';
import { ContextOSConfig, configJsonSchema } from './types.js';
import { getContextOSHome } from '../core/storage/database.js';
import { stripUntrustedIdentity } from '../core/workspace/project-identity.js';

export * from './types.js';

// A daemon can serve more than one repository in the same process (for example
// through tests or an embedding host).  Keep one cache entry per canonical
// repository root so a config loaded for repository A cannot silently bleed into
// repository B.
const cachedConfigs = new Map<string, ContextOSConfig>();

function configCacheKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // The caller may be preparing a repository directory that does not exist
    // yet.  The lexical path is still stable and keeps those contexts isolated.
    return resolved;
  }
}

export function loadConfig(opts?: { forceReload?: boolean; cwd?: string }): ContextOSConfig {
  const cwd = opts?.cwd || process.cwd();
  const cacheKey = configCacheKey(cwd);
  if (!opts?.forceReload) {
    const cached = cachedConfigs.get(cacheKey);
    if (cached) return cached;
  }

  let config = structuredClone(defaultConfig);

  const globalConfigPath = path.join(getContextOSHome(), 'config.json');
  if (fs.existsSync(globalConfigPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(globalConfigPath, 'utf8'));
      const validated = validateConfigJson(raw, globalConfigPath);
      if (validated) {
        config = mergeDeep(config, validated);
      }
    } catch (e) {
      console.error(`Error loading global config:`, e);
    }
  }

  const repoConfigPath = path.join(cwd, '.contextos', 'config.json');
  if (fs.existsSync(repoConfigPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(repoConfigPath, 'utf8'));
      const validated = validateConfigJson(raw, repoConfigPath);
      if (validated) {
        stripUntrustedIdentity(validated, 'repo', repoConfigPath);
        config = mergeDeep(config, validated);
      }
    } catch (e) {
      console.error(`Error loading repo config:`, e);
    }
  }

  const stored = registeredProjectPaths(cwd);
  const projectConfigPath = stored ? path.join(stored.projectDir, 'config.json') : undefined;
  if (stored) config.dbPath = stored.dbPath;
  if (projectConfigPath && fs.existsSync(projectConfigPath)) {
    try {
      const validated = validateConfigJson(
        JSON.parse(fs.readFileSync(projectConfigPath, 'utf8')),
        projectConfigPath
      );
      if (validated) {
        stripUntrustedIdentity(validated, 'project', projectConfigPath);
        config = mergeDeep(config, validated);
      }
    } catch (error) {
      console.error('Error loading project config:', error);
    }
  }
  cachedConfigs.set(cacheKey, config);
  return config;
}

/**
 * Validate a loaded config.json object against the known-key schema.
 * Unknown keys are stripped (with a warning). Returns null if validation fails hard.
 */
export function validateConfigJson(
  raw: unknown,
  sourcePath?: string
): Record<string, unknown> | null {
  const result = configJsonSchema.safeParse(raw);
  if (!result.success) {
    console.error(
      `Invalid config${sourcePath ? ` at ${sourcePath}` : ''}:`,
      result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    );
    return null;
  }

  const data = result.data as Record<string, unknown>;
  const knownKeys = new Set(Object.keys(configJsonSchema.shape));
  // Also treat keys ending with `!` as known when the base key is known (array replace overrides).
  for (const key of Object.keys(data)) {
    const baseKey = key.endsWith('!') ? key.slice(0, -1) : key;
    if (!knownKeys.has(baseKey)) {
      console.warn(
        `Unknown config key "${key}"${sourcePath ? ` in ${sourcePath}` : ''} — ignoring.`
      );
      delete data[key];
    }
  }

  return data;
}

/**
 * Deep-merge source into target.
 *
 * Array override: a key ending with `!` (e.g. `"ignorePatterns!": [...]`) REPLACES
 * the target array instead of union-merging. The `!` suffix is stripped when applying.
 * Nested objects still use recursive mergeDeep.
 */
function mergeDeep<T extends object, S extends object>(target: T, source: S): T & Partial<S> {
  if (isObject(target) && isObject(source)) {
    const targetObject: Record<string, unknown> = target;
    for (const key of Object.keys(source)) {
      // Keys ending with `!` replace arrays (or overwrite scalars) instead of union-merging.
      const replace = key.endsWith('!');
      const actualKey = replace ? key.slice(0, -1) : key;
      const value = source[key];

      if (replace) {
        Object.assign(target, { [actualKey]: Array.isArray(value) ? [...value] : value });
      } else if (isObject(value)) {
        if (!targetObject[actualKey]) Object.assign(targetObject, { [actualKey]: {} });
        mergeDeep(targetObject[actualKey] as object, value);
      } else if (Array.isArray(value)) {
        if (Array.isArray(targetObject[actualKey])) {
          targetObject[actualKey] = Array.from(new Set([...targetObject[actualKey], ...value]));
        } else {
          Object.assign(target, { [actualKey]: value });
        }
      } else {
        Object.assign(target, { [actualKey]: value });
      }
    }
  }
  return target as T & Partial<S>;
}

function isObject(item: unknown): item is Record<string, unknown> {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}

/** Exported for tests. */
export { mergeDeep };
