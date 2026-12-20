/**
 * admin.js
 * Read-only admin API for BuilderAudit. Mounted at /api/admin in server.js.
 *
 * ACCESS: a request is admin only if ALL of these hold:
 *   1. JWT_SECRET is set in Railway (otherwise sessions could be forged from the
 *      fallback secret, so the whole admin API refuses to run)
 *   2. the user is signed in (normal ba_session cookie)
 *   3. their email is listed in ADMIN_EMAILS (comma-separated Railway variable)
 *   4. their email is verified (stops someone registering an admin address first)
 * Anyone else gets a plain 404 so the admin area isn't advertised.
 *
 * Nothing here writes to the database. Secrets (password_hash, verify_token)
 * are never selected. raw_data (crawl dumps) is only reported by size.
 */

const express = require('express');
const db = require('./db');
const config = require('./config');

const router = express.Router();

function adminEmails() {
  return String(config.ADMIN_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function isAdmin(user) {
  if (!config.JWT_SECRET) return false;
  if (!user || !user.email) return false;
  if (user.email_verified === false) return false;
  return adminEmails().includes(String(user.email).toLowerCase());
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.status(404).json({ error: 'Not found' });
  if (!db.isEnabled()) return res.status(503).json({ error: 'Database not configured' });
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
}

router.use(requireAdmin);

const q = (sql, params) => db.pool().query(sql, params || []).then(r => r.rows);

/* Tables that only exist on newer schemas — query them defensively */
async function safe(fn, fallback) {
  try { return await fn(); }
  catch (err) {
    if (err.code === '42P01' || err.code === '42703') return fallback; /* missing table / column */
    throw err;
  }
}

function paging(req) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  return { limit, offset: (page - 1) * limit, page };
}

/* Optional date range: ?from=2026-01-01&to=2026-06-30 (inclusive of the whole "to" day) */
function dateRange(req, col, params) {
  const parts = [];
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (iso.test(req.query.from || '')) { params.push(req.query.from); parts.push(`${col} >= $${params.length}::date`); }
  if (iso.test(req.query.to || ''))   { params.push(req.query.to);   parts.push(`${col} < ($${params.length}::date + 1)`); }
  return parts;
}

const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error('[admin]', req.path, err.message);
  res.status(500).json({ error: err.message });
});

// ─────────────────────────────────────────────────────────────────────────────
// WHO AM I (lets the page confirm access before rendering)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/me', (req, res) => res.json({ email: req.user.email, admin: true }));

