import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, sql } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { TraceCollectorService } from '../../src/services/trace-collector.service.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';

describe('trace query', () => {
  it('limits and ranks by matching spans, then returns complete traces in one snapshot', async () => {
    const reads: string[] = [];
    const db = new Kysely<OmnitronDatabase>({
      dialect: new SqliteDialect({ database: new Database(':memory:') }),
      log(event) {
        if (event.level === 'query' && event.query.sql.startsWith('select')) reads.push(event.query.sql);
      },
    });
    try {
      await sql`CREATE TABLE traces (
        "traceId" text, "spanId" text, "parentSpanId" text, "operationName" text,
        "serviceName" text, "startTime" integer, "endTime" integer, duration integer, status text, tags text, logs text)`.execute(
        db
      );
      const service = new TraceCollectorService(db, createNullLogger());
      for (let i = 0; i < 60; i++) {
        const id = String(i).padStart(2, '0');
        const at = Math.floor(i / 2);
        await sql`insert into traces values
          (${id},'child','root','match','worker',${at + 2},${at + 4},2,'error','{"team":"alpha"}',null),
          (${id},'root',null,'entry','api',0,4,4,'ok','{}',null),
          (${id},'extra','root','other','worker',${100 - i},${200 - i},100,'ok','{}',null)`.execute(db);
      }
      const results = await service.queryTraces({
        service: 'worker',
        operation: 'match',
        tags: { team: 'alpha' },
        minDuration: 2,
      });
      expect(results).toHaveLength(50);
      expect(reads).toHaveLength(1);
      expect(results.slice(0, 4).map((t) => t.traceId)).toEqual(['58', '59', '56', '57']);
      for (const trace of results) {
        expect(trace.serviceName).toBe('api');
        expect(trace.spans.map((s) => s.spanId)).toEqual(['root', 'child', 'extra']);
        expect(trace.duration).toBe(100);
      }
      expect(await service.getTrace('58')).toEqual(results[0]);
      expect(await service.queryTraces({ operation: 'match', minDuration: 3 })).toEqual([]);
      expect(await service.getTrace('absent')).toBeNull();
    } finally {
      await db.destroy();
    }
  });
});
