'use strict';
/**
 * جسر متزامن لـPostgres فوق worker thread.
 *
 * المشروع كله مكتوب على واجهة متزامنة (db.prepare(...).get/run/all) زي node:sqlite.
 * عشان نشغّله على Postgres (Neon / Supabase / أي DATABASE_URL) من غير ما نعيد كتابة
 * ١٠٠+ استعلام، بنعمل worker بيحمل عميل pg، والخيط الرئيسي بيستنى عليه بـAtomics.
 * كل استعلام بيتحوّل لـPostgres:  ?  →  $1, $2, ...  والاستعلامات الخاصة بـSQLite
 * (PRAGMA / sqlite_master) بتتحوّل لمعادلها في information_schema.
 */

const path = require('node:path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

const QUERY_TIMEOUT_MS = Number(process.env.PG_TIMEOUT_MS || 30000);

/** تحويل ? إلى $n مع تجاهل اللي جوه النصوص المفردة */
function toPgPlaceholders(sql) {
  let out = '';
  let n = 0;
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") {
      inStr = !inStr;
      out += c;
      continue;
    }
    if (c === '?' && !inStr) {
      n += 1;
      out += '$' + n;
      continue;
    }
    out += c;
  }
  return out;
}

/** استعلامات SQLite الخاصة → Postgres */
function translate(sql, params) {
  const s = String(sql || '').trim();
  if (/^PRAGMA\s+journal_mode/i.test(s) || /^PRAGMA\s+foreign_keys/i.test(s)) return { skip: true };
  let m = s.match(/^PRAGMA\s+table_info\s*\(\s*['"]?([\w.]+)['"]?\s*\)/i);
  if (m) {
    return {
      sql: 'SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position',
      params: [m[1].split('.').pop()],
    };
  }
  if (/FROM\s+sqlite_master/i.test(s)) {
    return {
      sql: "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name = $1",
      params: params && params.length ? [params[0]] : [],
    };
  }
  // فروق DDL بسيطة بين SQLite و Postgres
  let out = s
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bAUTOINCREMENT\b/gi, '');
  return { sql: toPgPlaceholders(out), params: params || [] };
}

function createPgSync(url) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(path.join(__dirname, 'pg-worker.js'), {
    workerData: { port: port2, signal, url },
    transferList: [port2],
  });
  worker.unref();
  worker.on('error', (e) => console.error('[pg-sync] worker error:', e && e.message));
  port1.unref && port1.unref();

  function call(payload) {
    port1.postMessage(payload);
    const deadline = Date.now() + QUERY_TIMEOUT_MS;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('pg_sync_timeout');
      const r = Atomics.wait(signal, 0, 0, remaining);
      if (r !== 'timed-out') break;
    }
    Atomics.store(signal, 0, 0);
    const got = receiveMessageOnPort(port1);
    if (!got) throw new Error('pg_sync_no_reply');
    const msg = got.message;
    if (msg && msg.error) {
      const err = new Error(msg.error.message || 'pg_error');
      if (msg.error.code) err.code = msg.error.code;
      throw err;
    }
    return msg || {};
  }

  const clean = (params) => (params || []).map((p) => (p === undefined ? null : p));

  return {
    driver: 'postgres',
    exec(sql) {
      const t = translate(sql, []);
      if (t.skip) return;
      call({ kind: 'exec', sql: t.sql, params: clean(t.params) });
    },
    prepare(sql) {
      const base = String(sql);
      return {
        run(...params) {
          const t = translate(base, params);
          if (t.skip) return { changes: 0 };
          const r = call({ kind: 'query', sql: t.sql, params: clean(t.params) });
          return { changes: r.rowCount || 0 };
        },
        get(...params) {
          const t = translate(base, params);
          if (t.skip) return undefined;
          const r = call({ kind: 'query', sql: t.sql, params: clean(t.params) });
          return r.rows && r.rows.length ? r.rows[0] : undefined;
        },
        all(...params) {
          const t = translate(base, params);
          if (t.skip) return [];
          const r = call({ kind: 'query', sql: t.sql, params: clean(t.params) });
          return r.rows || [];
        },
      };
    },
    close() {
      try {
        call({ kind: 'close' });
      } catch (e) {}
      try {
        worker.terminate();
      } catch (e) {}
    },
    ping() {
      const r = call({ kind: 'query', sql: 'SELECT 1 AS ok', params: [] });
      return !!(r.rows && r.rows.length);
    },
  };
}

module.exports = { createPgSync, toPgPlaceholders, translate };
