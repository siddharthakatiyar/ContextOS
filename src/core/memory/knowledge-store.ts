import { knowledgeEnvironment } from '../knowledge/session-context.js';
import { recordKnowledgeOperation } from '../knowledge/audit.js';
import { DB } from '../storage/database.js';
import crypto from 'crypto';
import {
  knowledgeColumns,
  type KnowledgeWriteContext,
  type KnowledgeColumns
} from '../knowledge/write-context.js';
import { loadConfig } from '../../config/index.js';

export interface KnowledgeFact extends KnowledgeColumns {
  id: string;
  fact: string;
  confidence: number;
  category: string;
  created_at: number;
  updated_at: number;
  last_accessed: number;
  access_count: number;
}

// Historical rows may omit category or retain NULLs from partial metadata upgrades.
// Normalize on read so every retrieval/formatting path sees the same defaults.
function normalizeFact(fact: KnowledgeFact): KnowledgeFact {
  return {
    ...fact,
    category: fact.category ?? 'general',
    status: fact.status ?? 'verified',
    namespace: fact.namespace ?? 'project'
  };
}

const DECAY_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export class KnowledgeStore {
  private lastDecayAt = 0;

  constructor(
    private db: DB,
    private taskId?: string
  ) {}
  public setTaskContext(taskId?: string): void {
    this.taskId = taskId;
  }
  private visibilityParams() {
    return [
      Date.now(),
      (this.taskId ?? knowledgeEnvironment().CONTEXTOS_TASK_ID)
        ? `task:${this.taskId ?? knowledgeEnvironment().CONTEXTOS_TASK_ID}`
        : ''
    ];
  }

  public learnFact(
    fact: string,
    category: string = 'general',
    context: KnowledgeWriteContext = {}
  ): string {
    return this.db.getInstance().transaction(() => {
      const id = crypto.randomUUID();
      const now = Date.now();
      const metadata = knowledgeColumns(context);

      // Check if a similar fact exists (simple duplicate check for now, can be improved with embeddings)
      const existing = this.db
        .getInstance()
        .prepare(
          "SELECT id, fact FROM knowledge_facts WHERE fact = ? AND COALESCE(namespace, 'project') = ?"
        )
        .get(fact, metadata.namespace) as { id: string; fact: string } | undefined;

      if (existing) {
        // Reinforce existing fact
        this.db
          .getInstance()
          .prepare(
            `
        UPDATE knowledge_facts
        SET confidence = MIN(confidence + 0.1, 1.0),
            updated_at = ?,
            last_accessed = ?,
            access_count = access_count + 1
        WHERE id = ?
      `
          )
          .run(now, now, existing.id);
        this.writeMetadata(existing.id, metadata);
        return existing.id;
      }

      this.db
        .getInstance()
        .prepare(
          `
      INSERT INTO knowledge_facts (repo_id, id, fact, confidence, category, created_at, updated_at, last_accessed, access_count) VALUES ((SELECT value FROM repository_metadata WHERE key='repo_id'), ?, ?, ?, ?, ?, ?, ?, ?)
    `
        )
        .run(id, fact, 1.0, category, now, now, now, 1);

      this.writeMetadata(id, metadata);
      return id;
    })();
  }

  private writeMetadata(id: string, metadata: KnowledgeColumns): void {
    this.db
      .getInstance()
      .prepare(
        `UPDATE knowledge_facts SET ${Object.keys(metadata)
          .map((key) => `${key}=@${key}`)
          .join(',')} WHERE id=@id`
      )
      .run({ id, ...metadata });
  }

  public forgetFact(id: string, context: KnowledgeWriteContext = {}): boolean {
    if (!this.db.getInstance().prepare('SELECT id FROM knowledge_facts WHERE id=?').get(id))
      return false;
    recordKnowledgeOperation('forget', id, context);
    const result = this.db
      .getInstance()
      .prepare('DELETE FROM knowledge_facts WHERE id = ?')
      .run(id);
    return result.changes > 0;
  }

  public searchFacts(query: string, limit: number = 10): KnowledgeFact[] {
    const now = Date.now();
    // Decay is throttled — not on every search (B28)
    this.runPeriodicDecay();

    // Escape query for FTS
    const safeQuery = query
      .replace(/["']/g, '')
      .split(/\s+/)
      .map((w) => `"${w}"*`)
      .join(' OR ');

    if (!safeQuery.trim()) return [];

    // FTS5 rank is more-negative = better match (B3)
    const facts = this.db
      .getInstance()
      .prepare(
        `
      SELECT k.*, f.rank
      FROM knowledge_facts_fts f
      JOIN knowledge_facts k ON f.rowid = k.rowid
      WHERE knowledge_facts_fts MATCH ? AND (k.expires_at IS NULL OR k.expires_at > ?) AND (substr(COALESCE(k.namespace, 'project'),1,5) != 'task:' OR k.namespace = ?)
      ORDER BY CASE COALESCE(k.status, 'verified') WHEN 'verified' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END, f.rank ASC, k.confidence DESC, k.updated_at DESC
      LIMIT ?
    `
      )
      .all(safeQuery, ...this.visibilityParams(), limit) as KnowledgeFact[];
    const visibleFacts = facts.map(normalizeFact);

    if (visibleFacts.length > 0) {
      // Parameterized ID updates — no string interpolation (B3)
      const placeholders = visibleFacts.map(() => '?').join(',');
      const ids = visibleFacts.map((f) => f.id);
      this.db
        .getInstance()
        .prepare(
          `
        UPDATE knowledge_facts
        SET last_accessed = ?, access_count = access_count + 1
        WHERE id IN (${placeholders})
      `
        )
        .run(now, ...ids);
    }

    return visibleFacts;
  }

  public getRelevantFactsByCategory(category: string, limit: number = 5): KnowledgeFact[] {
    this.runPeriodicDecay();

    const facts = this.db
      .getInstance()
      .prepare(
        `
      SELECT * FROM knowledge_facts
      WHERE COALESCE(category, 'general') = ? AND confidence > 0.3 AND (expires_at IS NULL OR expires_at > ?) AND (substr(COALESCE(namespace, 'project'),1,5) != 'task:' OR namespace = ?)
      ORDER BY confidence DESC, updated_at DESC
      LIMIT ?
    `
      )
      .all(category, ...this.visibilityParams(), limit) as KnowledgeFact[];
    return facts.map(normalizeFact);
  }

  public getAllFacts(limit: number = loadConfig().ftsLimit): KnowledgeFact[] {
    const facts = this.db
      .getInstance()
      .prepare(
        `
      SELECT * FROM knowledge_facts
      WHERE (expires_at IS NULL OR expires_at > ?) AND (substr(COALESCE(namespace, 'project'),1,5) != 'task:' OR namespace = ?)
      ORDER BY confidence DESC
      LIMIT ?
    `
      )
      .all(...this.visibilityParams(), limit) as KnowledgeFact[];
    return facts.map(normalizeFact);
  }

  /**
   * Run confidence decay at most once per hour (B28).
   * Safe to call from search paths or daemon startup.
   */
  public runPeriodicDecay(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastDecayAt < DECAY_INTERVAL_MS) {
      return;
    }
    this.lastDecayAt = now;
    this.applyDecay(now);
  }

  private applyDecay(now: number) {
    // Reduce confidence by 0.05 for facts not accessed in the last 7 days
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const cutoff = now - sevenDaysMs;

    this.db
      .getInstance()
      .prepare(
        `
      UPDATE knowledge_facts
      SET confidence = MAX(confidence - 0.05, 0.1)
      WHERE last_accessed < ? AND confidence > 0.1
    `
      )
      .run(cutoff);

    // Hard delete facts that have decayed below 0.15 and haven't been accessed in 30 days
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const hardCutoff = now - thirtyDaysMs;

    this.db
      .getInstance()
      .prepare(
        `
      DELETE FROM knowledge_facts
      WHERE confidence < 0.15 AND last_accessed < ?
    `
      )
      .run(hardCutoff);
  }
}