// ─────────────────────────────────────────────────────────────────────────────
// OVERVIEW — headline numbers + full history by week
// ─────────────────────────────────────────────────────────────────────────────
router.get('/overview', wrap(async (req, res) => {
  const [totals] = await q(`
    SELECT
      (SELECT COUNT(*) FROM users)::int                                         AS users,
      (SELECT COUNT(*) FROM users WHERE email_verified)::int                    AS users_verified,
      (SELECT COUNT(*) FROM users WHERE weekly_email_opt_in)::int               AS weekly_opt_in,
      (SELECT COUNT(*) FROM users WHERE created_at > NOW() - INTERVAL '30 days')::int AS users_30d,
      (SELECT COUNT(*) FROM audits)::int                                        AS audits,
      (SELECT COUNT(*) FROM audits WHERE created_at > NOW() - INTERVAL '30 days')::int AS audits_30d,
      (SELECT COUNT(*) FROM audits WHERE user_id IS NOT NULL)::int              AS audits_owned,
      (SELECT COUNT(*) FROM audits WHERE email IS NOT NULL OR unlocked_at IS NOT NULL)::int AS audits_unlocked,
      (SELECT COUNT(*) FROM audits WHERE share_token IS NOT NULL)::int          AS audits_shared,
      (SELECT COUNT(DISTINCT lower(regexp_replace(url, '^https?://(www\\.)?([^/]+).*$', '\\2'))) FROM audits)::int AS unique_sites,
      (SELECT ROUND(AVG(score))::int FROM audits WHERE score IS NOT NULL)       AS avg_score,
      (SELECT MIN(created_at) FROM audits)                                      AS first_audit_at,
      (SELECT MAX(created_at) FROM audits)                                      AS last_audit_at
  `);

  const extra = {
    enquiries:       await safe(() => q(`SELECT COUNT(*)::int AS n FROM enquiries`).then(r => r[0].n), 0),
    enquiries_open:  await safe(() => q(`SELECT COUNT(*)::int AS n FROM enquiries WHERE status = 'new'`).then(r => r[0].n), 0),
    report_leads:    await safe(() => q(`SELECT COUNT(*)::int AS n FROM report_leads`).then(r => r[0].n), 0),
    feedback:        await safe(() => q(`SELECT COUNT(*)::int AS n FROM feedback`).then(r => r[0].n), 0),
    snapshots:       await safe(() => q(`SELECT COUNT(*)::int AS n FROM audit_snapshots`).then(r => r[0].n), 0),
    competitors:     await safe(() => q(`SELECT COUNT(*)::int AS n FROM competitors`).then(r => r[0].n), 0),
  };

  /* Weekly series from the first ever record to this week, gaps filled with 0 */
  const weekly = await q(`
    WITH bounds AS (
      SELECT date_trunc('week', LEAST(
               COALESCE((SELECT MIN(created_at) FROM audits), NOW()),
               COALESCE((SELECT MIN(created_at) FROM users),  NOW()))) AS start_wk,
             date_trunc('week', NOW()) AS end_wk
    ),
    weeks AS (
      SELECT generate_series(start_wk, end_wk, INTERVAL '1 week') AS wk FROM bounds
    )
    SELECT to_char(w.wk, 'YYYY-MM-DD') AS week,
      (SELECT COUNT(*) FROM audits a WHERE date_trunc('week', a.created_at) = w.wk)::int AS audits,
      (SELECT COUNT(*) FROM audits a WHERE date_trunc('week', a.created_at) = w.wk AND a.audience = 'homeowner')::int AS homeowner_audits,
      (SELECT COUNT(*) FROM users  u WHERE date_trunc('week', u.created_at) = w.wk)::int AS signups,
      (SELECT ROUND(AVG(score))::int FROM audits a WHERE date_trunc('week', a.created_at) = w.wk AND a.score IS NOT NULL) AS avg_score
    FROM weeks w ORDER BY w.wk
  `);

  const scoreBuckets = await q(`
    SELECT LEAST(score / 10, 9) * 10 AS bucket, COUNT(*)::int AS n
    FROM audits WHERE score IS NOT NULL
    GROUP BY 1 ORDER BY 1
  `);

  const audience = await safe(() => q(`
    SELECT COALESCE(audience, 'builder') AS audience, COUNT(*)::int AS n
    FROM audits GROUP BY 1 ORDER BY 2 DESC
  `), []);

  const topSites = await q(`
    SELECT lower(regexp_replace(url, '^https?://(www\\.)?([^/]+).*$', '\\2')) AS site,
           COUNT(*)::int AS audits,
           MAX(created_at) AS last_at,
           (ARRAY_AGG(score ORDER BY created_at DESC))[1] AS latest_score
    FROM audits GROUP BY 1
    HAVING COUNT(*) > 1
    ORDER BY 2 DESC, 3 DESC LIMIT 15
  `);

  const regions = await q(`
    SELECT COALESCE(NULLIF(trim(region), ''), 'Not given') AS region, COUNT(*)::int AS n
    FROM users GROUP BY 1 ORDER BY 2 DESC LIMIT 12
  `);

  const businessTypes = await q(`
    SELECT COALESCE(NULLIF(trim(business_type), ''), 'Not given') AS business_type, COUNT(*)::int AS n
    FROM users GROUP BY 1 ORDER BY 2 DESC LIMIT 12
  `);

  res.json({ totals: { ...totals, ...extra }, weekly, scoreBuckets, audience, topSites, regions, businessTypes });
}));

