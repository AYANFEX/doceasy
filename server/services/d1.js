const { D1_BASE, d1Headers } = require('../config/cloudflare');

/**
 * Execute a single SQL query against Cloudflare D1
 */
async function query(sql, params = []) {
  const res = await fetch(`${D1_BASE}/query`, {
    method: 'POST',
    headers: d1Headers,
    body: JSON.stringify({ sql, params }),
  });

  const json = await res.json();

  if (!json.success) {
    const err = json.errors?.[0];
    throw new Error(`D1 Error: ${err?.message || JSON.stringify(json.errors)}`);
  }

  return json.result?.[0] || { results: [], meta: {} };
}

/**
 * Execute multiple SQL statements (batch)
 */
async function batch(statements) {
  const res = await fetch(`${D1_BASE}/query`, {
    method: 'POST',
    headers: d1Headers,
    body: JSON.stringify(statements.map(s =>
      typeof s === 'string' ? { sql: s, params: [] } : s
    )),
  });

  const json = await res.json();

  if (!json.success) {
    throw new Error(`D1 Batch Error: ${JSON.stringify(json.errors)}`);
  }

  return json.result;
}

/**
 * Get a single row
 */
async function queryOne(sql, params = []) {
  const result = await query(sql, params);
  return result.results?.[0] || null;
}

/**
 * Get all rows
 */
async function queryAll(sql, params = []) {
  const result = await query(sql, params);
  return result.results || [];
}

/**
 * Run a statement (INSERT/UPDATE/DELETE) and return meta
 */
async function run(sql, params = []) {
  const result = await query(sql, params);
  return result.meta || {};
}

module.exports = { query, batch, queryOne, queryAll, run };
