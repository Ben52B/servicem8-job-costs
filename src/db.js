const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

/*
 * How costs are stored
 * --------------------
 * - An invoice belongs to the business (a ServiceM8 account), not to a job.
 * - Each invoice line is shared out to jobs through `allocations`: a job gets a
 *   fraction of the line (1 = all of it, 0.1 = 1 of 10 motors), with its own
 *   type (Materials, Subcontractor…) and screw-up tag.
 * - Whatever isn't allocated to any job is "not assigned yet" (e.g. stock).
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  job_uuid      TEXT PRIMARY KEY,
  account_uuid  TEXT,
  inbox_code    TEXT NOT NULL UNIQUE,   -- unused since v2 (one address per business)
  job_number    TEXT,
  job_title     TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS accounts (
  account_key     TEXT PRIMARY KEY,       -- ServiceM8 account UUID ('' when testing without ServiceM8)
  inbox_code      TEXT NOT NULL UNIQUE,   -- code in the business's invoice email address
  jobs_synced_at  TEXT
);

CREATE TABLE IF NOT EXISTS invoices (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  account_uuid        TEXT,
  origin_job_uuid     TEXT,               -- job it was uploaded/typed on; it is assigned there once read
  source              TEXT NOT NULL,      -- upload | email | manual
  file_name           TEXT,
  file_path           TEXT,
  mime_type           TEXT,
  email_from          TEXT,
  email_subject       TEXT,
  email_text          TEXT,
  status              TEXT NOT NULL DEFAULT 'processing', -- processing | ready | error
  error               TEXT,
  document_type       TEXT,
  supplier            TEXT,
  supplier_abn        TEXT,
  invoice_number      TEXT,
  invoice_date        TEXT,
  due_date            TEXT,
  currency            TEXT,
  subtotal            REAL,
  tax                 REAL,
  total               REAL,
  notes               TEXT,
  refs                TEXT,               -- JSON list: PO / order / job references printed on the invoice
  site_address        TEXT,
  category            TEXT,               -- default type when assigning
  category_manual     INTEGER NOT NULL DEFAULT 0,
  attached_later      INTEGER NOT NULL DEFAULT 0,
  suggested_job_uuid  TEXT,
  suggestion_reason   TEXT,
  dismissed_jobs      TEXT,               -- JSON list of jobs marked "not this job"
  kept_as_stock       INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id    INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL DEFAULT 0,
  description   TEXT NOT NULL,
  category      TEXT NOT NULL DEFAULT 'other',
  quantity      REAL,
  unit          TEXT,
  unit_price    REAL,
  line_total    REAL NOT NULL DEFAULT 0,  -- as printed on the invoice
  cost          REAL NOT NULL DEFAULT 0,  -- share of the invoice total (incl. tax, freight, discounts)
  paid          INTEGER NOT NULL DEFAULT 0,
  paid_at       TEXT
);

CREATE TABLE IF NOT EXISTS allocations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id         INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  job_uuid        TEXT NOT NULL,
  fraction        REAL NOT NULL,          -- share of the line, 0..1
  category        TEXT,                   -- type for this job's share
  mistake_reason  TEXT,                   -- screw-up tag for this job's share
  mistake_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (item_id, job_uuid)
);
CREATE INDEX IF NOT EXISTS idx_alloc_job ON allocations(job_uuid);

-- Emails already read from the mailbox (so the mailbox itself is never changed).
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- What became of each email brought in from Outlook: the invoices made from it, and what happened to each.
CREATE TABLE IF NOT EXISTS mail_imports (
  mail_key    TEXT NOT NULL,
  invoice_id  INTEGER NOT NULL,          -- 0 = the email had nothing to read
  outcome     TEXT,                      -- null = kept as an invoice; statement | quote | remittance | not_invoice | nothing
  PRIMARY KEY (mail_key, invoice_id)
);
CREATE TABLE IF NOT EXISTS processed_mail (
  mail_key    TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Statement checks: price lists, the rules to follow, and each check's report (per business).
CREATE TABLE IF NOT EXISTS price_lists (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key  TEXT NOT NULL,
  supplier     TEXT NOT NULL,
  name         TEXT,
  file_path    TEXT NOT NULL,
  mime_type    TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE TABLE IF NOT EXISTS check_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key  TEXT NOT NULL,
  text         TEXT NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE TABLE IF NOT EXISTS statement_checks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'reading',   -- reading | checking | done | error
  file_name      TEXT,
  file_path      TEXT,
  mime_type      TEXT,
  date_from      TEXT,
  date_to        TEXT,
  instructions   TEXT,
  supplier       TEXT,
  statement_date TEXT,
  statement      TEXT,   -- JSON: what was read from the statement
  matched        TEXT,   -- JSON: each statement line with the invoice and jobs found for it
  result         TEXT,   -- JSON: the review
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  finished_at    TEXT
);
-- Outlook (Microsoft 365) mailbox connected to a business, read-only.
CREATE TABLE IF NOT EXISTS outlook (
  account_key    TEXT PRIMARY KEY,
  email          TEXT,
  name           TEXT,
  access_token   TEXT,
  refresh_token  TEXT,
  expires_at     TEXT,
  connected_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_received  TEXT,
  last_check     TEXT,
  error          TEXT
);
CREATE INDEX IF NOT EXISTS idx_alloc_item ON allocations(item_id);
CREATE INDEX IF NOT EXISTS idx_items_invoice ON items(invoice_id);
`;

// Short, easy-to-type code used in the email address (no 0/o/1/l confusion).
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function newInboxCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const EPS = 1e-6;
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const parseJson = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };

/**
 * One default type for the whole invoice, from its main items. Delivery and fees ride
 * along with the goods they came with; they only count as their own type when that's
 * all the invoice is.
 */
function invoiceCategory(items) {
  const sums = {};
  for (const it of items) sums[it.category || 'other'] = (sums[it.category || 'other'] || 0) + Math.abs(Number(it.line_total) || 0);
  const main = Object.entries(sums).filter(([c]) => c !== 'freight' && c !== 'fees' && c !== 'other');
  const pick = (main.length ? main : Object.entries(sums)).sort((a, b) => b[1] - a[1])[0];
  return pick ? pick[0] : 'materials';
}

/** Invoice total without GST (no GST shown = nothing to take off). */
// "Fine Tuned Electrical Pty Ltd" and "Fine Tuned Electrical" are the same supplier
// Words of a client's name that can identify them (not "Pty Ltd", "Garage Doors" and the like)
const NAME_STOP = new Set(['pty', 'ltd', 'limited', 'the', 'and', 'garage', 'garages', 'door', 'doors', 'automation', 'services', 'service', 'group',
  'trading', 'australia', 'aus', 'vic', 'victoria', 'melbourne', 'building', 'builders', 'build', 'construction', 'constructions', 'homes', 'home',
  'property', 'properties', 'developments', 'development', 'mr', 'mrs', 'ms', 'dr', 'unit', 'street', 'road', 'st', 'rd', 'ave', 'job', 'site']);
function nameTokens(name) {
  return String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !NAME_STOP.has(w) && !/^\d+$/.test(w));
}
function supplierKey(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/)
    .filter((w) => w && !['pty', 'ltd', 'limited', 'the', 'p', 'l', 'inc', 'co', 'trust', 'trading', 'as', 't', 'a'].includes(w)).join(' ');
}
function sameSupplier(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(b + ' ') || b.startsWith(a + ' ');
}
// "INV-0004650" and "4650" are the same invoice number
function invoiceNumberKey(n) {
  return String(n).replace(/\D/g, '').replace(/^0+/, '') || String(n).toLowerCase().replace(/[^0-9a-z]/g, '');
}
function exGst(total, tax) {
  if (total == null || !isFinite(total)) return total;
  return round2(Number(total) - (Number(tax) || 0));
}

/**
 * Spread the invoice total across its lines so that line costs always add up to
 * the amount actually owed (handles tax, freight, rounding and discounts).
 */
function allocateCosts(items, invoiceTotal) {
  const sumLines = items.reduce((s, it) => s + (Number(it.line_total) || 0), 0);
  if (invoiceTotal == null || !isFinite(invoiceTotal) || !items.length) return items.map((it) => round2(it.line_total));
  // Lines with no prices printed (only quantities): share the total by quantity (or evenly), not $0 each.
  const priced = Math.abs(sumLines) >= 0.005;
  if (!priced && Math.abs(invoiceTotal) < 0.005) return items.map((it) => round2(it.line_total));
  const weight = (it) => (priced ? Number(it.line_total) || 0
    : items.every((x) => Number(x.quantity) > 0) ? Number(it.quantity) : 1);
  const sumW = items.reduce((s, it) => s + weight(it), 0);
  const factor = invoiceTotal / sumW;
  const costs = items.map((it) => round2(weight(it) * factor));
  const diff = round2(invoiceTotal - costs.reduce((s, c) => s + c, 0));
  if (diff !== 0 && costs.length) {
    let idx = 0;
    costs.forEach((c, i) => { if (Math.abs(c) > Math.abs(costs[idx])) idx = i; });
    costs[idx] = round2(costs[idx] + diff);
  }
  return costs;
}

/**
 * Split jobs: ServiceM8 partial invoicing makes #207974A, #207974B… next to #207974.
 * Returns the main job number for a split part, or null for a normal job number.
 */
function mainJobNumber(jobNumber) {
  const m = String(jobNumber || '').trim().match(/^(\d+)\s*[-/.]?\s*[A-Za-z]{1,2}$/);
  return m ? m[1] : null;
}

/** "12a Smith St, Penrith" -> { number: '12a', street: 'smith' } for address matching. */
function addressKey(text) {
  const m = String(text || '').toLowerCase().match(/(\d+[a-z]?)\s*[,/-]?\s+([a-z]{3,})/);
  return m ? { number: m[1], street: m[2] } : null;
}

const STREET_WORDS = new Set(('road rd street st avenue ave av drive dr court ct crescent cres cr place pl parade pde highway hwy lane ln way grove gr '
  + 'close cl terrace tce boulevard blvd bvd circuit cct square sq esplanade esp walk track rise mews row vic victoria nsw qld sa wa tas act nt australia').split(' '));

/**
 * Every "number street" in a piece of text, with what follows it (usually the suburb):
 * "382 North Road, Ormond VIC 3204" -> [{ number: '382', street: 'north', rest: 'ormond', text: '382 North Road, Ormond VIC 3204' }]
 */
function addressKeys(text) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const out = [];
  const re = /(\d+[a-z]?)\s*[,/-]?\s+([a-z]{3,})/g;
  let m;
  while ((m = re.exec(lower))) {
    // the words after the street name, up to the next "|" (another reference): drop street types, state and postcode
    const tail = lower.slice(m.index + m[0].length).split('|')[0];
    const rest = tail.replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w && !STREET_WORDS.has(w)).join(' ');
    out.push({ number: m[1], street: m[2], rest, text: raw.slice(m.index, m.index + m[0].length + tail.length).replace(/\s+/g, ' ').trim().replace(/[,;]$/, '') });
  }
  return out;
}

/** The suburb from a ServiceM8 job address ("3 Ormonde Road\nFerntree Gully VIC 3156" -> "ferntree gully"), or null. */
function jobSuburb(address) {
  const lines = String(address || '').split(/\n|,/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const sub = lines[1].toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w && !STREET_WORDS.has(w)).join(' ');
  return sub || null;
}

/**
 * What the Inbox search looks through for one invoice: supplier, invoice number, the customer and site address
 * printed on it, its references, the email, and the job it's on or looks like (number, client, address).
 */
function searchText(inv, job) {
  return [inv.supplier, inv.invoice_number, inv.customer_name, inv.site_address, parseJson(inv.refs, []).join(' '), inv.email_subject, inv.email_from, inv.file_name,
    job && job.job_number, job && job.job_title, job && job.client_name, job && job.job_address]
    .filter(Boolean).join(' | ').replace(/\s+/g, ' ').toLowerCase().slice(0, 2000);
}

function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'jobcosts.sqlite'));
  db.exec('PRAGMA journal_mode = WAL;');
  migrateV1(db);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrateColumns(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_account ON invoices(account_uuid)');
  const repo = createRepo(db, dataDir);
  // Costs are counted ex GST (like ServiceM8's prices). Convert invoices saved before that.
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'costs_ex_gst'").get()) {
    for (const { id } of db.prepare('SELECT id FROM invoices WHERE total IS NOT NULL').all()) repo.reallocate(id);
    db.prepare("INSERT INTO meta (key, value) VALUES ('costs_ex_gst', '1')").run();
  }
  return repo;
}

const cols = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/**
 * Upgrade a database from the first version, where every invoice belonged to one job:
 * invoices now belong to the business and are assigned to jobs line by line.
 */