// ─────────────────────────────────────────────────────────────────────────────
// AUDITS
// ─────────────────────────────────────────────────────────────────────────────
router.get('/audits', wrap(async (req, res) => {
  const { limit, offset, page } = paging(req);
  const params = [];
  const where = [];
  if (req.query.q) {
    params.push('%' + String(req.query.q).toLowerCase() + '%');
    const p = '$' + params.length;
    where.push(`(lower(a.url) LIKE ${p} OR lower(COALESCE(a.email,'')) LIKE ${p} OR lower(COALESCE(u.email,'')) LIKE ${p}
                 OR lower(COALESCE(a.report_json->'business_snapshot'->>'company_name','')) LIKE ${p} OR a.id LIKE ${p})`);
  }
  if (req.query.audience === 'builder' || req.query.audience === 'homeowner') {
    params.push(req.query.audience); where.push(`COALESCE(a.audience,'builder') = $${params.length}`);
  }
  if (req.query.owner === 'user') where.push(`a.user_id IS NOT NULL`);
  if (req.query.owner === 'anon') where.push(`a.user_id IS NULL`);
  const minS = parseInt(req.query.min_score, 10), maxS = parseInt(req.query.max_score, 10);
  if (!isNaN(minS)) { params.push(minS); where.push(`a.score >= $${params.length}`); }
  if (!isNaN(maxS)) { params.push(maxS); where.push(`a.score <= $${params.length}`); }
  where.push(...dateRange(req, 'a.created_at', params));
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const sortMap = { created: 'a.created_at', score: 'a.score', url: 'a.url' };
  const sort = sortMap[req.query.sort] || 'a.created_at';
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';

  const [{ total }] = await q(`SELECT COUNT(*)::int AS total FROM audits a LEFT JOIN users u ON u.id = a.user_id ${whereSql}`, params);

  params.push(limit, offset);
  const rows = await q(`
    SELECT a.id, a.url, a.score, a.audience, a.created_at, a.last_analyzed_at, a.unlocked_at,
           a.email AS unlock_email, a.user_id, u.email AS user_email, u.company_name AS user_company,
           a.report_json->'business_snapshot'->>'company_name' AS company_name,
           a.report_json->'business_snapshot'->>'location'     AS location,
           a.report_json->'hero'->>'headline'                  AS headline,
           (a.raw_data IS NOT NULL) AS has_raw_data,
           (a.share_token IS NOT NULL) AS shared,
           (SELECT COUNT(*) FROM audit_snapshots s WHERE s.audit_id = a.id)::int AS snapshots
    FROM audits a LEFT JOIN users u ON u.id = a.user_id
    ${whereSql}
    ORDER BY ${sort} ${dir} NULLS LAST, a.id
    LIMIT $${params.length - 1} OFFSET $${params.length}
  `, params);

  res.json({ total, page, limit, rows });
}));

router.get('/audits/:id', wrap(async (req, res) => {
  const [audit] = await q(`
    SELECT a.id, a.url, a.score, a.audience, a.created_at, a.last_analyzed_at, a.unlocked_at,
           a.email AS unlock_email, a.user_id, a.share_token, a.overrides, a.report_json,
           pg_column_size(a.raw_data) AS raw_data_bytes,
           jsonb_array_length(COALESCE(a.raw_data->'pages', '[]'::jsonb)) AS pages_crawled,
           u.email AS user_email, u.company_name AS user_company
    FROM audits a LEFT JOIN users u ON u.id = a.user_id
    WHERE a.id = $1`, [req.params.id]);
  if (!audit) return res.status(404).json({ error: 'Audit not found' });

  const crawledUrls = await safe(() => q(`
    SELECT p->>'url' AS url FROM audits a, jsonb_array_elements(COALESCE(a.raw_data->'pages','[]'::jsonb)) p
    WHERE a.id = $1 LIMIT 50`, [req.params.id]).then(r => r.map(x => x.url)), []);

  const snapshots = await safe(() => q(`SELECT id, score, summary, created_at FROM audit_snapshots WHERE audit_id = $1 ORDER BY created_at`, [req.params.id]), []);
  const enquiries = await safe(() => q(`SELECT id, service, notes, status, created_at, responded_at FROM enquiries WHERE audit_id = $1 ORDER BY created_at DESC`, [req.params.id]), []);
  const leads = await safe(() => q(`SELECT name, email, company, created_at FROM report_leads WHERE audit_id = $1 ORDER BY created_at DESC`, [req.params.id]), []);

  /* Other audits of the same site — useful to see how a builder's score moved */
  const sameSite = await q(`
    SELECT id, score, created_at, audience FROM audits
    WHERE lower(regexp_replace(url, '^https?://(www\\.)?([^/]+).*$', '\\2')) =
          lower(regexp_replace($2, '^https?://(www\\.)?([^/]+).*$', '\\2'))
      AND id <> $1
    ORDER BY created_at`, [audit.id, audit.url]);

  res.json({ audit, crawledUrls, snapshots, enquiries, leads, sameSite });
}));

