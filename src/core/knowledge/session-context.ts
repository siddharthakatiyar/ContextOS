import { AsyncLocalStorage } from 'node:async_hooks';

// Deliberately excludes ALLOW_AGENT_REVIEW: clients cannot grant review authority.
const keys = [
  'CONTEXTOS_TASK_ID',
  'CONTEXTOS_AUTHOR',
  'CONTEXTOS_MODEL',
  'CONTEXTOS_REVIEW_MODE'
] as const;
const sessions = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function captureSessionEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    keys.map((key) => [key, typeof env[key] === 'string' ? env[key] : undefined])
  );
}

export function withSessionEnvironment<T>(env: NodeJS.ProcessEnv, action: () => T): T {
  return sessions.run(captureSessionEnvironment(env), action);
}

/** A proxied session's absent values must not inherit another client's daemon defaults. */
export function knowledgeEnvironment(): NodeJS.ProcessEnv {
  const session = sessions.getStore();
  return session ? { ...process.env, ...session } : process.env;
}
