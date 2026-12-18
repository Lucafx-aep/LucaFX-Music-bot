// schedulerLock.js — prevents two bot instances from posting the same scheduled message.

import { logger } from './logger.js';

const SCHEDULER_LOCK_ID = 721904531;
let localQueue = Promise.resolve();

async function withLocalLock(task) {
  const previous = localQueue;
  let release;
  localQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

// Runs `task` only if this process holds the scheduler lock. PostgreSQL uses a
// session advisory lock so multiple Railway replicas do not run the tick twice.
export async function withSchedulerLock(client, task) {
  const pool = client?.db?.connectionType === 'postgresql'
    ? client.db?.db?.pool
    : null;

  if (!pool || typeof pool.connect !== 'function') {
    return withLocalLock(task);
  }

  let connection;
  let locked = false;
  try {
    connection = await pool.connect();
    const result = await connection.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEDULER_LOCK_ID]);
    locked = Boolean(result.rows?.[0]?.locked);
    if (!locked) return { skipped: true, reason: 'scheduler_locked' };
    return await task();
  } catch (error) {
    logger.warn('Scheduler advisory lock failed; using local lock for this tick:', error.message);
    return withLocalLock(task);
  } finally {
    if (connection) {
      if (locked) {
        await connection.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_ID]).catch(() => {});
      }
      connection.release();
    }
  }
}
