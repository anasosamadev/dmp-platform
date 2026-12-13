'use strict';
/**
 * عامل (worker) بيمسك اتصال Postgres واحد وبيخدم الطلبات المتزامنة اللي جاية من pg-sync.
 * الخيط الرئيسي بيعمل Atomics.wait، فالطلبات بتوصل واحدة ورا التانية (مفيش توازي).
 */

const { workerData } = require('node:worker_threads');
const { Client, types } = require('pg');

// Postgres بيرجّع COUNT/SUM كنص أو bigint — نرجّعهم أرقام زي SQLite بالظبط
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));

const { port, signal, url } = workerData;

const client = new Client({
  connectionString: url,
  ssl: /sslmode=(require|verify-ca|verify-full)/.test(url) ? { rejectUnauthorized: false } : undefined,
  application_name: 'dmp-platform',
});

const ready = client.connect().catch((e) => {
  console.error('[pg-worker] connect failed:', e && e.message);
  throw e;
});

port.on('message', async (msg) => {
  let out;
  try {
    await ready;
    if (msg.kind === 'close') {
      out = { ok: true };
      port.postMessage(out);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      try {
        await client.end();
      } catch (e) {}
      return;
    }
    if (msg.kind === 'exec') {
      const res = await client.query({ text: msg.sql, values: msg.params || [] });
      out = { ok: true, rowCount: res.rowCount || 0 };
    } else {
      const res = await client.query({ text: msg.sql, values: msg.params || [] });
      out = { ok: true, rows: res.rows || [], rowCount: res.rowCount || 0 };
    }
  } catch (e) {
    out = { error: { message: String((e && e.message) || e), code: (e && e.code) || null } };
  }
  port.postMessage(out);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});

process.on('uncaughtException', (e) => console.error('[pg-worker] uncaught:', e && e.message));