function migrateV1(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  if (!tables.includes('invoices') || !cols(db, 'invoices').includes('job_uuid')) return;
  const invCols = cols(db, 'invoices');
  const itemCols = cols(db, 'items');
  const has = (c) => invCols.includes(c);
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN');
  try {
    db.exec(SCHEMA.replace('CREATE TABLE IF NOT EXISTS invoices (', 'CREATE TABLE invoices_v2 ('));
    db.exec(`INSERT INTO invoices_v2 (id, account_uuid, origin_job_uuid, source, file_name, file_path, mime_type, email_from, email_subject,
        status, error, document_type, supplier, supplier_abn, invoice_number, invoice_date, due_date, currency, subtotal, tax, total, notes,
        category, category_manual, attached_later, created_at)
      SELECT id, (SELECT account_uuid FROM jobs WHERE jobs.job_uuid = invoices.job_uuid), job_uuid, source, file_name, file_path, mime_type,
        email_from, email_subject, status, error, document_type, supplier, supplier_abn, invoice_number, invoice_date, due_date, currency,
        subtotal, tax, total, notes, ${has('category') ? 'category' : 'NULL'}, ${has('category_manual') ? 'category_manual' : '0'},
        ${has('attached_later') ? 'attached_later' : '0'}, created_at
      FROM invoices`);

    // Every line of an invoice that wasn't split goes wholly to its job, keeping type and screw-up tag.
    const allocCols = tables.includes('allocations') ? cols(db, 'allocations') : [];
    if (tables.includes('allocations') && !allocCols.includes('category')) db.exec('ALTER TABLE allocations ADD COLUMN category TEXT');
    const mk = itemCols.includes('mistake_reason');
    const splitCol = has('split') ? 'invoices.split' : '0';
    db.exec(`INSERT OR IGNORE INTO allocations (item_id, job_uuid, fraction, category, mistake_reason, mistake_at)
      SELECT items.id, invoices.job_uuid, 1, ${has('category') ? 'invoices.category' : 'NULL'},
        ${mk ? 'items.mistake_reason' : 'NULL'}, ${mk ? 'items.mistake_at' : 'NULL'}
      FROM items JOIN invoices ON invoices.id = items.invoice_id WHERE ${splitCol} = 0`);
    if (has('category')) {
      db.exec(`UPDATE allocations SET category = (SELECT invoices.category FROM items JOIN invoices ON invoices.id = items.invoice_id
        WHERE items.id = allocations.item_id) WHERE category IS NULL`);
    }
    db.exec('DROP TABLE invoices');
    db.exec('ALTER TABLE invoices_v2 RENAME TO invoices');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Columns added after a table was first created. */
function migrateColumns(db) {
  const jobCols = cols(db, 'jobs');
  if (!jobCols.includes('quote_amount')) db.exec('ALTER TABLE jobs ADD COLUMN quote_amount REAL');
  // 'servicem8' = taken from the job in ServiceM8, 'manual' = typed in on the card (never overwritten)
  if (!jobCols.includes('quote_source')) db.exec('ALTER TABLE jobs ADD COLUMN quote_source TEXT');
  if (!jobCols.includes('sm8_status')) db.exec('ALTER TABLE jobs ADD COLUMN sm8_status TEXT');
  // the full site address from ServiceM8 (street, suburb, state, postcode) – for matching invoices by address
  if (!jobCols.includes('job_address')) db.exec('ALTER TABLE jobs ADD COLUMN job_address TEXT');
  if (!jobCols.includes('client_name')) db.exec('ALTER TABLE jobs ADD COLUMN client_name TEXT');
  if (!jobCols.includes('category_name')) db.exec('ALTER TABLE jobs ADD COLUMN category_name TEXT');
  if (!jobCols.includes('sm8_lines')) db.exec('ALTER TABLE jobs ADD COLUMN sm8_lines TEXT'); // the job's line items in ServiceM8 (JSON)
  if (!jobCols.includes('notes')) db.exec('ALTER TABLE jobs ADD COLUMN notes TEXT'); // the job's description from ServiceM8 (for the pick list)
  // Stock order job: auto = matched by client/category; manual = the switch on the card (wins when set).
  if (!jobCols.includes('stock_auto')) db.exec('ALTER TABLE jobs ADD COLUMN stock_auto INTEGER NOT NULL DEFAULT 0');
  if (!jobCols.includes('stock_manual')) db.exec('ALTER TABLE jobs ADD COLUMN stock_manual INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS job_number_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, job_uuid TEXT, old_number TEXT, new_number TEXT,
    old_client TEXT, new_client TEXT, source TEXT, at TEXT)`);
  // The stock order job an invoice in stock came in on.
  if (!cols(db, 'invoices').includes('stock_job_uuid')) db.exec('ALTER TABLE invoices ADD COLUMN stock_job_uuid TEXT');
  // Link to the ServiceM8 job diary: the file there (pulled from it, or copied to it) and our note.
  const ic = cols(db, 'invoices');
  const add = (c, type) => { if (!ic.includes(c)) db.exec(`ALTER TABLE invoices ADD COLUMN ${c} ${type}`); };
  add('sm8_attachment_uuid', 'TEXT');
  add('sm8_note_uuid', 'TEXT');
  add('sm8_job_uuid', 'TEXT');           // the job whose diary holds it
  add('sm8_link', 'TEXT');               // 'pulled' (came from the diary) | 'pushed' (copied there by Job Costs)
  add('sm8_missing', 'INTEGER NOT NULL DEFAULT 0'); // the diary file was deleted in ServiceM8
  add('diary_pending', 'INTEGER NOT NULL DEFAULT 0'); // needs a look by the diary copier
  add('purchase_kind', 'TEXT');          // Claude's guess: 'job' | 'stock' | 'unclear'
  // Approved from the Inbox (so it can be undone): when, and onto which job (null = stock).
  add('approved_at', 'TEXT');
  add('approved_job_uuid', 'TEXT');
  // Price check of the invoice against the supplier's / subcontractor's price list
  add('price_check', 'TEXT');          // JSON: the result
  add('price_check_status', 'TEXT');   // checking | done | error | none (no price list)
  add('file_hash', 'TEXT');            // sha256 of the file: the same PDF twice is the same bill
  add('customer_name', 'TEXT');        // the end customer printed on the invoice (deliver to / attn)
  // Rules: "always", or "once" (optionally for one invoice number), switched off after the check that used it
  for (const [c, t] of [['kind', "TEXT NOT NULL DEFAULT 'always'"], ['target', 'TEXT'], ['used_at', 'TEXT'], ['used_on', 'TEXT'], ['supplier', 'TEXT']]) { // supplier: the rule only applies to their invoices
    if (!cols(db, 'check_rules').includes(c)) db.exec(`ALTER TABLE check_rules ADD COLUMN ${c} ${t}`);
  }
  // what a running check is doing right now, and when it last moved on
  if (!cols(db, 'statement_checks').includes('attempts')) db.exec('ALTER TABLE statement_checks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0'); // runs cut short by a restart
  for (const c of ['progress', 'progress_at', 'started_at']) if (!cols(db, 'statement_checks').includes(c)) db.exec(`ALTER TABLE statement_checks ADD COLUMN ${c} TEXT`);
  if (!cols(db, 'mail_imports').includes('check_id')) db.exec('ALTER TABLE mail_imports ADD COLUMN check_id INTEGER'); // a statement: which check it went to
  if (!cols(db, 'statement_checks').includes('reconcile')) db.exec('ALTER TABLE statement_checks ADD COLUMN reconcile TEXT'); // money cross-checks
  // Diary summary: one note per job in ServiceM8, rewritten when the job's costs, paid ticks or price change.
  db.exec(`CREATE TABLE IF NOT EXISTS job_summary_notes (job_uuid TEXT PRIMARY KEY, note_uuid TEXT, text TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS summary_dirty (job_uuid TEXT PRIMARY KEY);
    -- (no "OR IGNORE" in triggers: an upsert that fires them would override it)
    CREATE TRIGGER IF NOT EXISTS sd_alloc_ins2 AFTER INSERT ON allocations BEGIN INSERT INTO summary_dirty SELECT NEW.job_uuid WHERE NEW.job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM summary_dirty WHERE job_uuid = NEW.job_uuid); END;
    CREATE TRIGGER IF NOT EXISTS sd_alloc_del2 AFTER DELETE ON allocations BEGIN INSERT INTO summary_dirty SELECT OLD.job_uuid WHERE OLD.job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM summary_dirty WHERE job_uuid = OLD.job_uuid); END;
    CREATE TRIGGER IF NOT EXISTS sd_alloc_upd2 AFTER UPDATE ON allocations BEGIN INSERT INTO summary_dirty SELECT NEW.job_uuid WHERE NEW.job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM summary_dirty WHERE job_uuid = NEW.job_uuid); INSERT INTO summary_dirty SELECT OLD.job_uuid WHERE OLD.job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM summary_dirty WHERE job_uuid = OLD.job_uuid); END;
    CREATE TRIGGER IF NOT EXISTS sd_item_upd2 AFTER UPDATE OF paid, cost ON items BEGIN
      INSERT INTO summary_dirty SELECT DISTINCT a.job_uuid FROM allocations a WHERE a.item_id = NEW.id AND NOT EXISTS (SELECT 1 FROM summary_dirty d WHERE d.job_uuid = a.job_uuid); END;
    CREATE TRIGGER IF NOT EXISTS sd_job_quote2 AFTER UPDATE OF quote_amount ON jobs WHEN COALESCE(OLD.quote_amount, -1) != COALESCE(NEW.quote_amount, -1)
      BEGIN INSERT INTO summary_dirty SELECT NEW.job_uuid WHERE NEW.job_uuid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM summary_dirty WHERE job_uuid = NEW.job_uuid); END;`);
  // A mailbox a business connected (Gmail or any IMAP mailbox); the password is stored encrypted.
  db.exec(`CREATE TABLE IF NOT EXISTS imap_connections (account_key TEXT PRIMARY KEY, email TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 993,
    password_enc TEXT NOT NULL, connected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), last_check TEXT, error TEXT)`);
  // Invoices a business deleted and asked to ignore: if the same bill is emailed again, it's dropped quietly.
  db.exec(`CREATE TABLE IF NOT EXISTS ignored_bills (id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, supplier TEXT, invoice_number TEXT,
    total REAL, file_hash TEXT, label TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
  // ---------- paying suppliers ----------
  // what the invoice says to pay into (as read), and the email it came in
  for (const [c, t] of [['pay_bsb', 'TEXT'], ['pay_account', 'TEXT'], ['pay_account_name', 'TEXT'], ['bpay_biller', 'TEXT'], ['bpay_ref', 'TEXT'], ['email_message_id', 'TEXT']]) {
    if (!db.prepare('PRAGMA table_info(invoices)').all().some((x) => x.name === c)) db.exec(`ALTER TABLE invoices ADD COLUMN ${c} ${t}`);
  }
  // the bank details each supplier is paid to (saved the first time they're paid, changed only on purpose)
  db.exec(`CREATE TABLE IF NOT EXISTS payees (id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, supplier TEXT NOT NULL,
    bsb TEXT NOT NULL, account_number TEXT NOT NULL, account_name TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
  // each "Pay": the bank file made, and what was in it
  db.exec(`CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    total_cents INTEGER NOT NULL, count INTEGER NOT NULL, aba TEXT NOT NULL, cancelled_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS payment_items (payment_id INTEGER NOT NULL, invoice_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL, reference TEXT NOT NULL,
    bsb TEXT NOT NULL, account_number TEXT NOT NULL, account_name TEXT NOT NULL, email_status TEXT, email_note TEXT, PRIMARY KEY (payment_id, invoice_id))`);
  // Statements made by the business: a supplier's invoices summed into one amount to pay (e.g. weekly)
  db.exec(`CREATE TABLE IF NOT EXISTS supplier_statements (id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, number INTEGER NOT NULL,
    supplier TEXT NOT NULL, date_from TEXT, date_to TEXT, unpaid_only INTEGER NOT NULL DEFAULT 1, invoice_ids TEXT NOT NULL, total REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), paid_at TEXT, UNIQUE (account_key, number))`);
  // the email folder chosen by hand for a supplier's paid invoices (wins over finding Paid / <supplier>)
  db.exec(`CREATE TABLE IF NOT EXISTS supplier_folders (account_key TEXT NOT NULL, supplier TEXT NOT NULL, folder_id TEXT NOT NULL, folder_path TEXT,
    PRIMARY KEY (account_key, supplier))`);
  // "Two invoices from the same supplier on one job" that the business checked and said are fine (that exact set of invoices)
  db.exec(`CREATE TABLE IF NOT EXISTS same_supplier_ok (account_key TEXT NOT NULL, job_uuid TEXT NOT NULL, invoice_ids TEXT NOT NULL,
    PRIMARY KEY (account_key, job_uuid, invoice_ids))`);
  // Outlook connections that may also mark emails read and move them (asked for when connecting)
  if (!db.prepare('PRAGMA table_info(outlook)').all().some((x) => x.name === 'can_write')) db.exec('ALTER TABLE outlook ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0');
  // the emails already brought in from Outlook: their message id, from what was recorded on import
  db.exec(`UPDATE invoices SET email_message_id = (SELECT substr(mail_key, 8) FROM mail_imports WHERE mail_imports.invoice_id = invoices.id AND mail_key LIKE 'import:<%' LIMIT 1)
    WHERE email_message_id IS NULL AND EXISTS (SELECT 1 FROM mail_imports WHERE mail_imports.invoice_id = invoices.id AND mail_key LIKE 'import:<%')`);
  // Invoices that failed to read because of the schema limit (too many fields that may be empty, Nov 2026): read them again.
  // processor.resumeStuck() picks up every invoice left 'processing' when the server starts.
  db.prepare("UPDATE invoices SET status = 'processing', error = NULL WHERE error LIKE '%parameters with union types%'").run();
  // …and those that failed because the API key was refused (fixed by setting a working key in Render, which restarts the server)
  db.prepare("UPDATE invoices SET status = 'processing', error = NULL WHERE error = 'Invoice reading is not set up (check ANTHROPIC_API_KEY).' OR error LIKE '%out of credit%'").run();
  // the job / PO / site a line is for, when the invoice says (for invoices covering several jobs)
  if (!db.prepare('PRAGMA table_info(items)').all().some((x) => x.name === 'job_ref')) db.exec('ALTER TABLE items ADD COLUMN job_ref TEXT');
  // a statement's total as read when it arrived (shown in Past checks before the check has run)
  // 1 = someone said this bill really has no GST (so don't ask "does it include GST?" again)
  if (!cols(db, 'invoices').includes('gst_ok')) db.exec('ALTER TABLE invoices ADD COLUMN gst_ok INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(statement_checks)').all().some((x) => x.name === 'arrived_total')) db.exec('ALTER TABLE statement_checks ADD COLUMN arrived_total REAL');
  // brought in on purpose (ticked in "Import from Outlook"): never dropped quietly, always left in the Inbox to approve
  if (!db.prepare('PRAGMA table_info(invoices)').all().some((x) => x.name === 'chosen')) db.exec('ALTER TABLE invoices ADD COLUMN chosen INTEGER NOT NULL DEFAULT 0');
  // scope 'supplier': everything from that supplier is ignored (not just the one bill)
  if (!db.prepare('PRAGMA table_info(ignored_bills)').all().some((c) => c.name === 'scope')) db.exec('ALTER TABLE ignored_bills ADD COLUMN scope TEXT');
  // ServiceM8 job lines marked "no cost needed" (e.g. the customer supplies it).
  db.exec('CREATE TABLE IF NOT EXISTS job_line_flags (job_uuid TEXT NOT NULL, line_uuid TEXT NOT NULL, PRIMARY KEY (job_uuid, line_uuid))');
  // Pick list: kits (what an item is made of), ticks, and items added by hand.
  db.exec(`CREATE TABLE IF NOT EXISTS kits (id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, name TEXT NOT NULL,
      match_words TEXT NOT NULL DEFAULT '[]', parts TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pick_ticks (job_uuid TEXT NOT NULL, key TEXT NOT NULL, picked_at TEXT NOT NULL, PRIMARY KEY (job_uuid, key));
    CREATE TABLE IF NOT EXISTS pick_extra (id INTEGER PRIMARY KEY AUTOINCREMENT, job_uuid TEXT NOT NULL, name TEXT NOT NULL, qty REAL,
      source TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')));`);
  // What each business used each month (Claude requests and their tokens), for limits and costs.
  db.exec(`CREATE TABLE IF NOT EXISTS usage (account_key TEXT NOT NULL, month TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, PRIMARY KEY (account_key, month, kind))`);
  // Settings per business. Businesses already here when settings arrived keep how the app worked for them.
  const hadSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_settings'").get();
  db.exec('CREATE TABLE IF NOT EXISTS account_settings (account_key TEXT PRIMARY KEY, data TEXT NOT NULL)');
  if (!hadSettings) {
    const legacy = JSON.stringify({ onboarded: true, business_type: 'garage door installation business', stock_clients: ['door image'], stock_categories: ['internal'],
      timezone: 'Australia/Melbourne', check_days: ['mon', 'tue', 'wed', 'thu', 'fri'], check_from: 6, check_to: 18 });
    for (const a of db.prepare('SELECT account_key FROM accounts').all()) db.prepare('INSERT OR IGNORE INTO account_settings (account_key, data) VALUES (?, ?)').run(a.account_key, legacy);
  }
  // ServiceM8 approvals of the other add-ons run by this server (e.g. the picking list): one per business and add-on.
  const hadAppTokens = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_tokens'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS app_tokens (account_key TEXT NOT NULL, app TEXT NOT NULL, access_token TEXT, refresh_token TEXT, expires_at TEXT,
    PRIMARY KEY (account_key, app))`);
  // Businesses already here when the picking list became its own add-on had it inside Job Costs: they keep the link.
  if (!hadAppTokens) {
    for (const a of db.prepare("SELECT account_key FROM accounts WHERE account_key != '__pending__'").all()) {
      const row = db.prepare('SELECT data FROM account_settings WHERE account_key = ?').get(a.account_key);
      const data = { ...(row ? parseJson(row.data, {}) : {}), pick_enabled: true };
      db.prepare('INSERT INTO account_settings (account_key, data) VALUES (?, ?) ON CONFLICT(account_key) DO UPDATE SET data = excluded.data').run(a.account_key, JSON.stringify(data));
    }
  }
  if (!cols(db, 'statement_checks').includes('resolved')) db.exec('ALTER TABLE statement_checks ADD COLUMN resolved TEXT'); // JSON: flags sorted out, by invoice reference
  if (!cols(db, 'allocations').includes('category')) db.exec('ALTER TABLE allocations ADD COLUMN category TEXT');
  const accCols = cols(db, 'accounts');
  for (const c of ['sm8_access_token', 'sm8_refresh_token', 'sm8_expires_at']) {
    if (!accCols.includes(c)) db.exec(`ALTER TABLE accounts ADD COLUMN ${c} TEXT`);
  }
}

function createRepo(db, dataDir) {
  let txDepth = 0; // a transaction inside another one just joins it
  const tx = (fn) => {
    if (txDepth) { txDepth++; try { return fn(); } finally { txDepth--; } }
    db.exec('BEGIN'); txDepth = 1;
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { txDepth = 0; }
  };
  const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

  const repo = {
    db,
    filesDir: path.join(dataDir, 'files'),

    // ---------- jobs & accounts ----------

    ensureJob({ jobUUID, accountUUID = null, jobNumber = null, jobTitle = null, quoteAmount = null, status = null,
      clientName = null, categoryName = null, stockAuto = undefined, lines = undefined, description = undefined, jobAddress = undefined }) {
      const job = db.prepare('SELECT * FROM jobs WHERE job_uuid = ?').get(jobUUID);
      if (!job) {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            db.prepare('INSERT INTO jobs (job_uuid, account_uuid, inbox_code, job_number, job_title, sm8_status) VALUES (?, ?, ?, ?, ?, ?)')
              .run(jobUUID, accountUUID, newInboxCode(10), jobNumber, jobTitle, status);
            break;
          } catch (e) {
            if (!String(e.message).includes('UNIQUE') || attempt === 4) throw e;
          }
        }
      } else {
        // A ServiceM8 job's number never changes: if it does here, something mixed two jobs up. Record where from.
        if (jobNumber && job.job_number && String(jobNumber) !== String(job.job_number)) {
          const from = String(new Error().stack).split('\n').slice(2, 7).map((l) => l.trim().replace(/^at /, '').replace(/\(?\/.*\/(src\/[^:]+:\d+):\d+\)?/, '$1')).join(' < ');
          console.error(`JOB NUMBER CHANGED: job ${jobUUID} was #${job.job_number} (${job.client_name || '-'}), now #${jobNumber} (${clientName || '-'}) from ${from}`);
          try { db.prepare('INSERT INTO job_number_changes (job_uuid, old_number, new_number, old_client, new_client, source, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(jobUUID, job.job_number, String(jobNumber), job.client_name || null, clientName || null, from.slice(0, 800), new Date().toISOString()); } catch { /* keep going */ }
        }
        db.prepare(`UPDATE jobs SET job_number = COALESCE(?, job_number), job_title = COALESCE(?, job_title),
            account_uuid = COALESCE(?, account_uuid), sm8_status = COALESCE(?, sm8_status) WHERE job_uuid = ?`)
          .run(jobNumber, jobTitle, accountUUID, status, jobUUID);
      }
      if (clientName || categoryName) {
        db.prepare('UPDATE jobs SET client_name = COALESCE(?, client_name), category_name = COALESCE(?, category_name) WHERE job_uuid = ?')
          .run(clientName, categoryName, jobUUID);
      }
      if (jobAddress) db.prepare('UPDATE jobs SET job_address = ? WHERE job_uuid = ?').run(String(jobAddress).slice(0, 500), jobUUID);
      if (stockAuto !== undefined) db.prepare('UPDATE jobs SET stock_auto = ? WHERE job_uuid = ?').run(stockAuto ? 1 : 0, jobUUID);
      if (Array.isArray(lines)) db.prepare('UPDATE jobs SET sm8_lines = ? WHERE job_uuid = ?').run(JSON.stringify(lines.slice(0, 200)), jobUUID);
      if (description !== undefined && description !== null) db.prepare('UPDATE jobs SET notes = ? WHERE job_uuid = ?').run(String(description).slice(0, 6000), jobUUID);
      if (quoteAmount != null && isFinite(quoteAmount)) {
        db.prepare(`UPDATE jobs SET quote_amount = ?, quote_source = 'servicem8'
          WHERE job_uuid = ? AND COALESCE(quote_source, '') != 'manual'`).run(round2(quoteAmount), jobUUID);
      }
      return repo.getJob(jobUUID);
    },

    getJob(jobUUID) {
      const j = db.prepare('SELECT * FROM jobs WHERE job_uuid = ?').get(jobUUID);
      return j ? { ...j, is_stock: j.stock_manual != null ? !!j.stock_manual : !!j.stock_auto } : j;
    },

    /**
     * Move everything on one job to another (a split part's costs go to its main job):
     * shares of invoice lines, uploads still being read, suggestions.
     */
    mergeJobInto(fromUUID, toUUID) {
      if (!fromUUID || !toUUID || fromUUID === toUUID) return 0;
      let moved = 0;
      tx(() => {
        for (const a of db.prepare('SELECT * FROM allocations WHERE job_uuid = ?').all(fromUUID)) {
          const existing = repo.getShare(a.item_id, toUUID);
          if (existing) {
            db.prepare('UPDATE allocations SET fraction = ? WHERE id = ?').run(Math.min(1, existing.fraction + a.fraction), existing.id);
            db.prepare('DELETE FROM allocations WHERE id = ?').run(a.id);
          } else {
            db.prepare('UPDATE allocations SET job_uuid = ? WHERE id = ?').run(toUUID, a.id);
          }
          moved++;
        }
        db.prepare('UPDATE invoices SET origin_job_uuid = ? WHERE origin_job_uuid = ?').run(toUUID, fromUUID);
        db.prepare('UPDATE invoices SET suggested_job_uuid = ? WHERE suggested_job_uuid = ?').run(toUUID, fromUUID);
      });
      return moved;
    },

    /** Job numbers written on an invoice (references, email subject, file name), e.g. "207932-1" → 207932. */
    jobNumbersOn(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv) return [];
      const text = [parseJson(inv.refs, []).join(' | '), inv.email_subject, inv.file_name].filter(Boolean).join(' | ');
      return [...new Set([...text.matchAll(/(?:^|[^0-9A-Za-z])(\d{6})(?![0-9])/g)].map((m) => m[1]))].slice(0, 4);
    },

    findJobByNumber(accountUUID, jobNumber) {
      return db.prepare('SELECT job_uuid FROM jobs WHERE account_uuid IS ? AND job_number = ? LIMIT 1').get(accountUUID, String(jobNumber))?.job_uuid || null;
    },

    /** Split parts of a main job that we know of (e.g. ['207974A', '207974B']). */
    splitParts(accountUUID, jobNumber) {
      if (!jobNumber || mainJobNumber(jobNumber)) return [];
      return db.prepare("SELECT job_number FROM jobs WHERE account_uuid IS ? AND job_number LIKE ? ORDER BY job_number").all(accountUUID, `${jobNumber}%`)
        .map((j) => j.job_number).filter((n) => mainJobNumber(n) === String(jobNumber));
    },

    /** Leave out split parts whose main job we know: they're shown as the main job. */
    _withoutSplitParts(jobs) {
      const numbers = new Set(jobs.map((j) => String(j.job_number)));
      return jobs.filter((j) => { const main = mainJobNumber(j.job_number); return !main || !numbers.has(main); });
    },

    /** This job and its split parts (#207974A, #207974B…) we know of. */
    familyJobUUIDs(jobUUID) {
      const job = repo.getJob(jobUUID);
      if (!job) return [jobUUID];
      const parts = repo.splitParts(job.account_uuid, job.job_number);
      const uuids = parts.length ? db.prepare(`SELECT job_uuid FROM jobs WHERE account_uuid IS ? AND job_number IN (${parts.map(() => '?').join(',')})`)
        .all(job.account_uuid, ...parts).map((r) => r.job_uuid) : [];
      return [jobUUID, ...uuids];
    },

    isStockJob(jobUUID) {
      return !!repo.getJob(jobUUID)?.is_stock;
    },

    /**
     * The "stock order job" switch. true/false sets it by hand; null goes back to the
     * automatic rule. A job that becomes a stock order job hands its invoices over to stock.
     */
    setStockManual(jobUUID, value) {
      db.prepare('UPDATE jobs SET stock_manual = ? WHERE job_uuid = ?').run(value == null ? null : (value ? 1 : 0), jobUUID);
      if (repo.isStockJob(jobUUID)) {
        const invs = db.prepare(`SELECT DISTINCT items.invoice_id AS id FROM allocations JOIN items ON items.id = allocations.item_id
          WHERE allocations.job_uuid = ?`).all(jobUUID);
        tx(() => { for (const { id } of invs) { repo.removeFromJob(id, jobUUID); repo.linkToStock(id, jobUUID); } });
      } else {
        // Switched back to a normal job: its stock invoices that no other job has taken from come back onto it as costs;
        // ones other jobs took parts from stay in stock (no longer tied to this job).
        const linked = db.prepare('SELECT id FROM invoices WHERE stock_job_uuid = ?').all(jobUUID);
        tx(() => {
          for (const { id } of linked) {
            if (!repo.jobsOnInvoice(id).length) {
              db.prepare('UPDATE invoices SET kept_as_stock = 0, stock_job_uuid = NULL WHERE id = ?').run(id);
              repo.assignWhole(id, jobUUID, {});
            } else db.prepare('UPDATE invoices SET stock_job_uuid = NULL WHERE id = ?').run(id);
          }
        });
      }
    },

    /** Take an invoice off a stock order job; it stays in stock. */
    unlinkStock(invoiceId) {
      db.prepare('UPDATE invoices SET stock_job_uuid = NULL WHERE id = ?').run(invoiceId);
    },

    /** Put an invoice into stock, noting which stock order job it came in on. */
    linkToStock(invoiceId, jobUUID) {
      db.prepare(`UPDATE invoices SET kept_as_stock = 1, stock_job_uuid = ?, suggested_job_uuid = NULL, suggestion_reason = NULL
        WHERE id = ?`).run(jobUUID || null, invoiceId);
    },

    /** Quoted price typed on the card. null clears it so ServiceM8's value is used again. */
    setQuote(jobUUID, amount) {
      if (amount == null) db.prepare('UPDATE jobs SET quote_amount = NULL, quote_source = NULL WHERE job_uuid = ?').run(jobUUID);
      else db.prepare("UPDATE jobs SET quote_amount = ?, quote_source = 'manual' WHERE job_uuid = ?").run(round2(amount), jobUUID);
    },

    /** Jobs to pick from (newest job numbers first). */
    listJobs(accountUUID) {
      return repo._withoutSplitParts(db.prepare(`SELECT job_uuid, job_number, job_title, sm8_status, COALESCE(stock_manual, stock_auto) AS is_stock FROM jobs WHERE account_uuid IS ? AND job_number IS NOT NULL
        ORDER BY CAST(job_number AS INTEGER) DESC, job_number DESC`).all(accountUUID));
    },

    /** The business's account row (created on first use) – holds its one inbox code. */
    ensureAccount(accountUUID) {
      const key = accountUUID ?? '';
      let acc = db.prepare('SELECT * FROM accounts WHERE account_key = ?').get(key);
      for (let attempt = 0; !acc && attempt < 5; attempt++) {
        try { db.prepare('INSERT INTO accounts (account_key, inbox_code) VALUES (?, ?)').run(key, newInboxCode()); } catch (e) { if (!String(e.message).includes('UNIQUE')) throw e; }
        acc = db.prepare('SELECT * FROM accounts WHERE account_key = ?').get(key);
      }
      return acc;
    },

    /** Returns { accountUUID } for an inbox code, or null. */
    accountByInboxCode(code) {
      const acc = db.prepare('SELECT * FROM accounts WHERE inbox_code = ?').get(String(code).toLowerCase());
      return acc ? { accountUUID: acc.account_key === '' ? null : acc.account_key } : null;
    },

    /**
     * The business an email belongs to when its address has no code (a mailbox the app
     * checks belongs to one business): the only ServiceM8 account, or the local test one.
     */
    defaultAccount() {
      const real = db.prepare("SELECT account_key FROM accounts WHERE account_key NOT IN ('', '__pending__')").all();
      if (real.length === 1) return { accountUUID: real[0].account_key };
      if (!real.length && db.prepare("SELECT 1 FROM accounts WHERE account_key = ''").get()) return { accountUUID: null };
      return null;
    },

    isMailProcessed(key) {
      return !!db.prepare('SELECT 1 FROM processed_mail WHERE mail_key = ?').get(key);
    },

    markMailProcessed(key) {
      db.prepare('INSERT OR IGNORE INTO processed_mail (mail_key) VALUES (?)').run(key);
    },

    /** ServiceM8 access for an account, from approving the add-on (OAuth). */
    itemsOf(invoiceId) {
      return db.prepare('SELECT description, quantity, unit, unit_price, line_total, category, paid FROM items WHERE invoice_id = ? ORDER BY position, id').all(invoiceId);
    },

    setPriceCheck(id, { status, result }) {
      db.prepare('UPDATE invoices SET price_check_status = ?, price_check = COALESCE(?, price_check) WHERE id = ?')
        .run(status, result === undefined ? null : JSON.stringify(result), id);
    },
    /** The price list for this supplier / subcontractor: a word of the price list's name appears in the supplier's name. */
    priceListFor(accountUUID, supplier) {
      const sup = String(supplier || '').toLowerCase();
      if (!sup) return null;
      const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['pty', 'ltd', 'the', 'and', 'group'].includes(w));
      return repo.listPriceLists(accountUUID).find((p) => words(p.supplier).some((w) => sup.includes(w))) || null;
    },

    // ----- what became of imported emails -----
    recordImport(mailKey, invoiceIds) {
      const ins = db.prepare('INSERT OR REPLACE INTO mail_imports (mail_key, invoice_id, outcome) VALUES (?, ?, ?)');
      if (!invoiceIds.length) ins.run(mailKey, 0, 'nothing');
      for (const id of invoiceIds) ins.run(mailKey, id, null);
    },
    setImportOutcome(invoiceId, outcome, checkId = null) {
      db.prepare('UPDATE mail_imports SET outcome = ?, check_id = ? WHERE invoice_id = ?').run(outcome, checkId, invoiceId);
    },
    /**
     * Where an email stands: "imported" (an invoice from it is in Job Costs), "statement" (went to Statement check),
     * "skipped" (read, not an invoice: quote / remittance / not an invoice / nothing to read), or "new".
     */
    importStatus(accountUUID, mailKey, subject) {
      const rows = db.prepare('SELECT * FROM mail_imports WHERE mail_key = ?').all(mailKey);
      if (rows.length) {
        const kept = rows.filter((r) => r.invoice_id && !r.outcome && repo.getInvoice(r.invoice_id));
        if (kept.length) return { state: 'imported', where: repo.whereIs(repo.getInvoice(kept[0].invoice_id)) };
        // a statement counts only while its check is still there
        if (rows.some((r) => r.outcome === 'statement' && r.check_id && db.prepare('SELECT 1 FROM statement_checks WHERE id = ?').get(r.check_id))) return { state: 'statement', where: 'Statement check (it was read as a supplier statement)' };
        if (rows.some((r) => r.outcome === 'statement')) return { state: 'deleted' };
        if (rows.some((r) => r.invoice_id && !r.outcome)) return { state: 'deleted' }; // imported, then deleted in Job Costs
        const why = rows.map((r) => r.outcome).find(Boolean);
        return { state: 'skipped', why };
      }
      if (!repo.isMailProcessed(mailKey)) return { state: 'new' };
      // brought in before this was recorded: imported only if an invoice from that email is still here
      const found = subject && db.prepare("SELECT * FROM invoices WHERE account_uuid IS ? AND email_subject = ? LIMIT 1").get(accountUUID, subject);
      return found ? { state: 'imported', where: `${repo.whereIs(found)} (an invoice from an email with the same subject)` } : { state: 'skipped', why: 'not_kept' };
    },
    /** Where an invoice is, in words: "job #208118", "the Inbox", "Stock". */
    whereIs(inv) {
      if (!inv) return 'Job Costs';
      const jobs = repo.jobsOnInvoice(inv.id).map((j) => j.job_number).filter(Boolean);
      const what = [inv.supplier, inv.invoice_number && '#' + inv.invoice_number].filter(Boolean).join(' ');
      const place = jobs.length ? `job #${jobs.join(', #')}` : inv.kept_as_stock ? 'Stock' : inv.status === 'ready' ? 'the Inbox' : 'the Inbox (still being read)';
      return what ? `${what}, on ${place}`.replace(', on the Inbox', ', in the Inbox').replace(', on Stock', ', in Stock') : place;
    },

    // ----- statement checks -----
    listPriceLists(accountUUID) {
      return db.prepare('SELECT * FROM price_lists WHERE account_key = ? ORDER BY supplier, created_at DESC').all(accountUUID ?? '');
    },
    addPriceList(accountUUID, { supplier, name, filePath, mimeType }) {
      const r = db.prepare('INSERT INTO price_lists (account_key, supplier, name, file_path, mime_type) VALUES (?, ?, ?, ?, ?)')
        .run(accountUUID ?? '', supplier, name || null, filePath, mimeType || null);
      return db.prepare('SELECT * FROM price_lists WHERE id = ?').get(Number(r.lastInsertRowid));
    },
    getPriceList(accountUUID, id) {
      return db.prepare('SELECT * FROM price_lists WHERE id = ? AND account_key = ?').get(Number(id), accountUUID ?? '') || null;
    },
    deletePriceList(accountUUID, id) {
      const row = repo.getPriceList(accountUUID, id);
      if (!row) return null;
      db.prepare('DELETE FROM price_lists WHERE id = ?').run(row.id);
      fs.rm(path.join(repo.filesDir, row.file_path), { force: true }, () => {});
      return row;
    },
    listRules(accountUUID) {
      return db.prepare('SELECT * FROM check_rules WHERE account_key = ? ORDER BY id').all(accountUUID ?? '');
    },
    addRule(accountUUID, text, { kind = 'always', target = null, supplier = null } = {}) {
      const r = db.prepare('INSERT INTO check_rules (account_key, text, kind, target, supplier) VALUES (?, ?, ?, ?, ?)')
        .run(accountUUID ?? '', text, kind === 'once' ? 'once' : 'always', kind === 'once' && target ? String(target).trim().slice(0, 60) : null,
          supplier ? String(supplier).trim().slice(0, 120) : null);
      return db.prepare('SELECT * FROM check_rules WHERE id = ?').get(Number(r.lastInsertRowid));
    },
    updateRule(accountUUID, id, { text, active }) {
      const row = db.prepare('SELECT * FROM check_rules WHERE id = ? AND account_key = ?').get(Number(id), accountUUID ?? '');
      if (!row) return null;
      db.prepare('UPDATE check_rules SET text = ?, active = ? WHERE id = ?')
        .run(text !== undefined ? text : row.text, active !== undefined ? (active ? 1 : 0) : row.active, row.id);
      // switching a used one-time rule back on makes it ready for one more check
      if (active === true && row.kind === 'once') db.prepare('UPDATE check_rules SET used_at = NULL, used_on = NULL WHERE id = ?').run(row.id);
      return db.prepare('SELECT * FROM check_rules WHERE id = ?').get(row.id);
    },
    /**
     * The rules for a check that covers these invoice numbers: every "always" rule that's on, plus one-time
     * rules not used yet whose invoice number is in this check (or that are for no particular invoice).
     */
    rulesFor(accountUUID, invoiceNumbers = [], supplier = undefined) {
      const norm = (n) => String(n || '').replace(/\D/g, '').replace(/^0+/, '') || String(n || '').toLowerCase().replace(/[^0-9a-z]/g, '');
      const nums = new Set(invoiceNumbers.filter(Boolean).map(norm));
      // a supplier's rule only goes to checks of that supplier (a word of its name in the supplier's name)
      const sup = String(supplier || '').toLowerCase();
      const forSupplier = (r) => !r.supplier || supplier === undefined
        || String(r.supplier).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['pty', 'ltd', 'the', 'and', 'group'].includes(w)).some((w) => sup.includes(w));
      return repo.listRules(accountUUID).filter((r) => r.active && forSupplier(r) && (r.kind !== 'once' || (!r.used_at && (!r.target || nums.has(norm(r.target))))));
    },
    /** One-time rules that were used: switch them off, noting where. */
    markRulesUsed(rules, usedOn) {
      const upd = db.prepare("UPDATE check_rules SET used_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), used_on = ?, active = 0 WHERE id = ? AND kind = 'once'");
      for (const r of rules) if (r.kind === 'once') upd.run(usedOn, r.id);
    },
    deleteRule(accountUUID, id) {
      return db.prepare('DELETE FROM check_rules WHERE id = ? AND account_key = ?').run(Number(id), accountUUID ?? '').changes > 0;
    },
    createCheck(accountUUID, f) {
      const r = db.prepare(`INSERT INTO statement_checks (account_key, file_name, file_path, mime_type, date_from, date_to, instructions)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(accountUUID ?? '', f.fileName, f.filePath, f.mimeType || null, f.dateFrom || null, f.dateTo || null, f.instructions || null);
      return repo.getCheck(accountUUID, Number(r.lastInsertRowid));
    },
    getCheck(accountUUID, id) {
      const c = db.prepare('SELECT * FROM statement_checks WHERE id = ? AND account_key = ?').get(Number(id), accountUUID ?? '');
      if (!c) return null;
      return { ...c, statement: parseJson(c.statement, null), matched: parseJson(c.matched, null), result: parseJson(c.result, null), reconcile: parseJson(c.reconcile, null),
        resolved: parseJson(c.resolved, null) || {} };
    },
    listChecks(accountUUID) {
      return db.prepare(`SELECT id, status, file_name, supplier, statement_date, date_from, date_to, error, created_at, finished_at,
        COALESCE(json_extract(statement, '$.total_due'), arrived_total) AS total_due, json_extract(reconcile, '$.checked_total_inc_gst') AS period_total,
        json_extract(reconcile, '$.checked_count') AS period_count FROM statement_checks WHERE account_key = ? ORDER BY id DESC LIMIT 50`).all(accountUUID ?? '');
    },
    updateCheck(id, fields) {
      const cols = { ...fields };
      for (const k of ['statement', 'matched', 'result', 'reconcile', 'resolved']) if (cols[k] !== undefined && cols[k] !== null && typeof cols[k] !== 'string') cols[k] = JSON.stringify(cols[k]);
      const keys = Object.keys(cols);
      if (keys.length) db.prepare(`UPDATE statement_checks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => cols[k]), id);
    },
    /** Mark a statement-check flag as sorted out (or not), e.g. "Gliderol credited the $84". */
    resolveCheckFlag(accountUUID, id, reference, { resolved = true, note = null } = {}) {
      const c = repo.getCheck(accountUUID, id);
      if (!c || !(c.matched || []).some((m) => m.reference === reference)) return false;
      const r = { ...c.resolved };
      if (resolved) r[reference] = { at: new Date().toISOString(), note: note || null }; else delete r[reference];
      repo.updateCheck(c.id, { resolved: r });
      return true;
    },
    /**
     * Problems the statement checks found on these invoices, not yet marked resolved.
     * The latest check that looked at an invoice decides (an OK on a later run clears an earlier flag).
     */
    checkFlagsFor(accountUUID, invoiceIds) {
      const want = new Set(invoiceIds.map(Number));
      const out = new Map();
      if (!want.size) return out;
      const decided = new Set();
      const checks = db.prepare(`SELECT id, supplier, statement_date, created_at, finished_at, matched, result, reconcile, resolved FROM statement_checks
        WHERE account_key = ? AND status = 'done' ORDER BY id DESC LIMIT 200`).all(accountUUID ?? '');
      for (const c of checks) {
        const matched = parseJson(c.matched, null) || [];
        const result = parseJson(c.result, null) || {};
        const rc = parseJson(c.reconcile, null) || {};
        const resolved = parseJson(c.resolved, null) || {};
        const byRef = new Map((result.invoices || []).map((x) => [String(x.reference).toLowerCase(), x]));
        for (const m of matched) {
          const id = m.invoice && m.invoice.id;
          if (!id || !want.has(id) || decided.has(id) || m.type === 'credit') continue;
          decided.add(id);
          const v = byRef.get(String(m.reference).toLowerCase()) || {};
          const mismatch = (rc.amount_mismatches || []).find((x) => x.reference === m.reference) || null;
          const verdict = mismatch ? 'problem' : v.verdict;
          if (!['problem', 'check'].includes(verdict) || resolved[m.reference]) continue;
          out.set(id, { check_id: c.id, supplier: c.supplier, statement_date: c.statement_date, checked_at: c.finished_at || c.created_at, reference: m.reference,
            verdict, headline: v.headline || '', price: v.price || '', job: v.job || '', difference_ex_gst: v.difference_ex_gst ?? null, amount_mismatch: mismatch });
        }
      }
      return out;
    },
    deleteCheck(accountUUID, id) {
      const c = repo.getCheck(accountUUID, id);
      if (!c) return false;
      db.prepare('DELETE FROM statement_checks WHERE id = ?').run(c.id);
      if (c.file_path) fs.rm(path.join(repo.filesDir, c.file_path), { force: true }, () => {});
      return true;
    },
    /** The invoice with this number ("INV-00003379" = "3379"); the supplier breaks a tie. */
    findInvoiceByNumber(accountUUID, number, supplier) {
      const norm = (n) => String(n || '').replace(/\D/g, '').replace(/^0+/, '') || String(n || '').toLowerCase().replace(/[^0-9a-z]/g, '');
      const want = norm(number);
      if (!want) return null;
      const all = db.prepare("SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND invoice_number IS NOT NULL").all(accountUUID)
        .filter((i) => norm(i.invoice_number) === want);
      if (all.length <= 1) return all[0] || null;
      const word = String(supplier || '').toLowerCase().split(/\s+/)[0];
      return all.find((i) => word && String(i.supplier || '').toLowerCase().includes(word)) || all[0];
    },

    // ----- Outlook -----
    saveOutlook(accountKey, f) {
      const key = accountKey ?? '';
      db.prepare('INSERT INTO outlook (account_key) VALUES (?) ON CONFLICT (account_key) DO NOTHING').run(key);
      const cols = { email: f.email, name: f.name, access_token: f.accessToken, refresh_token: f.refreshToken, expires_at: f.expiresAt,
        connected_at: f.connectedAt, last_received: f.lastReceived, last_check: f.lastCheck, error: f.error, can_write: f.canWrite === undefined ? undefined : (f.canWrite ? 1 : 0) };
      const keys = Object.keys(cols).filter((k) => cols[k] !== undefined);
      if (keys.length) db.prepare(`UPDATE outlook SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE account_key = ?`).run(...keys.map((k) => cols[k]), key);
    },
    getOutlook(accountUUID) {
      return db.prepare('SELECT * FROM outlook WHERE account_key = ?').get(accountUUID ?? '') || null;
    },
    listOutlookConnections() {
      return db.prepare('SELECT * FROM outlook WHERE refresh_token IS NOT NULL').all();
    },
    removeOutlook(accountUUID) {
      db.prepare('DELETE FROM outlook WHERE account_key = ?').run(accountUUID ?? '');
    },

    saveTokens(accountUUID, { accessToken, refreshToken, expiresIn }) {
      repo.ensureAccount(accountUUID);
      db.prepare(`UPDATE accounts SET sm8_access_token = ?, sm8_refresh_token = COALESCE(?, sm8_refresh_token), sm8_expires_at = ?
        WHERE account_key = ?`).run(accessToken, refreshToken || null, new Date(Date.now() + (expiresIn || 3600) * 1000).toISOString(), accountUUID ?? '');
    },

    /**
     * Approval saved before we knew which account it was for: it's kept aside and handed
     * to the first account whose Job Costs button is clicked.
     */
    savePendingTokens(tokens) {
      db.prepare(`INSERT INTO accounts (account_key, inbox_code) VALUES ('__pending__', ?)
        ON CONFLICT (account_key) DO NOTHING`).run('pending-' + newInboxCode(12));
      db.prepare(`UPDATE accounts SET sm8_access_token = ?, sm8_refresh_token = ?, sm8_expires_at = ? WHERE account_key = '__pending__'`)
        .run(tokens.accessToken, tokens.refreshToken || null, new Date(Date.now() + (tokens.expiresIn || 3600) * 1000).toISOString());
    },

    /**
     * Give a waiting approval to this account. It's the newest approval (e.g. after
     * re-installing with more permissions), so it replaces an older one. Returns true if it did.
     */
    claimPendingTokens(accountUUID) {
      if (accountUUID == null) return false;
      const p = db.prepare("SELECT * FROM accounts WHERE account_key = '__pending__' AND sm8_access_token IS NOT NULL").get();
      if (!p) return false;
      repo.ensureAccount(accountUUID);
      tx(() => {
        db.prepare('UPDATE accounts SET sm8_access_token = ?, sm8_refresh_token = ?, sm8_expires_at = ? WHERE account_key = ?')
          .run(p.sm8_access_token, p.sm8_refresh_token, p.sm8_expires_at, accountUUID);
        db.prepare("DELETE FROM accounts WHERE account_key = '__pending__'").run();
      });
      return true;
    },

    getTokens(accountUUID) {
      const a = db.prepare('SELECT sm8_access_token, sm8_refresh_token, sm8_expires_at FROM accounts WHERE account_key = ?').get(accountUUID ?? '');
      return a && a.sm8_access_token ? { accessToken: a.sm8_access_token, refreshToken: a.sm8_refresh_token, expiresAt: a.sm8_expires_at } : null;
    },

    jobsSyncedRecently(accountUUID, minutes) {
      const acc = repo.ensureAccount(accountUUID);
      return acc.jobs_synced_at && Date.now() - Date.parse(acc.jobs_synced_at) < minutes * 60000;
    },

    /** Store active jobs fetched from ServiceM8, so emailed invoices can be matched to them. */
    saveSyncedJobs(accountUUID, jobs) {
      tx(() => {
        for (const j of jobs) repo.ensureJob({ ...j, accountUUID });
        db.prepare('UPDATE accounts SET jobs_synced_at = ? WHERE account_key = ?').run(new Date().toISOString(), accountUUID ?? '');
      });
    },

    // ---------- invoices ----------

    createInvoice(f) {
      const r = db.prepare(`INSERT INTO invoices
        (account_uuid, origin_job_uuid, source, file_name, file_path, mime_type, email_from, email_subject, email_text, email_message_id, chosen, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing')`).run(
        f.accountUUID ?? null, f.originJobUUID || null, f.source, f.fileName || null, f.filePath || null, f.mimeType || null,
        f.emailFrom || null, f.emailSubject || null, f.emailText ? String(f.emailText).slice(0, 5000) : null, f.emailMessageId || null, f.chosen ? 1 : 0,
      );
      return repo.getInvoice(Number(r.lastInsertRowid));
    },

    getInvoice(id) {
      return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
    },

    setInvoiceProcessing(id) {
      db.prepare("UPDATE invoices SET status = 'processing', error = NULL WHERE id = ?").run(id);
    },

    setInvoiceError(id, message) {
      // If the invoice already has details (read before, or added by hand), keep them
      // counted and just show the problem; otherwise it needs attention.
      const hasItems = db.prepare('SELECT 1 FROM items WHERE invoice_id = ? LIMIT 1').get(id);
      db.prepare('UPDATE invoices SET status = ?, error = ? WHERE id = ?')
        .run(hasItems ? 'ready' : 'error', String(message).slice(0, 500), id);
    },

    /** Put a file on an invoice that was added by hand; it is then read like any other. */
    attachFile(id, { fileName, filePath, mimeType }) {
      db.prepare(`UPDATE invoices SET file_name = ?, file_path = ?, mime_type = ?, source = 'upload',
          attached_later = 1, diary_pending = 1 WHERE id = ?`).run(fileName, filePath, mimeType, id);
    },

    // ----- ServiceM8 job diary -----

    /** The one job that has ALL of this invoice (shared / partly used invoices return null). */
    wholeJobOf(invoiceId) {
      const items = db.prepare('SELECT id FROM items WHERE invoice_id = ?').all(invoiceId);
      if (!items.length) return null;
      let job = null;
      for (const it of items) {
        const list = db.prepare('SELECT job_uuid, fraction FROM allocations WHERE item_id = ?').all(it.id);
        if (list.length !== 1 || list[0].fraction < 1 - EPS) return null;
        if (job && job !== list[0].job_uuid) return null;
        job = list[0].job_uuid;
      }
      return job;
    },

    listDiaryPending() {
      return db.prepare("SELECT * FROM invoices WHERE diary_pending = 1 AND status = 'ready'").all();
    },

    setDiary(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return;
      db.prepare(`UPDATE invoices SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
    },

    /** Invoices whose file came from / went to this job's diary (to spot ones deleted there). */
    diaryLinked(jobUUIDs) {
      if (!jobUUIDs.length) return [];
      return db.prepare(`SELECT * FROM invoices WHERE sm8_attachment_uuid IS NOT NULL AND sm8_job_uuid IN (${jobUUIDs.map(() => '?').join(',')})`).all(...jobUUIDs);
    },

    invoiceByAttachment(attachmentUUID) {
      return db.prepare('SELECT * FROM invoices WHERE sm8_attachment_uuid = ?').get(attachmentUUID);
    },

    /** Save what Claude read from the document, replacing any earlier result. */
    saveExtraction(id, x) {
      const items = (x.items || []).filter((it) => it && it.description);
      if (!items.length && x.total != null) {
        items.push({ description: x.supplier_name ? `Invoice from ${x.supplier_name}` : 'Invoice total', category: 'other', line_total: x.total });
      }
      let total = x.total != null ? x.total : items.reduce((s, it) => s + (Number(it.line_total) || 0), 0);
      // A total of $0 with charged lines is the amount still owing or paid ("Payment 0", "Balance due 0"),
      // not what the invoice is for: use subtotal + GST (or the lines) instead.
      const lineSum = round2(items.reduce((s, it) => s + (Number(it.line_total) || 0), 0));
      if (Math.abs(Number(total) || 0) < 0.005 && Math.abs(lineSum) >= 0.005) {
        const tax = Number(x.tax) || 0;
        const fromSub = x.subtotal != null && Math.abs(x.subtotal) >= 0.005 ? round2(Number(x.subtotal) + tax) : null;
        // lines printed ex GST (they add up to the subtotal, or to 10x the GST): add the GST
        const linesExGst = tax && (x.subtotal != null ? Math.abs(lineSum - x.subtotal) < 0.05 : Math.abs(lineSum - tax * 10) < 0.5);
        total = fromSub != null ? fromSub : round2(lineSum + (linesExGst ? tax : 0));
        x = { ...x, total, notes: [x.notes, `The total was read as $0 (probably the amount paid or still owing), so the invoice's charges were used: $${total.toFixed(2)}. Check it against the invoice.`].filter(Boolean).join(' ') };
      }
      const costs = allocateCosts(items, exGst(total, x.tax));
      const alreadyPaid = x.payment_status === 'paid';

      // Keep paid ticks and job assignments from an earlier reading of the same lines.
      const oldItems = db.prepare('SELECT * FROM items WHERE invoice_id = ?').all(id);
      const before = new Map(oldItems.map((o) => [norm(o.description), o]));
      const wasAllPaid = oldItems.length > 0 && oldItems.every((o) => o.paid);
      const oldAllocs = db.prepare(`SELECT allocations.*, items.description FROM allocations
        JOIN items ON items.id = allocations.item_id WHERE items.invoice_id = ?`).all(id);
      // Jobs that had the whole invoice keep the whole invoice, even if the lines are different now
      // (e.g. a hand-entered invoice gets its real file).
      const wholeJobs = [...new Set(oldAllocs.map((a) => a.job_uuid))].filter((job) =>
        oldItems.length && oldItems.every((o) => oldAllocs.some((a) => a.item_id === o.id && a.job_uuid === job && a.fraction >= 1 - EPS)));

      tx(() => {
        db.prepare(`UPDATE invoices SET status = 'ready', error = NULL,
            document_type = ?, supplier = ?, supplier_abn = ?, invoice_number = ?, invoice_date = ?,
            due_date = ?, currency = ?, subtotal = ?, tax = ?, total = ?, notes = ?, refs = ?, site_address = ?, customer_name = ?, purchase_kind = ?,
            pay_bsb = ?, pay_account = ?, pay_account_name = ?, bpay_biller = ?, bpay_ref = ?,
            category = CASE WHEN category_manual = 1 THEN category ELSE ? END
          WHERE id = ?`).run(
          x.document_type || null, x.supplier_name || null, x.supplier_abn || null, x.invoice_number || null,
          x.invoice_date || null, x.due_date || null, x.currency || null,
          x.subtotal ?? null, x.tax ?? null, round2(total), x.notes || null,
          JSON.stringify((x.references || []).filter(Boolean).slice(0, 20)), x.site_address || null, x.customer_name || null, x.purchase_kind || null,
          x.payment_bsb || null, x.payment_account_number || null, x.payment_account_name || null, x.bpay_biller_code || null, x.bpay_reference || null,
          invoiceCategory(items), id,
        );
        db.prepare('DELETE FROM allocations WHERE item_id IN (SELECT id FROM items WHERE invoice_id = ?)').run(id);
        db.prepare('DELETE FROM items WHERE invoice_id = ?').run(id);
        const ins = db.prepare(`INSERT INTO items
          (invoice_id, position, description, category, quantity, unit, unit_price, line_total, cost, paid, paid_at, job_ref)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const now = new Date().toISOString();
        items.forEach((it, i) => {
          const old = before.get(norm(it.description));
          const paid = alreadyPaid || wasAllPaid || !!(old && old.paid);
          ins.run(id, i, String(it.description).slice(0, 500), it.category || 'other',
            it.quantity ?? null, it.unit || null, it.unit_price ?? null, round2(it.line_total), costs[i],
            paid ? 1 : 0, paid ? (old?.paid_at || oldItems[0]?.paid_at || now) : null, it.job_reference ? String(it.job_reference).slice(0, 100) : null);
        });
        const newItems = db.prepare('SELECT id, description FROM items WHERE invoice_id = ?').all(id);
        const insA = db.prepare(`INSERT INTO allocations (item_id, job_uuid, fraction, category, mistake_reason, mistake_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (item_id, job_uuid) DO NOTHING`);
        // Whole-invoice jobs first (their tags come from their first old line)…
        for (const job of wholeJobs) {
          const sample = oldAllocs.find((a) => a.job_uuid === job);
          const allSameMk = oldAllocs.filter((a) => a.job_uuid === job).every((a) => a.mistake_reason === sample.mistake_reason);
          for (const it of newItems) insA.run(it.id, job, 1, sample.category, allSameMk ? sample.mistake_reason : null, allSameMk ? sample.mistake_at : null);
        }
        // …then shares of matching lines.
        const byDesc = new Map(newItems.map((r) => [norm(r.description), r.id]));
        for (const a of oldAllocs) {
          if (wholeJobs.includes(a.job_uuid)) continue;
          const itemId = byDesc.get(norm(a.description));
          if (itemId) insA.run(itemId, a.job_uuid, a.fraction, a.category, a.mistake_reason, a.mistake_at);
        }
      });
      return repo.getInvoice(id);
    },

    deleteInvoice(id) {
      const inv = repo.getInvoice(id);
      if (!inv) return;
      tx(() => {
        db.prepare('DELETE FROM allocations WHERE item_id IN (SELECT id FROM items WHERE invoice_id = ?)').run(id);
        db.prepare('DELETE FROM items WHERE invoice_id = ?').run(id);
        db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
      });
      if (inv.file_path) fs.rm(path.join(repo.filesDir, inv.file_path), { force: true }, () => {});
    },

    getItem(id) {
      return db.prepare('SELECT items.*, invoices.account_uuid FROM items JOIN invoices ON invoices.id = items.invoice_id WHERE items.id = ?').get(id);
    },

    /** Every read invoice of the business, for the Bills page: who, how much, which jobs, paid or not. */
    listBills(accountUUID) {
      const invs = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' ORDER BY COALESCE(invoice_date, created_at) DESC, id DESC`).all(accountUUID);
      if (!invs.length) return [];
      const ids = invs.map((i) => i.id).join(',');
      const paid = new Map(db.prepare(`SELECT invoice_id, COUNT(*) AS n, SUM(paid) AS p, MAX(paid_at) AS at FROM items WHERE invoice_id IN (${ids}) GROUP BY invoice_id`).all()
        .map((r) => [r.invoice_id, r]));
      const jobs = new Map();
      for (const r of db.prepare(`SELECT DISTINCT items.invoice_id, jobs.job_uuid, jobs.job_number FROM allocations JOIN items ON items.id = allocations.item_id
          LEFT JOIN jobs ON jobs.job_uuid = allocations.job_uuid WHERE items.invoice_id IN (${ids})`).all()) {
        if (!jobs.has(r.invoice_id)) jobs.set(r.invoice_id, []);
        jobs.get(r.invoice_id).push({ job_uuid: r.job_uuid, job_number: r.job_number });
      }
      return invs.map((i) => {
        const p = paid.get(i.id) || { n: 0, p: 0 };
        return {
          id: i.id, supplier: i.supplier, invoice_number: i.invoice_number, invoice_date: i.invoice_date, due_date: i.due_date,
          total: i.total, total_ex: exGst(i.total, i.tax), file_path: i.file_path, mime_type: i.mime_type, source: i.source,
          jobs: jobs.get(i.id) || [], in_stock: !!i.kept_as_stock, paid_at: p.at || null,
          movable: !(jobs.get(i.id) || []).length || ((jobs.get(i.id) || []).length === 1 && !!repo.wholeJobOf(i.id)),
          payment_state: !p.n ? 'unpaid' : p.p >= p.n ? 'paid' : p.p > 0 ? 'part' : 'unpaid',
          twin: p.p >= p.n && p.n ? null : (() => { const t = repo.twinOf(i, invs); return t && t.paid ? t : null; })(),
        };
      });
    },

    /** Statements the business made (newest first); invoice_ids parsed. */
    listSupplierStatements(accountUUID) {
      return db.prepare('SELECT * FROM supplier_statements WHERE account_key = ? ORDER BY id DESC').all(accountUUID ?? '')
        .map((r) => ({ ...r, invoice_ids: JSON.parse(r.invoice_ids || '[]') }));
    },
    getSupplierStatement(accountUUID, id) {
      const r = db.prepare('SELECT * FROM supplier_statements WHERE account_key = ? AND id = ?').get(accountUUID ?? '', Number(id));
      return r ? { ...r, invoice_ids: JSON.parse(r.invoice_ids || '[]') } : null;
    },
    createSupplierStatement(accountUUID, { supplier, dateFrom, dateTo, unpaidOnly, invoiceIds, total }) {
      const key = accountUUID ?? '';
      const n = (db.prepare('SELECT MAX(number) AS n FROM supplier_statements WHERE account_key = ?').get(key).n || 0) + 1;
      const r = db.prepare(`INSERT INTO supplier_statements (account_key, number, supplier, date_from, date_to, unpaid_only, invoice_ids, total)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(key, n, supplier, dateFrom || null, dateTo || null, unpaidOnly ? 1 : 0, JSON.stringify(invoiceIds), total);
      return Number(r.lastInsertRowid);
    },
    setSupplierStatementPaid(accountUUID, id, paidAt) {
      db.prepare('UPDATE supplier_statements SET paid_at = ? WHERE account_key = ? AND id = ?').run(paidAt, accountUUID ?? '', Number(id));
    },
    deleteSupplierStatement(accountUUID, id) {
      return db.prepare('DELETE FROM supplier_statements WHERE account_key = ? AND id = ?').run(accountUUID ?? '', Number(id)).changes > 0;
    },

    setInvoicePaid(id, paid) {
      db.prepare('UPDATE items SET paid = ?, paid_at = ? WHERE invoice_id = ?')
        .run(paid ? 1 : 0, paid ? new Date().toISOString() : null, id);
    },

    /** Change the invoice's default type by hand; kept when the invoice is read again. */
    setInvoiceCategory(id, category) {
      db.prepare('UPDATE invoices SET category = ?, category_manual = 1 WHERE id = ?').run(category, id);
    },

    /** Manual correction of a line; re-spreads the invoice total over the lines. */
    updateItem(id, { description, line_total }) {
      const item = repo.getItem(id);
      if (!item) return;
      db.prepare('UPDATE items SET description = COALESCE(?, description), line_total = COALESCE(?, line_total) WHERE id = ?')
        .run(description ?? null, line_total == null ? null : round2(line_total), id);
      repo.reallocate(item.invoice_id);
    },

    /** gst: 'incl' (the total includes GST: 1/11 of it), 'none' (no GST), or left out: GST keeps its share of the total. */
    updateInvoice(id, { supplier, invoice_number, total, gst }) {
      const old = repo.getInvoice(id);
      const t = total == null ? old.total : round2(total);
      let tax = old.tax;
      if (gst === 'none') { tax = 0; db.prepare('UPDATE invoices SET gst_ok = 1 WHERE id = ?').run(id); }
      else if (gst === 'incl') tax = t == null ? null : round2(t / 11);
      else if (total != null && old.tax != null) tax = old.total ? round2(old.tax * (t / old.total)) : round2(t / 11);
      db.prepare(`UPDATE invoices SET supplier = COALESCE(?, supplier), invoice_number = COALESCE(?, invoice_number),
          total = COALESCE(?, total), tax = ?, subtotal = CASE WHEN ? IS NULL OR ? IS NULL THEN subtotal ELSE ? END WHERE id = ?`)
        .run(supplier ?? null, invoice_number ?? null, total == null ? null : t, tax, t, tax, t == null || tax == null ? null : round2(t - tax), id);
      repo.reallocate(id);
    },

    reallocate(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      const items = db.prepare('SELECT * FROM items WHERE invoice_id = ? ORDER BY position, id').all(invoiceId);
      const costs = allocateCosts(items, exGst(inv.total, inv.tax));
      const upd = db.prepare('UPDATE items SET cost = ? WHERE id = ?');
      items.forEach((it, i) => upd.run(costs[i], it.id));
    },

    // ---------- assigning to jobs ----------

    /** Fraction of a line not assigned to any job. */
    leftOf(itemId) {
      return Math.max(0, 1 - db.prepare('SELECT COALESCE(SUM(fraction), 0) AS f FROM allocations WHERE item_id = ?').get(itemId).f);
    },

    getShare(itemId, jobUUID) {
      return db.prepare('SELECT * FROM allocations WHERE item_id = ? AND job_uuid = ?').get(itemId, jobUUID);
    },

    /**
     * Set a job's share of a line (0..1). 0 removes it. `fields` may set the type and
     * screw-up tag for this share. Fails if the jobs together would get more than the line.
     */
    setShare(itemId, jobUUID, fraction, fields = {}) {
      if (!(fraction >= 0)) throw fail('Amount cannot be negative');
      if (fraction > EPS && repo.isStockJob(jobUUID)) throw fail('This is a stock order job, so it doesn\u2019t take costs. Add items to the job that uses them.');
      const others = db.prepare('SELECT COALESCE(SUM(fraction), 0) AS f FROM allocations WHERE item_id = ? AND job_uuid != ?').get(itemId, jobUUID).f;
      if (fraction + others > 1 + EPS) throw fail('That is more than is left on this line', 400, { left: Math.max(0, 1 - others) });
      if (fraction <= EPS) { db.prepare('DELETE FROM allocations WHERE item_id = ? AND job_uuid = ?').run(itemId, jobUUID); return; }
      const item = repo.getItem(itemId);
      const category = fields.category || repo.getShare(itemId, jobUUID)?.category || repo.getInvoice(item.invoice_id)?.category || 'materials';
      db.prepare(`INSERT INTO allocations (item_id, job_uuid, fraction, category) VALUES (?, ?, ?, ?)
        ON CONFLICT (item_id, job_uuid) DO UPDATE SET fraction = excluded.fraction, category = excluded.category`)
        .run(itemId, jobUUID, Math.min(1, fraction), category);
      if (fields.mistake_reason !== undefined) repo.setShareFields(itemId, jobUUID, { mistake_reason: fields.mistake_reason });
    },

    /** Add more of a line to a job (on top of what it already has). */
    addShare(itemId, jobUUID, extra, fields = {}) {
      const mine = repo.getShare(itemId, jobUUID)?.fraction || 0;
      repo.setShare(itemId, jobUUID, mine + extra, fields);
    },

    /** Give a job everything that's still left on an invoice. */
    assignWhole(invoiceId, jobUUID, fields = {}) {
      if (repo.isStockJob(jobUUID)) { repo.linkToStock(invoiceId, jobUUID); return; }
      tx(() => {
        // a whole invoice moved out of stock onto a job is that job's cost, not stock any more
        if (!repo.jobsOnInvoice(invoiceId).length) db.prepare('UPDATE invoices SET kept_as_stock = 0, stock_job_uuid = NULL WHERE id = ?').run(invoiceId);
        for (const it of db.prepare('SELECT id FROM items WHERE invoice_id = ?').all(invoiceId)) {
          const left = repo.leftOf(it.id);
          if (left > EPS) repo.addShare(it.id, jobUUID, left, fields);
        }
        db.prepare('UPDATE invoices SET suggested_job_uuid = NULL, suggestion_reason = NULL, diary_pending = 1 WHERE id = ?').run(invoiceId);
      });
    },

    setShareFields(itemId, jobUUID, { category, mistake_reason }) {
      if (category !== undefined) db.prepare('UPDATE allocations SET category = ? WHERE item_id = ? AND job_uuid = ?').run(category, itemId, jobUUID);
      if (mistake_reason !== undefined) {
        db.prepare('UPDATE allocations SET mistake_reason = ?, mistake_at = ? WHERE item_id = ? AND job_uuid = ?')
          .run(mistake_reason || null, mistake_reason ? new Date().toISOString() : null, itemId, jobUUID);
      }
    },

    /** Set type / screw-up on all of a job's shares of an invoice. */
    setInvoiceShareFields(invoiceId, jobUUID, fields) {
      for (const it of db.prepare('SELECT id FROM items WHERE invoice_id = ?').all(invoiceId)) repo.setShareFields(it.id, jobUUID, fields);
    },

    /** Take a job's shares of an invoice off it; they become "not assigned yet" again. */
    removeFromJob(invoiceId, jobUUID) {
      db.prepare('DELETE FROM allocations WHERE job_uuid = ? AND item_id IN (SELECT id FROM items WHERE invoice_id = ?)').run(jobUUID, invoiceId);
    },

    /** Jobs with a share of this invoice. */
    jobsOnInvoice(invoiceId) {
      return db.prepare(`SELECT DISTINCT allocations.job_uuid, jobs.job_number, jobs.job_title FROM allocations
        JOIN items ON items.id = allocations.item_id LEFT JOIN jobs ON jobs.job_uuid = allocations.job_uuid
        WHERE items.invoice_id = ?`).all(invoiceId);
    },

    /** Assign an invoice uploaded or typed on a job to that job, once it has been read. */
    assignToOrigin(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv || !inv.origin_job_uuid || inv.status !== 'ready') return;
      const hasAny = db.prepare('SELECT 1 FROM allocations JOIN items ON items.id = allocations.item_id WHERE items.invoice_id = ? LIMIT 1').get(invoiceId);
      if (!hasAny) repo.assignWhole(invoiceId, inv.origin_job_uuid, { category: inv.category });
    },

    // ---------- suggestions ----------

    /**
     * Guess which job an emailed invoice is for: a job number in the email subject/text,
     * the invoice's references or the file name, or the site address. Stores the best
     * guess (only if it's clear) with the reason.
     */
    /**
     * The jobs an invoice mentions by job number (subject, references, file name, email, and each line's job reference),
     * for invoices covering several jobs: [{ job_uuid, job_number, job_title, lines: [item ids that name it] }]
     */
    jobsMentioned(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv) return [];
      const items = db.prepare('SELECT id, job_ref, description FROM items WHERE invoice_id = ?').all(invoiceId);
      const text = [inv.email_subject, parseJson(inv.refs, []).join(' | '), inv.file_name, inv.email_text].filter(Boolean).join(' | ');
      const out = [];
      for (const j of repo._withoutSplitParts(db.prepare('SELECT * FROM jobs WHERE account_uuid IS ? AND job_number IS NOT NULL').all(inv.account_uuid))) {
        const num = String(j.job_number).trim().replace(/[^0-9a-z]/gi, '');
        if (num.length < 4 || (j.stock_manual != null ? j.stock_manual : j.stock_auto)) continue;
        const re = new RegExp(`(^|[^0-9])${num}([^0-9]|$)`, 'i');
        const lines = items.filter((it) => re.test(`${it.job_ref || ''} ${it.description || ''}`)).map((it) => it.id);
        if (lines.length || re.test(text)) out.push({ job_uuid: j.job_uuid, job_number: j.job_number, job_title: j.job_title, lines });
      }
      return out;
    },
    suggestJob(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv || inv.status !== 'ready') return null;
      const dismissed = new Set(parseJson(inv.dismissed_jobs, []));
      // A job number written on the invoice counts for any job (also completed ones);
      // a matching address only for jobs still open.
      const jobs = db.prepare(`SELECT * FROM jobs WHERE account_uuid IS ? AND job_number IS NOT NULL`).all(inv.account_uuid)
        .filter((j) => !dismissed.has(j.job_uuid));
      const isOpen = (j) => ['Quote', 'Work Order'].includes(j.sm8_status || 'Work Order');
      const activeJobs = repo._withoutSplitParts(jobs);
      const places = [
        ['the email subject', inv.email_subject],
        ['the invoice reference', parseJson(inv.refs, []).join(' | ')],
        ['the file name', inv.file_name],
        ['the email', inv.email_text],
      ];
      // Addresses printed on the invoice: the site / delivery address, and any written in a reference (e.g. the PO field).
      const invAddrs = [
        ...addressKeys(inv.site_address).map((a) => ({ ...a, where: 'site' })),
        ...parseJson(inv.refs, []).flatMap((r) => addressKeys(r).map((a) => ({ ...a, where: 'ref' }))),
      ];
      // Same number and street, and – when both show a suburb – the same suburb ("3 Ormonde Rd, Ferntree Gully" isn't "3 Ormonde Rd, Ormond").
      const addressMatch = (j) => {
        const jobAddr = addressKey(j.job_title);
        if (!jobAddr) return null;
        const sub = jobSuburb(j.job_address);
        return invAddrs.find((a) => a.number === jobAddr.number && a.street === jobAddr.street
          && (!sub || !a.rest || a.rest.includes(sub) || sub.includes(a.rest))) || null;
      };
      // Customer name: a distinctive word of the job's client (e.g. a surname) printed on the invoice as the
      // customer, site or reference. Words shared by several open jobs (e.g. your own business name) don't count.
      const nameText = ' ' + [inv.customer_name, inv.site_address, parseJson(inv.refs, []).join(' '), inv.email_subject].filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
      const openJobs = activeJobs.filter((j) => isOpen(j) && !(j.stock_manual != null ? j.stock_manual : j.stock_auto));
      const tokenJobs = new Map();
      for (const j of openJobs) for (const t of new Set(nameTokens(j.client_name))) tokenJobs.set(t, (tokenJobs.get(t) || 0) + 1);
      const nameMatch = (j) => {
        const toks = nameTokens(j.client_name).filter((t) => (tokenJobs.get(t) || 0) <= 2);
        if (!toks.length) return null;
        const hit = toks.filter((t) => nameText.includes(' ' + t + ' '));
        // all its words, or the last one (a surname, 4+ letters) – a first name alone isn't enough
        const last = toks[toks.length - 1];
        return hit.length && (hit.length === toks.length || (toks.length <= 3 && last.length >= 4 && hit.includes(last))) ? hit : null;
      };
      const scored = [];
      for (const j of activeJobs) {
        const num = String(j.job_number).trim();
        let best = null;
        if (num.length >= 3) {
          const re = new RegExp(`(^|[^0-9])${num.replace(/[^0-9a-z]/gi, '')}([^0-9]|$)`, 'i');
          for (const [where, text] of places) if (text && re.test(text)) { best = { score: 3, reason: `Found “${num}” in ${where}` }; break; }
        }
        const addr = !best && isOpen(j) ? addressMatch(j) : null;
        if (addr) {
          best = { score: 2, reason: `${addr.where === 'ref' ? 'The reference' : 'The site address'} “${addr.text.slice(0, 80)}” matches the job's address ${String(j.job_address || j.job_title).replace(/\n/g, ', ').slice(0, 80)}` };
        }
        if (!best && isOpen(j) && openJobs.includes(j)) {
          const hit = nameMatch(j);
          if (hit) best = { score: 1, reason: `Customer “${hit.join(' ')}” matches the client ${j.client_name}` };
        }
        if (best) scored.push({ job: j, ...best });
      }
      scored.sort((a, b) => b.score - a.score);
      const top = scored[0];
      const clear = top && !(scored[1] && scored[1].score === top.score);
      db.prepare('UPDATE invoices SET suggested_job_uuid = ?, suggestion_reason = ? WHERE id = ?')
        .run(clear ? top.job.job_uuid : null, clear ? top.reason : null, invoiceId);
      return clear ? top.job.job_uuid : null;
    },

    // ---------- price history: what each item has cost on a supplier's invoices ----------

    /** Suppliers with read invoices, most invoices first: [{ supplier, invoices, lines }] */
    priceSuppliers(accountUUID) {
      const rows = db.prepare(`SELECT invoices.supplier, invoices.id, COUNT(items.id) AS n FROM invoices JOIN items ON items.invoice_id = invoices.id
          WHERE invoices.account_uuid IS ? AND invoices.status = 'ready' AND invoices.supplier IS NOT NULL
            AND COALESCE(invoices.document_type, '') NOT IN ('credit_note', 'quote', 'statement', 'remittance') GROUP BY invoices.id`).all(accountUUID);
      const by = new Map();
      for (const r of rows) {
        const k = supplierKey(r.supplier);
        if (!k) continue;
        const e = by.get(k) || { names: new Map(), invoices: 0, lines: 0 };
        e.names.set(r.supplier, (e.names.get(r.supplier) || 0) + 1);
        e.invoices++; e.lines += r.n;
        by.set(k, e);
      }
      return [...by.values()].map((e) => ({ supplier: [...e.names.entries()].sort((a, b) => b[1] - a[1])[0][0], invoices: e.invoices, lines: e.lines }))
        .sort((a, b) => b.invoices - a.invoices || a.supplier.localeCompare(b.supplier));
    },

    /**
     * One row per item bought from this supplier, with every purchase: unit price ex GST (what was actually charged:
     * the line total / quantity, so line discounts count), date, invoice and job. Items are grouped by their
     * description, ignoring capitals, spaces and punctuation.
     */
    priceHistory(accountUUID, supplier) {
      const key = supplierKey(supplier);
      if (!key) return { supplier, items: [], invoices: 0 };
      const invs = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND supplier IS NOT NULL
          AND COALESCE(document_type, '') NOT IN ('credit_note', 'quote', 'statement', 'remittance')`).all(accountUUID)
        .filter((i) => sameSupplier(supplierKey(i.supplier), key));
      // the same invoice read twice counts once
      const seen = new Set();
      const list = [];
      for (const i of invs.sort((a, b) => a.id - b.id)) {
        if (i.invoice_number) {
          const k = invoiceNumberKey(i.invoice_number);
          if (seen.has(k)) continue;
          seen.add(k);
        }
        list.push(i);
      }
      const ids = list.map((i) => i.id);
      if (!ids.length) return { supplier, items: [], invoices: 0 };
      const items = db.prepare(`SELECT * FROM items WHERE invoice_id IN (${ids.join(',')}) ORDER BY invoice_id, position, id`).all();
      const jobs = new Map();
      for (const r of db.prepare(`SELECT allocations.item_id, jobs.job_uuid, jobs.job_number FROM allocations JOIN jobs ON jobs.job_uuid = allocations.job_uuid
          JOIN items ON items.id = allocations.item_id WHERE items.invoice_id IN (${ids.join(',')})`).all()) {
        if (!jobs.has(r.item_id)) jobs.set(r.item_id, []);
        jobs.get(r.item_id).push({ job_uuid: r.job_uuid, job_number: r.job_number });
      }
      const byInv = new Map(list.map((i) => [i.id, i]));
      // Are the invoice's lines printed with GST in them? Compare what they add up to with the subtotal and the total.
      const gstFactor = new Map();
      for (const i of list) {
        const sum = items.filter((it) => it.invoice_id === i.id).reduce((a, it) => a + (Number(it.line_total) || 0), 0);
        const tax = Number(i.tax) || 0, total = Number(i.total), sub = i.subtotal != null ? Number(i.subtotal) : total - tax;
        gstFactor.set(i.id, tax > 0 && isFinite(total) && Math.abs(sum - total) + 0.005 < Math.abs(sum - sub) ? (total - tax) / total : 1);
      }
      const groups = new Map();
      for (const it of items) {
        const desc = String(it.description || '').trim();
        const k = desc.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const lt = Number(it.line_total);
        if (!k || !isFinite(lt) || lt <= 0) continue; // no price, or a credit / discount line
        const inv = byInv.get(it.invoice_id);
        const qty = Number(it.quantity) > 0 ? Number(it.quantity) : null;
        const unit = qty ? lt / qty : (Number(it.unit_price) > 0 ? Number(it.unit_price) : lt);
        const g = groups.get(k) || { names: new Map(), buys: [] };
        g.names.set(desc, (g.names.get(desc) || 0) + 1);
        g.buys.push({
          invoice_id: inv.id, invoice_number: inv.invoice_number, date: inv.invoice_date || String(inv.created_at || '').slice(0, 10) || null,
          mime_type: inv.mime_type, has_file: !!inv.file_path, quantity: qty, unit: it.unit || null,
          price: round2(unit * gstFactor.get(inv.id)), line_total: round2(lt * gstFactor.get(inv.id)), jobs: jobs.get(it.id) || [],
        });
        groups.set(k, g);
      }
      const pct = (a, b) => (b ? Math.round((a - b) / b * 1000) / 10 : null);
      const out = [...groups.values()].map((g) => {
        const buys = g.buys.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.invoice_id - b.invoice_id);
        const last = buys[buys.length - 1];
        const prices = buys.map((b) => b.price);
        // the last time the price was different from now
        const before = [...buys].reverse().find((b) => Math.abs(b.price - last.price) >= 0.01);
        return {
          item: [...g.names.entries()].sort((a, b) => b[1] - a[1])[0][0],
          times: buys.length,
          quantity: Math.round(buys.reduce((a, b) => a + (b.quantity || 1), 0) * 1000) / 1000,
          last_price: last.price, last_date: last.date, last_unit: last.unit,
          low: Math.min(...prices), high: Math.max(...prices),
          change: before ? { from: before.price, date: before.date, pct: pct(last.price, before.price) } : null,
          spent: round2(buys.reduce((a, b) => a + b.line_total, 0)),
          buys: buys.reverse(),
        };
      }).sort((a, b) => b.times - a.times || String(b.last_date || '').localeCompare(String(a.last_date || '')) || a.item.localeCompare(b.item));
      return { supplier, invoices: list.length, items: out };
    },

    /** "Not this job": forget the suggestion and don't suggest that job again for this invoice. */
    dismissSuggestion(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv) return;
      const dismissed = new Set(parseJson(inv.dismissed_jobs, []));
      if (inv.suggested_job_uuid) dismissed.add(inv.suggested_job_uuid);
      db.prepare('UPDATE invoices SET suggested_job_uuid = NULL, suggestion_reason = NULL, dismissed_jobs = ? WHERE id = ?')
        .run(JSON.stringify([...dismissed]), invoiceId);
      repo.suggestJob(invoiceId);
    },

    /** Leave an invoice unassigned on purpose (stock); it stops showing as new in the inbox. */
    // ----- approvals from the Inbox (can be undone) -----
    markApproved(invoiceId, jobUUID) {
      db.prepare("UPDATE invoices SET approved_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), approved_job_uuid = ? WHERE id = ?").run(jobUUID || null, invoiceId);
    },
    listRecentlyApproved(accountUUID, days = 14) {
      return db.prepare(`SELECT invoices.*, jobs.job_number, jobs.job_title, jobs.client_name AS job_client, jobs.job_address FROM invoices LEFT JOIN jobs ON jobs.job_uuid = invoices.approved_job_uuid
        WHERE invoices.account_uuid IS ? AND approved_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?) ORDER BY approved_at DESC LIMIT 30`)
        .all(accountUUID, `-${days} days`).map((i) => ({
          id: i.id, supplier: i.supplier, invoice_number: i.invoice_number, invoice_date: i.invoice_date, total: i.total, total_ex: exGst(i.total, i.tax),
          approved_at: i.approved_at, job_uuid: i.approved_job_uuid, job_number: i.job_number, job_title: i.job_title, to_stock: !i.approved_job_uuid,
          stock_job_number: !i.approved_job_uuid && i.stock_job_uuid ? (repo.getJob(i.stock_job_uuid) || {}).job_number || null : null,
          movable: !repo.jobsOnInvoice(i.id).length || !!repo.wholeJobOf(i.id),
          file_path: i.file_path, mime_type: i.mime_type, possible_duplicate: repo.possibleDuplicate(i),
          search: searchText(i, i.approved_job_uuid ? { job_number: i.job_number, job_title: i.job_title, client_name: i.job_client, job_address: i.job_address } : null),
        }));
    },
    /** Move a whole invoice from its job (or stock) to another job, or to stock when jobUUID is null. */
    moveWhole(invoiceId, fromJobUUID, jobUUID) {
      const inv = repo.getInvoice(invoiceId);
      tx(() => {
        if (fromJobUUID) repo.removeFromJob(invoiceId, fromJobUUID);
        db.prepare('UPDATE invoices SET kept_as_stock = 0, stock_job_uuid = NULL WHERE id = ?').run(invoiceId);
        if (jobUUID) repo.assignWhole(invoiceId, jobUUID, { category: inv.category });
        else repo.keepAsStock(invoiceId);
        repo.markApproved(invoiceId, jobUUID && !repo.isStockJob(jobUUID) ? jobUUID : null);
      });
    },
    /** Put an approved invoice back in the Inbox. */
    undoApproval(invoiceId) {
      const inv = repo.getInvoice(invoiceId);
      if (!inv || !inv.approved_at) return null;
      tx(() => {
        if (inv.approved_job_uuid) repo.removeFromJob(invoiceId, inv.approved_job_uuid);
        db.prepare('UPDATE invoices SET kept_as_stock = 0, stock_job_uuid = NULL, approved_at = NULL, approved_job_uuid = NULL WHERE id = ?').run(invoiceId);
      });
      return inv;
    },

    /**
     * Another invoice that looks like the same bill: same supplier and invoice number, or
     * (when a number is missing) same supplier, amount and date. Says which job(s) it's on.
     */
    possibleDuplicate(inv) {
      if (!inv || !inv.supplier) return null;
      const sup = String(inv.supplier).trim().toLowerCase();
      const others = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND id != ? AND status = 'ready' AND LOWER(TRIM(supplier)) = ?`).all(inv.account_uuid, inv.id, sup);
      let match = null; let reason = null;
      if (inv.invoice_number) {
        // "INV-00003379" and "3379" are the same number
        const norm = (n) => String(n).replace(/\D/g, '').replace(/^0+/, '') || String(n).toLowerCase().replace(/[^0-9a-z]/g, '');
        match = others.find((o) => o.invoice_number && norm(o.invoice_number) === norm(inv.invoice_number));
        if (match) reason = 'same supplier and invoice number';
      }
      if (!match && inv.total != null) {
        match = others.find((o) => o.total != null && Math.abs(o.total - inv.total) < 0.01 && (o.invoice_date || null) === (inv.invoice_date || null)
          && (!o.invoice_number || !inv.invoice_number));
        if (match) reason = 'same supplier, amount and date';
      }
      if (!match) return null;
      const jobs = repo.jobsOnInvoice(match.id).map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number }));
      return { id: match.id, invoice_number: match.invoice_number, reason, jobs, in_stock: !!match.kept_as_stock, in_inbox: !jobs.length && !match.kept_as_stock };
    },

    /**
     * The same bill already in Job Costs: the identical file, or the same supplier, invoice number and amount.
     * Says whether that copy is paid and where it is. Used to stop a second copy coming in, and to flag old ones.
     */
    twinOf(inv, pool = null) {
      if (!inv) return null;
      const others = pool ? pool.filter((o) => o.id !== inv.id && o.status === 'ready')
        : db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND id != ? AND status = 'ready'`).all(inv.account_uuid, inv.id);
      let match = inv.file_hash ? others.find((o) => o.file_hash === inv.file_hash) : null;
      let reason = match ? 'the same file' : null;
      if (!match && inv.supplier && inv.invoice_number && inv.total != null) {
        const sup = supplierKey(inv.supplier); const num = invoiceNumberKey(inv.invoice_number);
        match = others.find((o) => o.invoice_number && o.total != null && invoiceNumberKey(o.invoice_number) === num
          && Math.abs(Math.round(o.total * 100) - Math.round(inv.total * 100)) <= 1 && sameSupplier(supplierKey(o.supplier), sup));
        if (match) reason = 'same supplier, invoice number and amount';
      }
      if (!match) return null;
      const p = db.prepare('SELECT COUNT(*) AS n, SUM(paid) AS p, MAX(paid_at) AS at FROM items WHERE invoice_id = ?').get(match.id);
      const jobs = repo.jobsOnInvoice(match.id).map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number }));
      return { id: match.id, supplier: match.supplier, invoice_number: match.invoice_number, total: match.total, reason,
        paid: p.n > 0 && p.p >= p.n, paid_at: p.n > 0 && p.p >= p.n ? p.at : null, jobs, in_stock: !!match.kept_as_stock };
    },
    /** A second copy that came in: kept out of the costs, with the reason shown (Delete removes it). */
    blockDuplicate(id, message) {
      db.prepare("UPDATE invoices SET status = 'error', error = ? WHERE id = ?").run(String(message).slice(0, 500), id);
    },
    setFileHash(id, hash) {
      db.prepare('UPDATE invoices SET file_hash = ? WHERE id = ?').run(hash, id);
    },

    keepAsStock(invoiceId) {
      db.prepare('UPDATE invoices SET kept_as_stock = 1, suggested_job_uuid = NULL, suggestion_reason = NULL WHERE id = ?').run(invoiceId);
    },

    // ---------- reading it all back ----------

    /** Allocations of the given invoices, with job numbers, grouped by line. */
    _allocsByItem(invoiceIds) {
      const map = new Map();
      if (!invoiceIds.length) return map;
      const rows = db.prepare(`SELECT allocations.*, jobs.job_number, jobs.job_title FROM allocations
        JOIN items ON items.id = allocations.item_id LEFT JOIN jobs ON jobs.job_uuid = allocations.job_uuid
        WHERE items.invoice_id IN (${invoiceIds.map(Number).join(',')}) ORDER BY allocations.created_at, allocations.id`).all();
      for (const a of rows) (map.get(a.item_id) || map.set(a.item_id, []).get(a.item_id)).push(a);
      return map;
    },

    /** Where a line went: every job with a share, and what's left. */
    _trace(item, list, jobUUID) {
      const q = Number(item.quantity) > 0 ? Number(item.quantity) : null;
      const taken = list.reduce((s, a) => s + a.fraction, 0);
      return {
        quantity: q,
        jobs: list.map((a) => ({
          job_uuid: a.job_uuid, job_number: a.job_number, job_title: a.job_title, this_job: a.job_uuid === jobUUID,
          share: a.fraction, quantity: q ? round3(a.fraction * q) : null, amount: round2(a.fraction * item.cost),
        })),
        left: Math.max(0, 1 - taken),
        left_quantity: q ? round3(Math.max(0, 1 - taken) * q) : null,
        left_amount: round2(Math.max(0, 1 - taken) * item.cost),
      };
    },

    /** Everything the job card needs: this job's share of each invoice, and totals. */
    getJobSummary(jobUUID) {
      if (repo.isStockJob(jobUUID)) return repo.getStockSummary(jobUUID);
      const job = repo.getJob(jobUUID);
      // Invoices with a share on this job, plus uploads from this job still being read.
      const invoices = db.prepare(`SELECT * FROM invoices
          WHERE id IN (SELECT items.invoice_id FROM allocations JOIN items ON items.id = allocations.item_id WHERE allocations.job_uuid = ?)
             OR (origin_job_uuid = ? AND (status = 'error' OR NOT EXISTS (SELECT 1 FROM items WHERE items.invoice_id = invoices.id)))
          ORDER BY COALESCE(invoice_date, created_at) DESC, id DESC`).all(jobUUID, jobUUID);
      const ids = invoices.map((i) => i.id);
      const items = ids.length ? db.prepare(`SELECT * FROM items WHERE invoice_id IN (${ids.join(',')}) ORDER BY position, id`).all() : [];
      const allocs = repo._allocsByItem(ids);
      const itemsByInvoice = new Map(ids.map((id) => [id, []]));
      for (const it of items) itemsByInvoice.get(it.invoice_id).push(it);

      const totals = { total: 0, paid: 0, outstanding: 0, tax: 0, invoiceCount: 0, processing: 0, errors: 0, mistakes: 0 };
      const byReason = {};
      const bySupplier = {};
      const byCategory = {};
      const seen = new Map();

      const outInvoices = invoices.map((inv) => {
        const all = itemsByInvoice.get(inv.id) || [];
        const lines = [];
        const otherLines = [];
        for (const it of all) {
          const list = allocs.get(it.id) || [];
          const mine = list.find((a) => a.job_uuid === jobUUID);
          const trace = repo._trace(it, list, jobUUID);
          const base = { ...it, paid: !!it.paid, line_cost: it.cost, trace };
          if (mine) {
            lines.push({
              ...base, share: mine.fraction, share_quantity: trace.quantity ? round3(mine.fraction * trace.quantity) : null,
              cost: round2(it.cost * mine.fraction), category: mine.category || inv.category || 'materials', item_category: it.category || null,
              mistake_reason: mine.mistake_reason, mistake_at: mine.mistake_at,
            });
          } else otherLines.push(base);
        }
        const total = round2(lines.reduce((s, l) => s + l.cost, 0));
        const paid = round2(lines.filter((l) => l.paid).reduce((s, l) => s + l.cost, 0));
        let duplicateOf = null; let twin = null;
        if (inv.status === 'ready') {
          // the same bill twice: the paid copy counts (or the first one); the other is flagged and not counted
          const t = repo.twinOf(inv);
          if (t) {
            const mePaid = all.length > 0 && all.every((it) => it.paid);
            const keepOther = t.paid !== mePaid ? t.paid : t.id < inv.id;
            if (keepOther) { duplicateOf = t.id; twin = t; }
          }
          if (!duplicateOf && inv.invoice_number) {
            const key = `${supplierKey(inv.supplier)}|${invoiceNumberKey(inv.invoice_number)}`;
            if (seen.has(key)) duplicateOf = seen.get(key); else seen.set(key, inv.id);
          }
        }
        if (inv.status === 'processing') totals.processing++;
        if (inv.status === 'error') totals.errors++;
        if (inv.status === 'ready' && !duplicateOf && lines.length) {
          totals.invoiceCount++;
          totals.total += total;
          totals.paid += paid;
          const ex = exGst(inv.total, inv.tax);
          totals.tax += ex ? (Number(inv.tax) || 0) * (total / ex) : 0;
          const s = inv.supplier || 'Unknown supplier';
          bySupplier[s] = bySupplier[s] || { total: 0, paid: 0 };
          bySupplier[s].total += total;
          bySupplier[s].paid += paid;
          for (const l of lines) {
            if (l.mistake_reason) {
              totals.mistakes += l.cost;
              byReason[l.mistake_reason] = byReason[l.mistake_reason] || { total: 0, paid: 0, count: 0 };
              byReason[l.mistake_reason].total += l.cost;
              byReason[l.mistake_reason].count++;
              if (l.paid) byReason[l.mistake_reason].paid += l.cost;
            }
            byCategory[l.category] = byCategory[l.category] || { total: 0, paid: 0 };
            byCategory[l.category].total += l.cost;
            if (l.paid) byCategory[l.category].paid += l.cost;
          }
        }
        const cats = [...new Set(lines.map((l) => l.category))];
        return {
          ...inv,
          in_diary: !!((inv.sm8_attachment_uuid || inv.sm8_note_uuid) && !inv.sm8_missing),
          diary_missing: !!inv.sm8_missing,
          total_ex: exGst(inv.total, inv.tax),
          refs: parseJson(inv.refs, []),
          price_check: parseJson(inv.price_check, null),
          items: lines,
          other_lines: otherLines,
          job_total: total,
          whole: all.length > 0 && lines.length === all.length && lines.every((l) => l.share >= 1 - EPS),
          from_stock: lines.some((l) => l.share < 1 - EPS || l.trace.jobs.length > 1),
          category: cats.length === 1 ? cats[0] : (cats.length ? 'mixed' : inv.category),
          other_jobs: [...new Map(all.flatMap((it) => (allocs.get(it.id) || []).filter((a) => a.job_uuid !== jobUUID))
            .map((a) => [a.job_uuid, { job_number: a.job_number, job_title: a.job_title }])).values()],
          paid_amount: paid,
          outstanding: round2(total - paid),
          mistake_amount: round2(lines.filter((l) => l.mistake_reason).reduce((s, l) => s + l.cost, 0)),
          mistake_state: !lines.length || !lines.some((l) => l.mistake_reason) ? 'none' : lines.every((l) => l.mistake_reason) ? 'all' : 'part',
          // Paid is about the supplier's bill, so it looks at every line of the invoice.
          payment_state: !all.length ? 'unpaid' : all.every((l) => l.paid) ? 'paid' : all.some((l) => l.paid) ? 'part' : 'unpaid',
          duplicate_of: duplicateOf, twin,
          // No GST found on a bill with money on it: the job counts the whole total, so ask if it really has none.
          gst_unsure: inv.status === 'ready' && !inv.gst_ok && !(Number(inv.tax) > 0) && Number(inv.total) > 0 && lines.length > 0,
        };
      });

      totals.gstUnsure = outInvoices.filter((i) => i.gst_unsure && !i.duplicate_of).length;
      totals.total = round2(totals.total);
      totals.paid = round2(totals.paid);
      totals.tax = round2(totals.tax);
      totals.outstanding = round2(totals.total - totals.paid);
      const roundMap = (m) => Object.entries(m)
        .map(([name, v]) => ({ name, total: round2(v.total), paid: round2(v.paid), outstanding: round2(v.total - v.paid), ...(v.count != null ? { count: v.count } : {}) }))
        .sort((a, b) => b.total - a.total);

      const quote = job && job.quote_amount != null ? job.quote_amount : null;
      totals.quote = quote;
      totals.margin = quote != null ? round2(quote - totals.total) : null;
      totals.marginPct = quote ? Math.round((quote - totals.total) / quote * 1000) / 10 : null;
      // "Should have cost": the same job done again without the screw-ups.
      totals.mistakes = round2(totals.mistakes);
      totals.cleanTotal = round2(totals.total - totals.mistakes);
      totals.mistakePct = totals.total ? Math.round(totals.mistakes / totals.total * 1000) / 10 : 0;
      totals.cleanMargin = quote != null ? round2(quote - totals.cleanTotal) : null;
      totals.cleanMarginPct = quote ? Math.round((quote - totals.cleanTotal) / quote * 1000) / 10 : null;

      return { job, totals, invoices: outInvoices, bySupplier: roundMap(bySupplier), byCategory: roundMap(byCategory), byReason: roundMap(byReason), suggestions: repo._suggestionsFor(jobUUID) };
    },

    _suggestionsFor(jobUUID) {
      return db.prepare(`SELECT * FROM invoices WHERE suggested_job_uuid = ? AND status = 'ready'
          AND NOT EXISTS (SELECT 1 FROM allocations JOIN items ON items.id = allocations.item_id WHERE items.invoice_id = invoices.id)
          ORDER BY id DESC`).all(jobUUID)
        .map((i) => ({ id: i.id, supplier: i.supplier, invoice_number: i.invoice_number, invoice_date: i.invoice_date, total: i.total,
          total_ex: exGst(i.total, i.tax), category: i.category, reason: i.suggestion_reason }));
    },

    /** A stock order job: what was bought on it, which jobs took it, and what's left. */
    getStockSummary(jobUUID) {
      const job = repo.getJob(jobUUID);
      const invoices = db.prepare(`SELECT * FROM invoices WHERE stock_job_uuid = ?
          OR (origin_job_uuid = ? AND NOT EXISTS (SELECT 1 FROM items WHERE items.invoice_id = invoices.id))
          ORDER BY COALESCE(invoice_date, created_at) DESC, id DESC`).all(jobUUID, jobUUID);
      const ids = invoices.map((i) => i.id);
      const items = ids.length ? db.prepare(`SELECT * FROM items WHERE invoice_id IN (${ids.join(',')}) ORDER BY position, id`).all() : [];
      const allocs = repo._allocsByItem(ids);
      const totals = { bought: 0, used: 0, left: 0, paid: 0, outstanding: 0, invoiceCount: 0, processing: 0, errors: 0, jobs: new Set() };
      const out = invoices.map((inv) => {
        const lines = items.filter((it) => it.invoice_id === inv.id).map((it) => {
          const trace = repo._trace(it, allocs.get(it.id) || [], jobUUID);
          for (const j of trace.jobs) totals.jobs.add(j.job_uuid);
          return { ...it, paid: !!it.paid, line_cost: it.cost, cost: it.cost, trace };
        });
        const used = round2(lines.reduce((s, l) => s + l.trace.jobs.reduce((t, j) => t + j.amount, 0), 0));
        const left = round2(lines.reduce((s, l) => s + l.trace.left_amount, 0));
        const paid = lines.length > 0 && lines.every((l) => l.paid);
        if (inv.status === 'processing') totals.processing++;
        if (inv.status === 'error') totals.errors++;
        if (inv.status === 'ready') {
          totals.invoiceCount++;
          const ex = round2(lines.reduce((s, l) => s + l.line_cost, 0));
          totals.bought += ex;
          totals.used += used;
          totals.left += left;
          if (paid) totals.paid += ex;
        }
        return {
          ...inv, refs: parseJson(inv.refs, []), items: lines, other_lines: [], other_jobs: [], job_total: round2(lines.reduce((s, l) => s + l.line_cost, 0)),
          total_ex: exGst(inv.total, inv.tax),
          used, left, whole: false, from_stock: false, category: inv.category || 'materials', mistake_state: 'none', duplicate_of: null,
          payment_state: !lines.length ? 'unpaid' : paid ? 'paid' : lines.some((l) => l.paid) ? 'part' : 'unpaid',
        };
      });
      for (const k of ['bought', 'used', 'left', 'paid']) totals[k] = round2(totals[k]);
      totals.outstanding = round2(totals.bought - totals.paid);
      totals.jobs = totals.jobs.size;
      return { job, stock: true, totals, invoices: out, byCategory: [], byReason: [], bySupplier: [], suggestions: repo._suggestionsFor(jobUUID) };
    },

    /**
     * What can still be added to a job: invoices nothing has been assigned from yet
     * ("whole"), and lines with something left (e.g. 4 of 10 motors).
     */
    getUnassigned(accountUUID, jobUUID = null) {
      const invoices = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready'
        ORDER BY COALESCE(invoice_date, created_at) DESC, id DESC`).all(accountUUID);
      const ids = invoices.map((i) => i.id);
      const items = ids.length ? db.prepare(`SELECT * FROM items WHERE invoice_id IN (${ids.join(',')}) ORDER BY position, id`).all() : [];
      const allocs = repo._allocsByItem(ids);
      const byInv = new Map(ids.map((id) => [id, []]));
      for (const it of items) byInv.get(it.invoice_id).push(it);
      const jobsById = new Map(db.prepare('SELECT job_uuid, job_number, job_title, client_name, job_address, sm8_status, COALESCE(stock_manual, stock_auto) AS is_stock FROM jobs WHERE account_uuid IS ?').all(accountUUID).map((j) => [j.job_uuid, j]));
      const firstSeen = new Map();
      const out = [];
      for (const inv of invoices.slice().reverse()) {
        const key = inv.invoice_number ? `${(inv.supplier || '').toLowerCase()}|${inv.invoice_number.toLowerCase()}` : null;
        if (key && !firstSeen.has(key)) firstSeen.set(key, inv.id);
      }
      for (const inv of invoices) {
        const lines = (byInv.get(inv.id) || []).map((it) => ({ ...it, trace: repo._trace(it, allocs.get(it.id) || [], jobUUID) }));
        const left = lines.filter((l) => l.trace.left > EPS);
        if (!left.length) continue;
        const untouched = lines.every((l) => !l.trace.jobs.length);
        const key = inv.invoice_number ? `${(inv.supplier || '').toLowerCase()}|${inv.invoice_number.toLowerCase()}` : null;
        const dupOf = key && firstSeen.get(key) !== inv.id ? firstSeen.get(key) : null;
        const sj = inv.suggested_job_uuid ? jobsById.get(inv.suggested_job_uuid) : null;
        out.push({
          id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date, due_date: inv.due_date, total: inv.total, document_type: inv.document_type,
          paid: lines.length > 0 && lines.every((l) => l.paid), created_at: inv.created_at,
          total_ex: exGst(inv.total, inv.tax), category: inv.category, source: inv.source, file_path: inv.file_path, mime_type: inv.mime_type, email_from: inv.email_from, email_subject: inv.email_subject,
          untouched, kept_as_stock: !!inv.kept_as_stock, duplicate_of: dupOf,
          // Mentions two or more jobs. A split is offered only when different lines are for different jobs;
          // otherwise (one line, or the numbers are only in the reference / email) each job gets its own "Add to" button.
          ...(untouched ? (() => {
            const m = repo.jobsMentioned(inv.id);
            if (m.length < 2) return { multi_jobs: null, job_choices: null };
            const withLines = m.filter((j) => j.lines.length && j.lines.length < lines.length);
            const splitable = lines.length >= 2 && withLines.length >= 2;
            const rank = (j) => { const full = jobsById.get(j.job_uuid) || {}; return ['Quote', 'Work Order'].includes(full.sm8_status || 'Work Order') ? 0 : 1; };
            const pick = m.map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number, job_title: j.job_title,
              status: (jobsById.get(j.job_uuid) || {}).sm8_status || null, on_lines: j.lines.length > 0 }))
              .sort((a, b) => rank(a) - rank(b) || Number(b.on_lines) - Number(a.on_lines) || String(b.job_number).localeCompare(String(a.job_number), undefined, { numeric: true }));
            return splitable ? { multi_jobs: pick, job_choices: null } : { multi_jobs: null, job_choices: pick };
          })() : { multi_jobs: null, job_choices: null }),
          price_check: parseJson(inv.price_check, null), price_check_status: inv.price_check_status || null, possible_duplicate: untouched ? repo.possibleDuplicate(inv) : null,
          stock_job: inv.stock_job_uuid && jobsById.get(inv.stock_job_uuid)
            ? { job_uuid: inv.stock_job_uuid, job_number: jobsById.get(inv.stock_job_uuid).job_number } : null,
          left_amount: round2(left.reduce((s, l) => s + l.trace.left_amount, 0)),
          search: searchText(inv, sj),
          suggestion: sj && untouched ? { job_uuid: sj.job_uuid, job_number: sj.job_number, job_title: sj.job_title, reason: inv.suggestion_reason, is_stock: !!sj.is_stock } : null,
          // No job found, but it reads like a restock order: suggest stock.
          looks_like_stock: !sj && untouched && !inv.kept_as_stock && inv.purchase_kind === 'stock',
          lines: left.map((l) => ({
            item_id: l.id, description: l.description, unit: l.unit, quantity: l.trace.quantity, cost: l.cost,
            unit_cost: l.trace.quantity ? round2(l.cost / l.trace.quantity) : null, trace: l.trace,
          })),
        });
      }
      // Invoices that need a decision also include those still being read or that failed.
      const pending = db.prepare(`SELECT id, supplier, file_name, status, error, source, email_from, email_subject FROM invoices
        WHERE account_uuid IS ? AND status != 'ready' AND origin_job_uuid IS NULL ORDER BY id DESC`).all(accountUUID);
      return { invoices: out, pending };
    },

    /**
     * The Stock page: invoices in stock with something left (whole, or part used), and stock that's all
     * been used in the last 120 days, with where it went.
     */
    listStock(accountUUID) {
      const all = repo.getUnassigned(accountUUID).invoices.filter((i) => !i.duplicate_of);
      const inStock = all.filter((i) => i.kept_as_stock || !i.untouched);
      const ids = new Set(inStock.map((i) => i.id));
      const usedUp = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND kept_as_stock = 1
          AND COALESCE(invoice_date, created_at) >= date('now', '-120 days') ORDER BY COALESCE(invoice_date, created_at) DESC, id DESC`).all(accountUUID)
        .filter((i) => !ids.has(i.id))
        .map((i) => ({ id: i.id, supplier: i.supplier, invoice_number: i.invoice_number, invoice_date: i.invoice_date, total: i.total, total_ex: exGst(i.total, i.tax),
          file_path: i.file_path, mime_type: i.mime_type, jobs: repo.jobsOnInvoice(i.id).map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number })) }));
      const leftTotal = round2(inStock.reduce((s, i) => s + i.left_amount, 0));
      return { stock: inStock, usedUp, leftTotal };
    },

    // ---------- the diary summary note of each job ----------
    dirtySummaries(limit = 50) {
      return db.prepare(`SELECT summary_dirty.job_uuid, jobs.job_uuid AS known, jobs.account_uuid, job_summary_notes.note_uuid, job_summary_notes.text FROM summary_dirty
        LEFT JOIN jobs ON jobs.job_uuid = summary_dirty.job_uuid LEFT JOIN job_summary_notes ON job_summary_notes.job_uuid = summary_dirty.job_uuid LIMIT ?`).all(limit);
    },
    clearSummaryDirty(jobUUID) { db.prepare('DELETE FROM summary_dirty WHERE job_uuid = ?').run(jobUUID); },
    markSummaryDirty(jobUUIDs) { const ins = db.prepare('INSERT OR IGNORE INTO summary_dirty VALUES (?)'); for (const j of jobUUIDs) ins.run(j); },
    saveSummaryNote(jobUUID, noteUUID, text) {
      db.prepare(`INSERT INTO job_summary_notes (job_uuid, note_uuid, text, updated_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
        ON CONFLICT(job_uuid) DO UPDATE SET note_uuid = excluded.note_uuid, text = excluded.text, updated_at = excluded.updated_at`).run(jobUUID, noteUUID, text);
    },
    /** Open jobs of a business that have costs: their summaries are written when the switch is turned on. */
    jobsWithCosts(accountUUID) {
      return db.prepare(`SELECT DISTINCT allocations.job_uuid FROM allocations JOIN jobs ON jobs.job_uuid = allocations.job_uuid
        WHERE jobs.account_uuid IS ? AND COALESCE(jobs.sm8_status, 'Work Order') IN ('Quote', 'Work Order')`).all(accountUUID).map((r) => r.job_uuid);
    },

    // ---------- a connected mailbox (IMAP) ----------
    saveImap(accountUUID, { email, host, port = 993, passwordEnc }) {
      db.prepare(`INSERT INTO imap_connections (account_key, email, host, port, password_enc) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_key) DO UPDATE SET email = excluded.email, host = excluded.host, port = excluded.port, password_enc = excluded.password_enc,
          connected_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), error = NULL`).run(accountUUID ?? '', email, host, port, passwordEnc);
    },
    getImap(accountUUID) { return db.prepare('SELECT * FROM imap_connections WHERE account_key = ?').get(accountUUID ?? '') || null; },
    listImap() { return db.prepare('SELECT * FROM imap_connections').all(); },
    setImapStatus(accountUUID, { error = null } = {}) {
      db.prepare("UPDATE imap_connections SET last_check = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), error = ? WHERE account_key = ?").run(error, accountUUID ?? '');
    },
    removeImap(accountUUID) { db.prepare('DELETE FROM imap_connections WHERE account_key = ?').run(accountUUID ?? ''); },

    // ---------- invoices to ignore if they come in again ----------
    /** scope 'bill': this invoice if it comes again; 'supplier': everything from its supplier. */
    addIgnored(inv, scope = 'bill') {
      if (scope === 'supplier' && inv.supplier) {
        if (repo.supplierIgnored(inv.account_uuid, inv.supplier)) return;
        db.prepare("INSERT INTO ignored_bills (account_key, supplier, label, scope) VALUES (?, ?, ?, 'supplier')").run(inv.account_uuid ?? '', inv.supplier, `Everything from ${inv.supplier}`);
        return;
      }
      if (repo.isIgnored(inv)) return;
      const label = [inv.supplier || inv.file_name || 'Invoice', inv.invoice_number ? '#' + inv.invoice_number : null].filter(Boolean).join(' ');
      db.prepare('INSERT INTO ignored_bills (account_key, supplier, invoice_number, total, file_hash, label) VALUES (?, ?, ?, ?, ?, ?)')
        .run(inv.account_uuid ?? '', inv.supplier || null, inv.invoice_number || null, inv.total ?? null, inv.file_hash || null, label);
    },
    // ---------- paying suppliers ----------
    getPayee(accountUUID, supplier) {
      if (!supplier) return null;
      return db.prepare('SELECT * FROM payees WHERE account_key = ? ORDER BY id DESC').all(accountUUID ?? '')
        .find((p) => sameSupplier(supplierKey(p.supplier), supplierKey(supplier))) || null;
    },
    savePayee(accountUUID, supplier, { bsb, account_number, account_name }) {
      const p = repo.getPayee(accountUUID, supplier);
      if (p) db.prepare("UPDATE payees SET bsb = ?, account_number = ?, account_name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(bsb, account_number, account_name, p.id);
      else db.prepare('INSERT INTO payees (account_key, supplier, bsb, account_number, account_name) VALUES (?, ?, ?, ?, ?)').run(accountUUID ?? '', supplier, bsb, account_number, account_name);
    },
    /**
     * Jobs with two or more invoices from the same supplier (could be the same order invoiced twice).
     * Not stock order jobs, stock invoices or credit notes; not a set the business already said is fine.
     * [{ job_uuid, job_number, job_title, supplier, invoices: [{ id, invoice_number, invoice_date, total, job_total }] }]
     */
    sameSupplierOnJobs(accountUUID, jobUUID = null) {
      const rows = db.prepare(`SELECT allocations.job_uuid, invoices.id, invoices.supplier, invoices.invoice_number, invoices.invoice_date, invoices.total,
          SUM(items.cost * allocations.fraction) AS job_total
        FROM allocations JOIN items ON items.id = allocations.item_id JOIN invoices ON invoices.id = items.invoice_id
        WHERE invoices.account_uuid IS ? AND invoices.status = 'ready' AND invoices.kept_as_stock = 0 AND invoices.total > 0 AND invoices.supplier IS NOT NULL
          ${jobUUID ? 'AND allocations.job_uuid = ?' : ''}
        GROUP BY allocations.job_uuid, invoices.id ORDER BY invoices.invoice_date, invoices.id`).all(...[accountUUID ?? null, ...(jobUUID ? [jobUUID] : [])]);
      const ok = new Set(db.prepare('SELECT job_uuid, invoice_ids FROM same_supplier_ok WHERE account_key = ?').all(accountUUID ?? '').map((r) => `${r.job_uuid}|${r.invoice_ids}`));
      const byJob = new Map();
      for (const r of rows) { if (!byJob.has(r.job_uuid)) byJob.set(r.job_uuid, []); byJob.get(r.job_uuid).push(r); }
      const out = [];
      for (const [job, invs] of byJob) {
        if (repo.isStockJob(job)) continue;
        const groups = [];
        for (const inv of invs) {
          const g = groups.find((x) => sameSupplier(supplierKey(x[0].supplier), supplierKey(inv.supplier)));
          if (g) g.push(inv); else groups.push([inv]);
        }
        for (const g of groups) {
          if (g.length < 2) continue;
          const ids = g.map((i) => i.id).sort((a, b) => a - b).join(',');
          if (ok.has(`${job}|${ids}`)) continue;
          const j = repo.getJob(job) || {};
          out.push({ job_uuid: job, job_number: j.job_number || null, job_title: j.job_title || null, supplier: g[0].supplier, ids,
            invoices: g.map((i) => ({ id: i.id, invoice_number: i.invoice_number, invoice_date: i.invoice_date, total: i.total, job_total: round2(i.job_total || 0) })) });
        }
      }
      return out.sort((a, b) => String(b.job_number || '').localeCompare(String(a.job_number || '')));
    },
    sameSupplierOk(accountUUID, jobUUID, ids) {
      db.prepare('INSERT OR IGNORE INTO same_supplier_ok (account_key, job_uuid, invoice_ids) VALUES (?, ?, ?)').run(accountUUID ?? '', jobUUID, ids);
    },
    /** Invoices that couldn't be read because the reader's key was refused or it ran out of credit. */
    readerFailureIds(accountUUID) {
      return db.prepare(`SELECT id FROM invoices WHERE account_uuid IS ? AND status = 'error'
        AND (error = 'Invoice reading is not set up (check ANTHROPIC_API_KEY).' OR error LIKE '%out of credit%')`).all(accountUUID ?? null).map((r) => r.id);
    },
    readerFailures(accountUUID) {
      return db.prepare(`SELECT COUNT(*) AS n FROM invoices WHERE account_uuid IS ? AND status = 'error'
        AND (error = 'Invoice reading is not set up (check ANTHROPIC_API_KEY).' OR error LIKE '%out of credit%')`).get(accountUUID ?? null).n;
    },
    getSupplierFolder(accountUUID, supplier) {
      if (!supplier) return null;
      const r = db.prepare('SELECT * FROM supplier_folders WHERE account_key = ?').all(accountUUID ?? '').find((f) => sameSupplier(supplierKey(f.supplier), supplierKey(supplier)));
      return r ? { id: r.folder_id, path: r.folder_path } : null;
    },
    /** The supplier's email folder, chosen or confirmed once: from then on their paid emails go there (without asking). */
    saveSupplierFolder(accountUUID, supplier, { id, path }) {
      if (!supplier || !id) return;
      const old = db.prepare('SELECT supplier FROM supplier_folders WHERE account_key = ?').all(accountUUID ?? '').find((f) => sameSupplier(supplierKey(f.supplier), supplierKey(supplier)));
      db.prepare(`INSERT INTO supplier_folders (account_key, supplier, folder_id, folder_path) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_key, supplier) DO UPDATE SET folder_id = excluded.folder_id, folder_path = excluded.folder_path`).run(accountUUID ?? '', old ? old.supplier : supplier, String(id), path ? String(path).slice(0, 300) : null);
    },
    listSupplierFolders(accountUUID) { return db.prepare('SELECT supplier, folder_path FROM supplier_folders WHERE account_key = ? ORDER BY supplier').all(accountUUID ?? ''); },
    forgetSupplierFolder(accountUUID, supplier) { return db.prepare('DELETE FROM supplier_folders WHERE account_key = ? AND supplier = ?').run(accountUUID ?? '', supplier).changes > 0; },
    listPayees(accountUUID) { return db.prepare('SELECT * FROM payees WHERE account_key = ? ORDER BY supplier').all(accountUUID ?? ''); },
    deletePayee(accountUUID, id) { return db.prepare('DELETE FROM payees WHERE id = ? AND account_key = ?').run(Number(id), accountUUID ?? '').changes > 0; },
    /** Save a payment (the bank file and its lines) and mark its invoices paid – all or nothing. */
    recordPayment(accountUUID, { aba, lines }) {
      return tx(() => {
        const total = lines.reduce((s, l) => s + l.amount_cents, 0);
        const id = Number(db.prepare('INSERT INTO payments (account_key, total_cents, count, aba) VALUES (?, ?, ?, ?)').run(accountUUID ?? '', total, lines.length, aba).lastInsertRowid);
        const ins = db.prepare('INSERT INTO payment_items (payment_id, invoice_id, amount_cents, reference, bsb, account_number, account_name, email_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const l of lines) { ins.run(id, l.invoice_id, l.amount_cents, l.reference, l.bsb, l.account_number, l.account_name, 'waiting'); repo.setInvoicePaid(l.invoice_id, true); }
        return id;
      });
    },
    getPayment(accountUUID, id) {
      const p = db.prepare('SELECT * FROM payments WHERE id = ? AND account_key = ?').get(Number(id), accountUUID ?? '');
      if (!p) return null;
      return { ...p, items: db.prepare(`SELECT payment_items.*, invoices.supplier, invoices.invoice_number FROM payment_items JOIN invoices ON invoices.id = payment_items.invoice_id
        WHERE payment_id = ? ORDER BY invoices.supplier`).all(p.id) };
    },
    listPayments(accountUUID) { return db.prepare('SELECT id, created_at, total_cents, count, cancelled_at FROM payments WHERE account_key = ? ORDER BY id DESC LIMIT 50').all(accountUUID ?? ''); },
    /** The bank file wasn't used: its invoices go back to unpaid. */
    cancelPayment(accountUUID, id) {
      const p = repo.getPayment(accountUUID, id);
      if (!p || p.cancelled_at) return false;
      tx(() => {
        db.prepare("UPDATE payments SET cancelled_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(p.id);
        for (const i of p.items) repo.setInvoicePaid(i.invoice_id, false);
      });
      return true;
    },
    /** The latest (not undone) payment of each of these invoices, with what happened to its email. */
    paymentEmails(invoiceIds) {
      if (!invoiceIds.length) return new Map();
      const rows = db.prepare(`SELECT payment_items.* FROM payment_items JOIN payments ON payments.id = payment_items.payment_id
        WHERE payments.cancelled_at IS NULL AND payment_items.invoice_id IN (${invoiceIds.map(Number).join(',')}) ORDER BY payment_items.payment_id`).all();
      return new Map(rows.map((r) => [r.invoice_id, { payment_id: r.payment_id, status: r.email_status, note: r.email_note }]));
    },
    setPaymentEmail(paymentId, invoiceId, status, note = null) {
      db.prepare('UPDATE payment_items SET email_status = ?, email_note = ? WHERE payment_id = ? AND invoice_id = ?').run(status, note, paymentId, invoiceId);
    },
    supplierIgnored(accountUUID, supplier) {
      if (!supplier) return false;
      return db.prepare("SELECT supplier FROM ignored_bills WHERE account_key = ? AND scope = 'supplier'").all(accountUUID ?? '')
        .some((r) => sameSupplier(supplierKey(r.supplier), supplierKey(supplier)));
    },
    /** The same bill: the same file, or the same supplier, number and amount. */
    sameBill(a, b) {
      return (a.file_hash && b.file_hash && a.file_hash === b.file_hash)
        || (a.invoice_number && b.invoice_number && a.supplier && b.supplier && a.total != null && b.total != null
          && invoiceNumberKey(a.invoice_number) === invoiceNumberKey(b.invoice_number)
          && sameSupplier(supplierKey(a.supplier), supplierKey(b.supplier))
          && Math.abs(Math.round(a.total * 100) - Math.round(b.total * 100)) <= 1);
    },
    /** Invoices in the Inbox (not on a job, not stock), other than this one, from the same supplier / of the same bill. */
    inboxLike(inv) {
      const rows = db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND id != ? AND kept_as_stock = 0
        AND NOT EXISTS (SELECT 1 FROM allocations JOIN items ON items.id = allocations.item_id WHERE items.invoice_id = invoices.id)`).all(inv.account_uuid ?? null, inv.id);
      return {
        supplier: inv.supplier ? rows.filter((r) => r.supplier && sameSupplier(supplierKey(r.supplier), supplierKey(inv.supplier))).map((r) => r.id) : [],
        bill: rows.filter((r) => repo.sameBill(r, inv)).map((r) => r.id),
      };
    },
    listIgnored(accountUUID) { return db.prepare('SELECT id, supplier, invoice_number, total, label, scope, created_at FROM ignored_bills WHERE account_key = ? ORDER BY id DESC').all(accountUUID ?? ''); },
    removeIgnored(accountUUID, id) { return db.prepare('DELETE FROM ignored_bills WHERE id = ? AND account_key = ?').run(Number(id), accountUUID ?? '').changes > 0; },
    /** Is this invoice one the business asked to ignore? (the same file, or the same supplier, number and amount) */
    isIgnored(inv) {
      const rows = db.prepare('SELECT * FROM ignored_bills WHERE account_key = ?').all(inv.account_uuid ?? '');
      return rows.some((r) => (r.scope === 'supplier' && r.supplier && inv.supplier && sameSupplier(supplierKey(r.supplier), supplierKey(inv.supplier)))
        || (r.file_hash && inv.file_hash && r.file_hash === inv.file_hash)
        || (r.invoice_number && inv.invoice_number && r.supplier && inv.supplier && r.total != null && inv.total != null
          && invoiceNumberKey(r.invoice_number) === invoiceNumberKey(inv.invoice_number)
          && sameSupplier(supplierKey(r.supplier), supplierKey(inv.supplier))
          && Math.abs(Math.round(r.total * 100) - Math.round(inv.total * 100)) <= 1));
    },

    // ---------- the job's ServiceM8 lines ----------
    jobLines(jobUUID) { const j = db.prepare('SELECT sm8_lines FROM jobs WHERE job_uuid = ?').get(jobUUID); return j && j.sm8_lines ? parseJson(j.sm8_lines, []) : null; },
    jobLineFlags(jobUUID) { return new Set(db.prepare('SELECT line_uuid FROM job_line_flags WHERE job_uuid = ?').all(jobUUID).map((r) => r.line_uuid)); },
    setJobLineFlag(jobUUID, lineUUID, on) {
      if (on) db.prepare('INSERT OR IGNORE INTO job_line_flags (job_uuid, line_uuid) VALUES (?, ?)').run(jobUUID, lineUUID);
      else db.prepare('DELETE FROM job_line_flags WHERE job_uuid = ? AND line_uuid = ?').run(jobUUID, lineUUID);
    },

    // ---------- pick list ----------
    listKits(accountUUID) {
      return db.prepare('SELECT * FROM kits WHERE account_key = ? ORDER BY position, id').all(accountUUID ?? '')
        .map((k) => ({ ...k, match_words: parseJson(k.match_words, []), parts: parseJson(k.parts, []) }));
    },
    saveKit(accountUUID, { id = null, name, match_words = [], parts = [] }) {
      const words = JSON.stringify(match_words), ps = JSON.stringify(parts);
      if (id) {
        const r = db.prepare('UPDATE kits SET name = ?, match_words = ?, parts = ? WHERE id = ? AND account_key = ?').run(name, words, ps, Number(id), accountUUID ?? '');
        return r.changes ? Number(id) : null;
      }
      const pos = (db.prepare('SELECT MAX(position) AS p FROM kits WHERE account_key = ?').get(accountUUID ?? '').p ?? -1) + 1;
      return Number(db.prepare('INSERT INTO kits (account_key, name, match_words, parts, position) VALUES (?, ?, ?, ?, ?)').run(accountUUID ?? '', name, words, ps, pos).lastInsertRowid);
    },
    deleteKit(accountUUID, id) { return db.prepare('DELETE FROM kits WHERE id = ? AND account_key = ?').run(Number(id), accountUUID ?? '').changes > 0; },
    pickTicks(jobUUID) { return new Map(db.prepare('SELECT key, picked_at FROM pick_ticks WHERE job_uuid = ?').all(jobUUID).map((r) => [r.key, r.picked_at])); },
    setPickTick(jobUUID, key, picked) {
      if (picked) db.prepare("INSERT OR IGNORE INTO pick_ticks (job_uuid, key, picked_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))").run(jobUUID, key);
      else db.prepare('DELETE FROM pick_ticks WHERE job_uuid = ? AND key = ?').run(jobUUID, key);
    },
    listPickExtra(jobUUID) { return db.prepare('SELECT * FROM pick_extra WHERE job_uuid = ? ORDER BY id').all(jobUUID); },
    addPickExtra(jobUUID, { name, qty = null, source = null }) {
      return Number(db.prepare('INSERT INTO pick_extra (job_uuid, name, qty, source) VALUES (?, ?, ?, ?)').run(jobUUID, name, qty, source).lastInsertRowid);
    },
    deletePickExtra(jobUUID, id) {
      db.prepare("DELETE FROM pick_ticks WHERE job_uuid = ? AND (key = ? OR key LIKE ?)").run(jobUUID, `x:${Number(id)}`, `x:${Number(id)}:%`);
      return db.prepare('DELETE FROM pick_extra WHERE id = ? AND job_uuid = ?').run(Number(id), jobUUID).changes > 0;
    },

    // ---------- approvals of the other add-ons (the picking list) ----------
    saveAppTokens(accountUUID, app, { accessToken, refreshToken, expiresIn }) {
      db.prepare(`INSERT INTO app_tokens (account_key, app, access_token, refresh_token, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_key, app) DO UPDATE SET access_token = excluded.access_token, refresh_token = COALESCE(excluded.refresh_token, app_tokens.refresh_token),
          expires_at = excluded.expires_at`).run(accountUUID ?? '', app, accessToken, refreshToken || null, new Date(Date.now() + (expiresIn || 3600) * 1000).toISOString());
    },
    getAppTokens(accountUUID, app) {
      const r = db.prepare('SELECT * FROM app_tokens WHERE account_key = ? AND app = ?').get(accountUUID ?? '', app);
      return r && r.access_token ? { accessToken: r.access_token, refreshToken: r.refresh_token, expiresAt: r.expires_at } : null;
    },
    /** An approval saved before we knew the business goes to the first business that clicks the add-on. */
    claimPendingAppTokens(accountUUID, app) {
      if (accountUUID == null) return false;
      const p = db.prepare("SELECT * FROM app_tokens WHERE account_key = '__pending__' AND app = ?").get(app);
      if (!p) return false;
      db.prepare(`INSERT INTO app_tokens (account_key, app, access_token, refresh_token, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_key, app) DO UPDATE SET access_token = excluded.access_token, refresh_token = excluded.refresh_token, expires_at = excluded.expires_at`)
        .run(accountUUID, app, p.access_token, p.refresh_token, p.expires_at);
      db.prepare("DELETE FROM app_tokens WHERE account_key = '__pending__' AND app = ?").run(app);
      return true;
    },
    removeAppTokens(accountUUID, app) { db.prepare('DELETE FROM app_tokens WHERE account_key = ? AND app = ?').run(accountUUID ?? '', app); },

    // ---------- usage ----------
    /** Count one Claude request of a kind (invoice_read, price_check, statement_read, statement_check) with its tokens and cost. */
    addUsage(accountUUID, kind, { input = 0, output = 0, cacheWrite = 0, cacheRead = 0, cost = 0 } = {}, month = new Date().toISOString().slice(0, 7)) {
      db.prepare(`INSERT INTO usage (account_key, month, kind, count, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost)
          VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
        ON CONFLICT(account_key, month, kind) DO UPDATE SET count = count + 1, input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
          cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cost = cost + excluded.cost`)
        .run(accountUUID ?? '', month, kind, input, output, cacheWrite, cacheRead, cost);
    },
    /** Usage by month (newest first), each with its kinds. */
    listUsage(accountUUID, months = 6) {
      const rows = db.prepare('SELECT * FROM usage WHERE account_key = ? ORDER BY month DESC, kind').all(accountUUID ?? '');
      const out = [];
      for (const r of rows) {
        let m = out.find((x) => x.month === r.month);
        if (!m) { if (out.length >= months) break; m = { month: r.month, kinds: {}, cost: 0 }; out.push(m); }
        m.kinds[r.kind] = { count: r.count, input_tokens: r.input_tokens, output_tokens: r.output_tokens, cache_write_tokens: r.cache_write_tokens, cache_read_tokens: r.cache_read_tokens, cost: Math.round(r.cost * 10000) / 10000 };
        m.cost = Math.round((m.cost + r.cost) * 10000) / 10000;
      }
      return out;
    },
    usageCount(accountUUID, kind, month = new Date().toISOString().slice(0, 7)) {
      const r = db.prepare('SELECT count FROM usage WHERE account_key = ? AND month = ? AND kind = ?').get(accountUUID ?? '', month, kind);
      return r ? r.count : 0;
    },

    // ---------- settings of a business ----------
    settingDefaults: {
      business_name: '', business_type: 'trades business', stock_clients: [], stock_categories: ['stock'],
      timezone: 'Australia/Sydney', check_days: ['mon', 'tue', 'wed', 'thu', 'fri'], check_from: 6, check_to: 18, diary_summary: false, onboarded: false,
      // paying suppliers: the business's own bank account and how payments are described
      pay_bank: 'WBC', pay_bsb: '', pay_account: '', pay_account_name: '', pay_apca_id: '', pay_remitter: '', pay_reference: 'INV {invoice} PO {job}',
      pay_balance: false, pay_folder: 'Inbox/Paid', pay_move_email: true,
      // 'manual': you pay in your own banking, then press "I've paid it" (Job Costs never touches the bank); 'file': a bank payment file to upload
      pay_mode: 'manual',
      // before filing a paid invoice's email: show which folder and ask (unless "don't ask me again")
      pay_confirm_folder: true,
    },
    getSettings(accountUUID) {
      const row = db.prepare('SELECT data FROM account_settings WHERE account_key = ?').get(accountUUID ?? '');
      return { ...repo.settingDefaults, ...(row ? parseJson(row.data, {}) : {}) };
    },
    saveSettings(accountUUID, changes) {
      const next = { ...repo.getSettings(accountUUID), ...changes };
      db.prepare('INSERT INTO account_settings (account_key, data) VALUES (?, ?) ON CONFLICT(account_key) DO UPDATE SET data = excluded.data')
        .run(accountUUID ?? '', JSON.stringify(next));
      return next;
    },

    /** Count for the Inbox badge: invoices waiting for a decision. */
    inboxCount(accountUUID) {
      const u = repo.getUnassigned(accountUUID);
      return u.invoices.filter((i) => i.untouched && !i.kept_as_stock).length + u.pending.length;
    },

    /**
     * Totals across every job of a ServiceM8 account, for the reports page.
     * from/to (YYYY-MM-DD) filter jobs by the date of their first invoice.
     */
    getReport(accountUUID, { from = null, to = null } = {}) {
      const firstDate = (s) => s.invoices.filter((i) => i.status === 'ready').map((i) => i.invoice_date || String(i.created_at).slice(0, 10)).sort()[0] || null;
      const jobs = db.prepare(`SELECT jobs.* FROM jobs WHERE jobs.account_uuid IS ? AND COALESCE(stock_manual, stock_auto) = 0 AND
            EXISTS (SELECT 1 FROM allocations WHERE allocations.job_uuid = jobs.job_uuid)`).all(accountUUID)
        .map((j) => ({ ...j, summary: repo.getJobSummary(j.job_uuid) }))
        .map((j) => ({ ...j, first_date: firstDate(j.summary) }))
        .filter((j) => j.first_date && (!from || j.first_date >= from) && (!to || j.first_date <= to))
        .sort((a, b) => String(b.first_date).localeCompare(String(a.first_date)));

      const t = { jobs: 0, total: 0, mistakes: 0, quoted: 0, quotedJobs: 0, costsOnQuoted: 0, mistakesOnQuoted: 0 };
      const reasons = {};
      const suppliers = {};
      const jobRows = [];
      const mistakeItems = [];
      for (const j of jobs) {
        const s = j.summary;
        if (!s.totals.invoiceCount) continue;
        t.jobs++;
        t.total += s.totals.total;
        t.mistakes += s.totals.mistakes;
        if (s.totals.quote != null) {
          t.quotedJobs++;
          t.quoted += s.totals.quote;
          t.costsOnQuoted += s.totals.total;
          t.mistakesOnQuoted += s.totals.mistakes;
        }
        jobRows.push({
          job_uuid: j.job_uuid, job_number: j.job_number, job_title: j.job_title, date: j.first_date,
          quote: s.totals.quote, total: s.totals.total, mistakes: s.totals.mistakes, mistakePct: s.totals.mistakePct,
          profit: s.totals.margin, profitPct: s.totals.marginPct, cleanProfit: s.totals.cleanMargin, cleanProfitPct: s.totals.cleanMarginPct,
        });
        for (const inv of s.invoices) {
          if (inv.status !== 'ready' || inv.duplicate_of) continue;
          for (const l of inv.items) {
            if (!l.mistake_reason || !l.cost) continue;
            reasons[l.mistake_reason] = reasons[l.mistake_reason] || { count: 0, total: 0, jobs: new Set() };
            reasons[l.mistake_reason].count++;
            reasons[l.mistake_reason].total += l.cost;
            reasons[l.mistake_reason].jobs.add(j.job_uuid);
            const sup = inv.supplier || 'Unknown supplier';
            suppliers[sup] = suppliers[sup] || { count: 0, total: 0 };
            suppliers[sup].count++;
            suppliers[sup].total += l.cost;
            mistakeItems.push({
              date: inv.invoice_date || String(inv.created_at).slice(0, 10), job_number: j.job_number, job_title: j.job_title,
              supplier: sup, invoice_number: inv.invoice_number, description: l.description, reason: l.mistake_reason, cost: l.cost, paid: l.paid,
            });
          }
        }
      }
      const notAssigned = repo.getUnassigned(accountUUID).invoices.filter((i) => !i.duplicate_of).reduce((s, i) => s + i.left_amount, 0);
      const pct = (a, b) => (b ? Math.round(a / b * 1000) / 10 : null);
      return {
        totals: {
          jobs: t.jobs,
          total: round2(t.total),
          mistakes: round2(t.mistakes),
          mistakePct: pct(t.mistakes, t.total),
          cleanTotal: round2(t.total - t.mistakes),
          quotedJobs: t.quotedJobs,
          quoted: round2(t.quoted),
          profit: t.quotedJobs ? round2(t.quoted - t.costsOnQuoted) : null,
          profitPct: pct(t.quoted - t.costsOnQuoted, t.quoted),
          cleanProfit: t.quotedJobs ? round2(t.quoted - t.costsOnQuoted + t.mistakesOnQuoted) : null,
          cleanProfitPct: pct(t.quoted - t.costsOnQuoted + t.mistakesOnQuoted, t.quoted),
          jobsWithMistakes: jobRows.filter((r) => r.mistakes > 0).length,
          notAssigned: round2(notAssigned),
        },
        byReason: Object.entries(reasons).map(([reason, v]) => ({ reason, count: v.count, jobs: v.jobs.size, total: round2(v.total), pct: pct(v.total, t.mistakes) }))
          .sort((a, b) => b.total - a.total),
        bySupplier: Object.entries(suppliers).map(([name, v]) => ({ name, count: v.count, total: round2(v.total) })).sort((a, b) => b.total - a.total),
        jobs: jobRows,
        mistakeItems: mistakeItems.sort((a, b) => String(b.date).localeCompare(String(a.date))),
      };
    },

    listStuckInvoices() {
      return db.prepare("SELECT * FROM invoices WHERE status = 'processing'").all();
    },
  };
  // Invoices read before lines with no prices were handled: every line $0 although the invoice has a total.
  for (const { id } of db.prepare(`SELECT invoices.id FROM invoices JOIN items ON items.invoice_id = invoices.id
      WHERE invoices.status = 'ready' AND ABS(COALESCE(invoices.total, 0)) >= 0.005
      GROUP BY invoices.id HAVING MAX(ABS(items.line_total)) < 0.005 AND MAX(ABS(items.cost)) < 0.005`).all()) repo.reallocate(id);
  return repo;
}

module.exports = { openDb, allocateCosts, newInboxCode, round2, invoiceCategory, addressKey, addressKeys, jobSuburb, mainJobNumber, exGst };