// ─────────────────────────────────────────────────────────────────────────────
// USERS
// ─────────────────────────────────────────────────────────────────────────────
router.get('/users', wrap(async (req, res) => {
  const { limit, offset, page } = paging(req);
  const params = [];
  const where = [];
  if (req.query.q) {
    params.push('%' + String(req.query.q).toLowerCase() + '%');
    const p = '$' + params.length;
    where.push(`(lower(u.email) LIKE ${p} OR lower(COALESCE(u.company_name,'')) LIKE ${p} OR COALESCE(u.phone,'') LIKE ${p} OR lower(COALESCE(u.region,'')) LIKE ${p})`);
  }
  if (req.query.verified === 'yes') where.push('u.email_verified');
  if (req.query.verified === 'no')  where.push('NOT COALESCE(u.email_verified, false)');
  where.push(...dateRange(req, 'u.created_at', params));
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const [{ total }] = await q(`SELECT COUNT(*)::int AS total FROM users u ${whereSql}`, params);
  params.push(limit, offset);
  const rows = await q(`
    SELECT u.id, u.email, u.company_name, u.business_type, u.region, u.phone,
           u.created_at, u.last_login_at, u.email_verified, u.weekly_email_opt_in,
           u.consent_agency, u.last_weekly_email_at,
           (SELECT COUNT(*) FROM audits a WHERE a.user_id = u.id)::int AS audits,
           (SELECT MAX(created_at) FROM audits a WHERE a.user_id = u.id) AS last_audit_at,
           (SELECT score FROM audits a WHERE a.user_id = u.id ORDER BY created_at DESC LIMIT 1) AS latest_score
    FROM users u ${whereSql}
    ORDER BY u.created_at DESC NULLS LAST, u.id
    LIMIT $${params.length - 1} OFFSET $${params.length}
  `, params);
  res.json({ total, page, limit, rows });
}));

router.get('/users/:id', wrap(async (req, res) => {
  const [user] = await q(`
    SELECT id, email, company_name, business_type, region, phone, created_at, last_login_at,
           email_verified, email_verified_at, verify_sent_at, weekly_email_opt_in, last_weekly_email_at,
           consent_tos, consent_tos_at, consent_auth, consent_auth_at, consent_agency, consent_agency_at
    FROM users WHERE id = $1`, [req.params.id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const audits = await q(`
    SELECT id, url, score, audience, created_at, report_json->'business_snapshot'->>'company_name' AS company_name
    FROM audits WHERE user_id = $1 ORDER BY created_at DESC`, [user.id]);
  const enquiries = await safe(() => q(`SELECT id, audit_id, service, notes, status, created_at FROM enquiries WHERE user_id = $1 ORDER BY created_at DESC`, [user.id]), []);
  const leads = await safe(() => q(`SELECT name, email, company, created_at FROM report_leads WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT 200`, [user.id]), []);
  const competitors = await safe(() => q(`SELECT role, slot_index, url, created_at FROM competitors WHERE user_id = $1 ORDER BY role, slot_index`, [user.id]), []);
  const consentLog = await safe(() => q(`SELECT consent_type, granted, ip_address, created_at FROM consent_log WHERE user_id = $1 ORDER BY created_at DESC`, [user.id]), []);
  const feedback = await safe(() => q(`SELECT kind, message, page_url, created_at FROM feedback WHERE user_id = $1 ORDER BY created_at DESC`, [user.id]), []);

  res.json({ user, audits, enquiries, leads, competitors, consentLog, feedback });
}));

// ─────────────────────────────────────────────────────────────────────────────
// ENQUIRIES / LEADS / FEEDBACK
// ─────────────────────────────────────────────────────────────────────────────
function simpleList(sqlFn) {
  return wrap(async (req, res) => {
    const { limit, offset, page } = paging(req);
    const params = [];
    const where = [];
    const { from, search, cols, dateCol, order } = sqlFn();
    if (req.query.q) {
      params.push('%' + String(req.query.q).toLowerCase() + '%');
      where.push('(' + cols.map(c => `lower(COALESCE(${c}::text,'')) LIKE $${params.length}`).join(' OR ') + ')');
    }
    if (search) search(req, params, where);
    where.push(...dateRange(req, dateCol, params));
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const result = await safe(async () => {
      const [{ total }] = await q(`SELECT COUNT(*)::int AS total ${from} ${whereSql}`, params);
      const p2 = params.concat([limit, offset]);
      const rows = await q(`SELECT * FROM (SELECT ${sqlFn().select} ${from} ${whereSql} ORDER BY ${order} LIMIT $${p2.length - 1} OFFSET $${p2.length}) t`, p2);
      return { total, page, limit, rows };
    }, { total: 0, page, limit, rows: [] });
    res.json(result);
  });
}

router.get('/enquiries', simpleList(() => ({
  select: `e.id, e.service, e.notes, e.status, e.created_at, e.responded_at, e.audit_id, e.user_id,
           u.email AS user_email, u.company_name, u.phone, a.url AS audit_url, a.score AS audit_score`,
  from: `FROM enquiries e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN audits a ON a.id = e.audit_id`,
  cols: ['e.service', 'e.notes', 'u.email', 'u.company_name', 'a.url'],
  search: (req, params, where) => {
    if (req.query.status) { params.push(req.query.status); where.push(`e.status = $${params.length}`); }
  },
  dateCol: 'e.created_at',
  order: 'e.created_at DESC',
})));

router.get('/leads', simpleList(() => ({
  select: `l.id, l.name, l.email, l.company, l.created_at, l.audit_id, l.owner_user_id,
           u.email AS owner_email, u.company_name AS owner_company, a.url AS audit_url`,
  from: `FROM report_leads l LEFT JOIN users u ON u.id = l.owner_user_id LEFT JOIN audits a ON a.id = l.audit_id`,
  cols: ['l.name', 'l.email', 'l.company', 'u.email', 'a.url'],
  dateCol: 'l.created_at',
  order: 'l.created_at DESC',
})));

router.get('/feedback', simpleList(() => ({
  select: `f.id, f.kind, f.name, f.message, f.email, f.page_url, f.created_at, f.user_id, u.email AS user_email`,
  from: `FROM feedback f LEFT JOIN users u ON u.id = f.user_id`,
  cols: ['f.message', 'f.name', 'f.email', 'f.page_url', 'u.email', 'f.kind'],
  search: (req, params, where) => {
    if (req.query.kind) { params.push(req.query.kind); where.push(`f.kind = $${params.length}`); }
  },
  dateCol: 'f.created_at',
  order: 'f.created_at DESC',
})));

// ─────────────────────────────────────────────────────────────────────────────
// CSV EXPORT — full history of a table, admin only
// ─────────────────────────────────────────────────────────────────────────────
const EXPORTS = {
  audits: `SELECT a.id, a.url, a.score, COALESCE(a.audience,'builder') AS audience,
                  a.report_json->'business_snapshot'->>'company_name' AS company_name,
                  a.report_json->'business_snapshot'->>'location' AS location,
                  a.created_at, a.last_analyzed_at, a.unlocked_at, a.email AS unlock_email,
                  u.email AS user_email, (a.share_token IS NOT NULL) AS shared
           FROM audits a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at`,
  users: `SELECT u.id, u.email, u.company_name, u.business_type, u.region, u.phone, u.created_at, u.last_login_at,
                 u.email_verified, u.weekly_email_opt_in, u.consent_agency,
                 (SELECT COUNT(*) FROM audits a WHERE a.user_id = u.id) AS audits
          FROM users u ORDER BY u.created_at`,
  enquiries: `SELECT e.id, e.service, e.notes, e.status, e.created_at, e.responded_at, u.email AS user_email,
                     u.company_name, u.phone, a.url AS audit_url
              FROM enquiries e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN audits a ON a.id = e.audit_id ORDER BY e.created_at`,
  leads: `SELECT l.name, l.email, l.company, l.created_at, u.email AS owner_email, a.url AS audit_url
          FROM report_leads l LEFT JOIN users u ON u.id = l.owner_user_id LEFT JOIN audits a ON a.id = l.audit_id ORDER BY l.created_at`,
  feedback: `SELECT f.kind, f.name, f.email, f.message, f.page_url, f.created_at, u.email AS user_email
             FROM feedback f LEFT JOIN users u ON u.id = f.user_id ORDER BY f.created_at`,
};

function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) v = v.toISOString();
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  /* Guard against spreadsheet formula injection from user-entered text */
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

router.get('/export/:table.csv', wrap(async (req, res) => {
  const sql = EXPORTS[req.params.table];
  if (!sql) return res.status(404).json({ error: 'Unknown export' });
  const rows = await safe(() => q(sql), []);
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const body = [cols.join(',')].concat(rows.map(r => cols.map(c => csvCell(r[c])).join(','))).join('\r\n');
  const stamp = new Date().toISOString().slice(0, 10);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="builderaudit-${req.params.table}-${stamp}.csv"`);
  res.send('\ufeff' + body);
}));

module.exports = { router, isAdmin };
