const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');

const sm8 = require('./servicem8');
const outlook = require('./outlook');
const { verifyEvent, fetchJob, fetchActiveJobs, looksLikeStockJob } = sm8;
const { inboxAddress, codesFromAddresses, parseInboundEmail } = require('./inbound');
const { isSupported, guessMime, htmlToText, CATEGORIES } = require('./analyzer');
const { duplicateMessage } = require('./processor');
const { exportEverything } = require('./export');
const mailbox = require('./mailbox');
const joblines = require('./joblines');
const picklist = require('./picklist');
const aba = require('./aba');
const mailfile = require('./mailfile');
// Banks whose payment file (ABA) can be uploaded; the code goes in the file.
const PAY_BANKS = { WBC: 'Westpac', ANZ: 'ANZ', CBA: 'CommBank', NAB: 'NAB', BQL: 'Bank of Queensland', BEN: 'Bendigo Bank', STG: 'St.George', SUN: 'Suncorp', MBL: 'Macquarie' };
const { MISTAKE_REASONS, REASON_CODES } = require('./mistakes');
const { mainJobNumber, exGst } = require('./db');

const MAX_FILE_MB = 25;
const page = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const PAGES = { card: page('card.html'), report: page('report.html'), inbox: page('inbox.html'), bills: page('bills.html'), checks: page('checks.html'), prices: page('prices.html'), stock: page('stock.html'), home: page('home.html'), settings: page('settings.html'), welcome: page('welcome.html'), picklist: page('picklist.html'), kits: page('kits.html'), statements: page('statements.html') };

/** undefined = not sent, null/'' = clear, a known code = set; anything else is invalid. */
function parseReason(value) {
  if (value === undefined) return { skip: true };
  if (value === null || value === '') return { reason: null };
  if (REASON_CODES.has(value)) return { reason: value };
  return { error: 'Unknown screw-up reason' };
}

/** undefined = not sent; otherwise must be a known type. */
function parseCategory(value) {
  if (value === undefined) return { skip: true };
  if (CATEGORIES.includes(value)) return { category: value };
  return { error: 'Unknown type' };
}

const money = (v) => (v === undefined || v === null || v === '' ? null : Number(String(v).replace(/[$,\s]/g, '')));

function safeName(name) {
  return String(name || 'file').replace(/[^\w.\- ]+/g, '_').slice(-120) || 'file';
}

function createApp({ config, repo, processor, fetchJobImpl = fetchJob, fetchActiveJobsImpl = fetchActiveJobs, oauth = sm8,
  findJobByNumberImpl = sm8.findJobByNumber, diaryApi = sm8, outlookApi = outlook.graphApi, checker = null, imapClient = mailbox.makeClient, mailFiler = mailfile, jobPaymentsImpl = sm8.fetchJobPayments }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 30 } });

  // ---------- helpers ----------
  function saveFile(folder, name, buffer) {
    const dir = path.join(repo.filesDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    const rel = path.join(folder, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName(name)}`);
    fs.writeFileSync(path.join(repo.filesDir, rel), buffer);
    return rel;
  }

  const folderFor = (accountUUID) => (accountUUID ? safeName(accountUUID) : '_local');

  /** Store a file as a new invoice and queue it for reading. */
  function addInvoiceFile({ accountUUID, originJobUUID = null, source, name, contentType, buffer, emailFrom, emailSubject, emailText, emailMessageId, chosen = false }) {
    const mimeType = guessMime(name, contentType);
    const inv = repo.createInvoice({
      accountUUID, originJobUUID, source, fileName: name, filePath: saveFile(folderFor(accountUUID), name, buffer), mimeType, emailFrom, emailSubject, emailText, emailMessageId, chosen,
    });
    if (isSupported(name, mimeType)) processor.enqueue(inv.id);
    else repo.setInvoiceError(inv.id, 'Unsupported file type. Send a PDF or a photo (JPG/PNG).');
    return inv;
  }

  const sessionToken = (jobUUID) => jwt.sign({ jobUUID }, config.sessionSecret, { expiresIn: '12h' });
  // Opened from the Add-ons menu / the app's More tab: the business, no job.
  const accountToken = (accountUUID) => jwt.sign({ accountUUID: accountUUID ?? '', scope: 'account' }, config.sessionSecret, { expiresIn: '12h' });
  const inject = (html, boot) => html.replace('/*__BOOT__*/null', JSON.stringify(boot).replace(/</g, '\\u003c'));

  function renderCard(res, job, { embedded, select = null, back = null }) {
    const boot = { token: sessionToken(job.job_uuid), embedded, categories: CATEGORIES, reasons: MISTAKE_REASONS, select, back };
    const html = inject(PAGES.card, boot)
      .replace('<!--__SM8_SDK__-->', embedded ? '<script src="https://platform.servicem8.com/sdk/1.0/sdk.js"></script>' : '');
    res.set('Cache-Control', 'no-store').type('html').send(html);
  }

  const jobFromToken = (token) => {
    try { const p = jwt.verify(String(token || ''), config.sessionSecret); return p.jobUUID ? repo.getJob(p.jobUUID) || null : null; } catch { return null; }
  };
  /** Who a token is for: { job, account } from a job's button, { job: null, account } from the menu. */
  const sessionFrom = (token) => {
    let p;
    try { p = jwt.verify(String(token || ''), config.sessionSecret); } catch { return null; }
    if (p.jobUUID) { const job = repo.getJob(p.jobUUID); return job ? { job, account: job.account_uuid ?? null } : null; }
    if (p.scope === 'account' && repo.db.prepare('SELECT 1 FROM accounts WHERE account_key = ?').get(p.accountUUID ?? '')) {
      return { job: null, account: p.accountUUID === '' ? null : p.accountUUID };
    }
    return null;
  };
  // Things that only make sense on one job (the menu's business-wide pages don't use them).
  const needsJob = (method, p) => p === '/job' || /^\/(unassigned|assign$|items\/|diary|suggestions\/|invoices\/manual|invoices\/?$|joblines|picklist)/.test(p)
    || (/^\/invoices\/\d+$/.test(p) && method !== 'GET') || /^\/invoices\/\d+\/diary-keep/.test(p);

  // Card API auth: short-lived token handed to the card when ServiceM8 opened it.
  function requireSession(req, res, next) {
    const header = req.get('authorization') || '';
    const sess = sessionFrom(header.startsWith('Bearer ') ? header.slice(7) : req.query.t);
    if (!sess) return res.status(401).json({ error: 'Session expired. Close and reopen Job Costs from ServiceM8.' });
    if (!sess.job && needsJob(req.method, req.path)) return res.status(400).json({ error: 'Open Job Costs from a job to do this.' });
    const job = sess.job;
    // Keep the window working while it's open: a fresh token once the one in use is over an hour old.
    try {
      const { iat } = jwt.decode(header.startsWith('Bearer ') ? header.slice(7) : String(req.query.t || '')) || {};
      if (iat && Date.now() / 1000 - iat > 3600) res.set('X-Session-Token', job ? sessionToken(job.job_uuid) : accountToken(sess.account));
    } catch { /* keep the old one */ }
    req.job = job;
    req.account = sess.account;
    next(); // outside any try, so a bug in a route isn't reported as an expired session
  }

  /** An invoice of the same business as the job the card was opened from. */
  function accountInvoice(req, res, id = req.params.id) {
    const inv = repo.getInvoice(Number(id));
    if (!inv || (inv.account_uuid ?? null) !== req.account) { res.status(404).json({ error: 'Not found' }); return null; }
    return inv;
  }
  function accountItem(req, res, id = req.params.id) {
    const item = repo.getItem(Number(id));
    if (!item || (item.account_uuid ?? null) !== req.account) { res.status(404).json({ error: 'Not found' }); return null; }
    return item;
  }

  /** Turn { quantity } or { amount } into a share of the line (0..1). */
  function fractionFrom(item, body) {
    const qty = money(body?.quantity);
    const amount = money(body?.amount);
    if (qty != null && Number(item.quantity) > 0) return qty / Number(item.quantity);
    if (amount != null) return item.cost ? amount / item.cost : 0;
    return null;
  }
  const leftText = (item, left) => (Number(item.quantity) > 0
    ? `${Math.round(left * item.quantity * 1000) / 1000} left` : `$${(left * item.cost).toFixed(2)} left`);
  const jobList = (jobs) => jobs.map((j) => (j.job_number ? '#' + j.job_number : 'another job')).join(', ');

  // A job is a stock order job when its client or category matches (see config); unknown names change nothing.
  // Starting settings for a new business (each business changes them in ⚙ Settings)
  if (config.defaultTimezone) repo.settingDefaults.timezone = config.defaultTimezone;
  if (config.stockJobClients && config.stockJobClients.length) repo.settingDefaults.stock_clients = config.stockJobClients;
  if (config.stockJobCategories && config.stockJobCategories.length) repo.settingDefaults.stock_categories = config.stockJobCategories;
  /** A business's settings, in the shape the older code expects. */
  const settingsFor = (accountUUID) => repo.getSettings(accountUUID);
  const stockWords = (accountUUID) => { const st = settingsFor(accountUUID); return { stockJobClients: st.stock_clients || [], stockJobCategories: st.stock_categories || [] }; };
  const hoursOf = (accountUUID) => { const st = settingsFor(accountUUID);
    return { outlookTimezone: st.timezone, outlookDays: st.check_days, outlookFromHour: Number(st.check_from), outlookToHour: Number(st.check_to), outlookPollSeconds: config.outlookPollSeconds }; };
  const withStockFlag = (info, accountUUID) => (info && (info.clientName || info.categoryName)
    ? { ...info, stockAuto: looksLikeStockJob(info, stockWords(accountUUID)) } : info);

  // Keep a list of the business's active jobs, so emailed invoices can be matched to them.
  async function syncJobs(accountUUID, accessToken, { force = false } = {}) {
    if (!accessToken || (!force && repo.jobsSyncedRecently(accountUUID, 10))) return;
    const jobs = await fetchActiveJobsImpl(accessToken);
    if (jobs.length) repo.saveSyncedJobs(accountUUID, jobs.map((j) => withStockFlag(j, accountUUID)));
  }

  /**
   * A ServiceM8 access token for an account: the one in the click event if ServiceM8
   * sent one, otherwise the one saved when the add-on was approved (refreshed when due).
   */
  async function accessTokenFor(accountUUID, eventToken) {
    const t = repo.getTokens(accountUUID);
    if (!t) return eventToken || null;
    if (t.refreshToken && Date.parse(t.expiresAt) - Date.now() < 120000) {
      try {
        const fresh = await oauth.refreshAccessToken({ appId: config.servicem8AppId, appSecret: config.servicem8AppSecret, refreshToken: t.refreshToken });
        repo.saveTokens(accountUUID, fresh);
        return fresh.accessToken;
      } catch (e) {
        console.error(`ServiceM8 token refresh failed: ${e.message}`);
      }
    }
    return t.accessToken;
  }

  // ---------- ServiceM8 job diary ----------
  const eventTokens = new Map(); // account -> access token from the last click (used if there's no saved approval)
  const diaryErrors = new Map(); // account -> why copying to the diary failed (shown on the card)
  const diaryToken = (accountUUID) => accessTokenFor(accountUUID, eventTokens.get(accountUUID ?? null));
  const diaryProblem = (e) => (/\b429\b/.test(e.message) ? 'ServiceM8 is busy right now (too many requests). Job Costs will try again in a minute.'
    : /\b(401|403)\b/.test(e.message)
    ? `ServiceM8 didn\u2019t allow Job Costs to use the job diary. Open the add-on\u2019s install link again and approve it. (${e.message})`
    : `Couldn\u2019t reach the ServiceM8 job diary (${e.message}).`);
  const fmt = (n) => (Number(n) || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function diaryNoteText(inv) {
    const ex = Number(inv.total || 0) - Number(inv.tax || 0);
    const what = `${inv.supplier || 'Supplier'} invoice${inv.invoice_number ? ' #' + inv.invoice_number : ''}`;
    return `Job Costs: ${what} added \u2013 $${fmt(ex)} ex GST${inv.file_path ? '' : ' (typed in, no file)'}.`;
  }

  /**
   * Copy invoices that are wholly on one job to that job's ServiceM8 diary (file + a note).
   * Shared invoices, stock, and files that came from the diary stay in Job Costs only.
   */
  let diaryRunning = null;
  let diaryAgain = false;
  const diaryRetryAt = new Map(); // invoice -> don't try again before (after a failure)
  function syncDiary() {
    if (diaryRunning) { diaryAgain = true; return diaryRunning; } // a run is going: it goes round once more
    diaryRunning = (async () => {
      try {
        do {
          diaryAgain = false;
          await diaryPass();
          await summaryPass();
        } while (diaryAgain);
      } catch (e) {
        console.error(`Diary copier: ${e.message}`);
      } finally {
        diaryRunning = null;
      }
    })();
    return diaryRunning;
  }
  async function diaryPass() {
    for (const inv of repo.listDiaryPending()) {
      const jobUUID = repo.wholeJobOf(inv.id);
      if (inv.sm8_link === 'pulled' || !jobUUID || repo.isStockJob(jobUUID)
        || (inv.sm8_job_uuid && inv.sm8_job_uuid !== jobUUID) || inv.sm8_missing
        || (inv.sm8_note_uuid && (inv.sm8_attachment_uuid || !inv.file_path))) {
        repo.setDiary(inv.id, { diary_pending: 0 });
        continue;
      }
      if ((diaryRetryAt.get(inv.id) || 0) > Date.now()) continue; // failed a moment ago
      const token = await diaryToken(inv.account_uuid);
      if (!token) continue; // not approved yet: try again later
      try {
        const fields = { sm8_job_uuid: jobUUID, sm8_link: 'pushed' };
        if (inv.file_path && !inv.sm8_attachment_uuid) {
          const buffer = fs.readFileSync(path.join(repo.filesDir, inv.file_path));
          fields.sm8_attachment_uuid = await diaryApi.addJobFile({ jobUUID, name: inv.file_name || 'Invoice.pdf', buffer, contentType: inv.mime_type }, token);
          repo.setDiary(inv.id, fields);
        }
        if (!inv.sm8_note_uuid) {
          try {
            fields.sm8_note_uuid = await diaryApi.addJobNote({ jobUUID, text: diaryNoteText(inv) }, token);
          } catch (e) {
            if (!fields.sm8_attachment_uuid && !inv.sm8_attachment_uuid) throw e;
            console.error(`Diary note for invoice ${inv.id} not added: ${e.message}`); // the file is there; the note is a nice-to-have
          }
        }
        repo.setDiary(inv.id, { ...fields, diary_pending: 0 });
        diaryErrors.delete(inv.account_uuid ?? null);
        diaryRetryAt.delete(inv.id);
      } catch (e) {
        console.error(`Copy to ServiceM8 diary failed for invoice ${inv.id}: ${e.message}`);
        diaryErrors.set(inv.account_uuid ?? null, diaryProblem(e));
        diaryRetryAt.set(inv.id, Date.now() + (/\b429\b/.test(e.message) ? 60000 : 5 * 60000));
      }
    }
  }
  /** The summary note for a job's diary (plain text; ServiceM8 shows it as written). */
  function summaryText(jobUUID, accountUUID) {
    const sm = repo.getJobSummary(jobUUID);
    const t = sm.totals || {};
    const tz = settingsFor(accountUUID).timezone || 'UTC';
    const m = (n) => (n < 0 ? '-' : '') + '$' + Math.abs(Number(n) || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const when = new Date().toLocaleString('en-AU', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const bills = (sm.invoices || []).filter((i) => i.status === 'ready' && !i.duplicate_of);
    const lines = [`Job Costs summary (updated ${when})`,
      `Costs: ${m(t.total)} ex GST from ${t.invoiceCount || 0} bill${t.invoiceCount === 1 ? '' : 's'}`,
      `Paid: ${m(t.paid)} · Still to pay: ${m(t.outstanding)}`];
    if (t.quote != null) lines.push(`Quoted: ${m(t.quote)} ex GST · Profit so far: ${m(t.margin)} (${t.marginPct}%)`);
    if (t.mistakes > 0.004) lines.push(`Screw-ups: ${m(t.mistakes)}`);
    const flagged = repo.checkFlagsFor(accountUUID, bills.map((i) => i.id)).size;
    if (flagged) lines.push(`⚠ ${flagged} bill${flagged === 1 ? '' : 's'} flagged by a statement check`);
    // each bill: paid or not (this job's part, ex GST), and the due date of unpaid ones
    if (bills.length) {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
      const day = (d) => new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
      lines.push('');
      const shown = bills.slice(0, 25);
      for (const i of shown) {
        const st = i.payment_state === 'paid' ? '✓' : i.payment_state === 'part' ? '◐' : '✗';
        const what = [i.supplier || 'Unknown supplier', i.invoice_number ? '#' + i.invoice_number : null].filter(Boolean).join(' ');
        const due = i.payment_state === 'paid' ? 'paid' : `${i.payment_state === 'part' ? 'part paid' : 'unpaid'}${i.due_date
          ? (String(i.due_date).slice(0, 10) < today ? ` · OVERDUE (due ${day(i.due_date)})` : ` · due ${day(i.due_date)}`) : ''}`;
        lines.push(`${st} ${what} – ${m(i.job_total)} – ${due}`);
      }
      if (bills.length > shown.length) lines.push(`+ ${bills.length - shown.length} more – open Job Costs to see them all`);
    }
    let text = lines.join('\n');
    if (text.length > 3000) text = text.slice(0, 2960).replace(/\n[^\n]*$/, '') + '\n… open Job Costs to see the rest';
    return { text, empty: !bills.length && t.quote == null };
  }
  async function summaryPass() {
    for (const row of repo.dirtySummaries()) {
      const acc = row.account_uuid ?? null;
      if (!row.known) { repo.clearSummaryDirty(row.job_uuid); continue; } // job not in Job Costs
      if (!settingsFor(acc).diary_summary || repo.isStockJob(row.job_uuid)) { repo.clearSummaryDirty(row.job_uuid); continue; }
      const { text, empty } = summaryText(row.job_uuid, acc);
      const same = row.text && row.text.split('\n').slice(1).join('\n') === text.split('\n').slice(1).join('\n'); // only the time differs
      if (same || (empty && !row.note_uuid)) { repo.clearSummaryDirty(row.job_uuid); continue; }
      if ((diaryRetryAt.get('s:' + row.job_uuid) || 0) > Date.now()) continue;
      const token = await diaryToken(acc);
      if (!token) continue;
      try {
        // a fresh note each time it changes (the old one goes), so the summary is always at the top of the diary
        if (row.note_uuid) {
          try { await diaryApi.removeJobNote(row.note_uuid, token); } catch (e) {
            if (/\b429\b/.test(e.message)) throw e; // busy: try again shortly
            // already deleted in ServiceM8: fine
          }
          repo.saveSummaryNote(row.job_uuid, null, null); // gone: written again even if adding the new one fails below
        }
        const uuid = await diaryApi.addJobNote({ jobUUID: row.job_uuid, text }, token);
        repo.saveSummaryNote(row.job_uuid, uuid, text);
        repo.clearSummaryDirty(row.job_uuid);
        diaryRetryAt.delete('s:' + row.job_uuid);
      } catch (e) {
        console.error(`Diary summary for job ${row.job_uuid} failed: ${e.message}`);
        diaryErrors.set(acc, diaryProblem(e));
        diaryRetryAt.set('s:' + row.job_uuid, Date.now() + (/\b429\b/.test(e.message) ? 60000 : 5 * 60000));
      }
    }
  }
  app.locals.summaryPass = summaryPass;
  let diaryKick = null;
  const kickDiary = () => { if (!diaryKick) diaryKick = setTimeout(() => { diaryKick = null; syncDiary(); }, 1500); };
  app.locals.syncDiary = syncDiary;
  app.locals.startDiaryWorker = (seconds = 30) => setInterval(syncDiary, seconds * 1000).unref();

  /** Spot invoices whose diary file was deleted in ServiceM8 (asked about on the card). */
  async function checkDiaryDeletions(jobUUID, token) {
    const jobs = repo.familyJobUUIDs(jobUUID);
    const linked = repo.diaryLinked(jobs).filter((i) => i.sm8_attachment_uuid && !i.sm8_missing);
    if (!linked.length || !token) return;
    const live = new Set((await diaryApi.listJobFiles(jobs, token)).filter((f) => f.active).map((f) => f.uuid));
    for (const inv of linked) if (!live.has(inv.sm8_attachment_uuid)) repo.setDiary(inv.id, { sm8_missing: 1 });
  }

  /** A job by its number: one Job Costs knows, or else looked up in ServiceM8 (and remembered). */
  async function jobByNumber(accountUUID, number) {
    const known = repo.findJobByNumber(accountUUID, number);
    const token = await accessTokenFor(accountUUID, eventTokens.get(accountUUID ?? null));
    if (known) {
      // What we have here could be out of date (a job saved under the wrong number): check it with ServiceM8 first.
      const info = token ? await fetchJobImpl(known, token).catch(() => null) : null;
      if (!info || !info.jobNumber || String(info.jobNumber) === String(number)) return repo.getJob(known);
      repo.ensureJob({ jobUUID: known, accountUUID, ...(withStockFlag(info, accountUUID) || {}) }); // put the right number on it
      fetchedAt.set(known, Date.now());
    }
    if (!token) return null;
    const uuid = await findJobByNumberImpl(String(number), token);
    if (!uuid) return null;
    // Never open a job under the wrong number: the job must really be this number (in ServiceM8, and here if it's known).
    const local = repo.getJob(uuid);
    if (local && local.job_number && String(local.job_number) !== String(number)) return null;
    const info = await fetchJobImpl(uuid, token);
    if (info && info.jobNumber && String(info.jobNumber) !== String(number)) return null;
    return repo.ensureJob({ jobUUID: uuid, accountUUID, ...(withStockFlag(info, accountUUID) || {}), jobNumber: (info && info.jobNumber) || String(number) });
  }
  // Invoices with a job number Job Costs hasn't seen (e.g. completed jobs): look them up.
  // A statement read in the Inbox (uploaded or from Outlook) is filed under Statement check, ready to run.
  processor.onStatement = app.locals.onStatement = (inv, read) => {
    const name = inv.file_name || 'Statement.pdf';
    const rel = saveFile(path.join(folderFor(inv.account_uuid), 'statements'), name, fs.readFileSync(path.join(repo.filesDir, inv.file_path)));
    const c = repo.createCheck(inv.account_uuid ?? null, { fileName: name, filePath: rel, mimeType: inv.mime_type });
    repo.updateCheck(c.id, { status: 'waiting', supplier: read.supplier_name || null, statement_date: read.invoice_date || null });
    if (read.total != null && isFinite(read.total)) repo.db.prepare('UPDATE statement_checks SET arrived_total = ? WHERE id = ?').run(Math.round(read.total * 100) / 100, c.id);
    // run it straight away (one statement at a time), so the report is ready when it's opened
    if (checker) {
      repo.updateCheck(c.id, { status: 'reading', error: null, attempts: 0 });
      statementQueue = statementQueue.then(() => runCheck(inv.account_uuid ?? null, c.id)).catch((e) => console.error(`Statement check ${c.id}: ${e.message}`));
    }
    return c;
  };
  let statementQueue = Promise.resolve();
  // ---------- price check of each invoice as it arrives ----------
  let priceQueue = Promise.resolve(); // one at a time
  function priceCheck(invoiceId, { priceListId = null, auto = false, note = null } = {}) {
    const inv = repo.getInvoice(invoiceId);
    if (!inv || inv.status !== 'ready' || !checker) return { started: false };
    const pl = priceListId ? repo.getPriceList(inv.account_uuid ?? null, priceListId) : repo.priceListFor(inv.account_uuid ?? null, inv.supplier);
    if (!pl) { if (!inv.price_check_status) repo.setPriceCheck(inv.id, { status: 'none' }); return { started: false }; }
    if (auto && inv.price_check_status === 'done') return { started: false }; // already checked; "Check again" redoes it
    repo.setPriceCheck(inv.id, { status: 'checking' });
    priceQueue = priceQueue.then(() => runPriceCheck(inv.id, pl, note)).catch(() => {});
    return { started: true, price_list: pl.supplier };
  }
  async function runPriceCheck(invoiceId, pl, note = null) {
    const inv = repo.getInvoice(invoiceId);
    if (!inv) return;
    try {
      const c = (n) => Math.round((Number(n) || 0) * 100);
      const money_checks = {
        adds_up: inv.subtotal == null || inv.tax == null || inv.total == null ? null : Math.abs(c(inv.subtotal) + c(inv.tax) - c(inv.total)) <= 2,
        subtotal_ex_gst: inv.subtotal, gst: inv.tax, total_inc_gst: inv.total,
      };
      // the job it's on (or suggested for), with the notes from ServiceM8 where we can get them
      const jobUUID = (repo.jobsOnInvoice(inv.id)[0] || {}).job_uuid || inv.origin_job_uuid || inv.suggested_job_uuid || null;
      let job = null;
      if (jobUUID) {
        const local = repo.getJob(jobUUID) || {};
        const token = await accessTokenFor(inv.account_uuid ?? null, eventTokens.get(inv.account_uuid ?? null)).catch(() => null);
        const info = token ? await fetchJobImpl(jobUUID, token).catch(() => null) : null;
        job = { job_number: local.job_number, client: local.client_name, address: local.job_title, quoted_price_ex_gst: local.quote_amount ?? null, notes: (info && info.description) || null };
      }
      const rulesUsed = repo.rulesFor(inv.account_uuid ?? null, [inv.invoice_number], inv.supplier || '');
      const result = await checker.reviewInvoice({
        business: settingsFor(inv.account_uuid ?? null).business_type,
        invoice: { supplier: inv.supplier, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date, subtotal_ex_gst: inv.subtotal, gst: inv.tax, total_inc_gst: inv.total,
          references: (() => { try { return JSON.parse(inv.refs || '[]'); } catch { return []; } })(), lines: repo.itemsOf(inv.id).map(({ paid, ...x }) => x) },
        rules: rulesUsed.map((r) => r.text),
        notes_for_this_check: note || null,
        job, money_checks,
      }, { priceList: pl, invoiceFile: inv.file_path && isSupported(inv.file_name, inv.mime_type) ? { file_path: inv.file_path, file_name: inv.file_name, mime_type: inv.mime_type } : null });
      recordUsage(inv.account_uuid ?? null, 'price_check', result && result.usage);
      repo.setPriceCheck(inv.id, { status: 'done', result: { ...result, money_checks, note: note || null, price_list: { id: pl.id, supplier: pl.supplier, name: pl.name }, checked_at: new Date().toISOString() } });
      repo.markRulesUsed(rulesUsed, `price check of invoice ${inv.invoice_number || inv.id}`);
    } catch (e) {
      console.error(`Price check of invoice ${invoiceId}: ${e.message}`);
      if (e && e.usage) recordUsage(repo.getInvoice(invoiceId)?.account_uuid ?? null, 'price_check', e.usage);
      repo.setPriceCheck(invoiceId, { status: 'error', result: { error: /credit balance/i.test(e.message || '') ? 'Your Claude API account is out of credit.' : e.message } });
    }
  }
  processor.afterRead = app.locals.priceCheck = (id, opts) => priceCheck(id, { auto: true, ...(opts || {}) });
  // Count each Claude request per business, with an estimate of what it cost (USD).
  const recordUsage = app.locals.recordUsage = (accountUUID, kind, u) => {
    const pr = config.claudePrices || { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 };
    const t = { input: (u && u.input_tokens) || 0, output: (u && u.output_tokens) || 0, cacheWrite: (u && u.cache_creation_input_tokens) || 0, cacheRead: (u && u.cache_read_input_tokens) || 0 };
    const cost = (t.input * pr.input + t.output * pr.output + t.cacheWrite * pr.cacheWrite + t.cacheRead * pr.cacheRead) / 1e6;
    try { repo.addUsage(accountUUID, kind, { ...t, cost }); } catch (e) { console.error(`Usage not counted: ${e.message}`); }
  };
  processor.onUsage = recordUsage;
  // The invoice reader stopped working (its key was refused / expired, or the account is out of credit): a warning on the pages
  // kept on the reader itself (one reader, whichever part of the app asks)
  processor.onReaderStatus = (kind) => { processor.readerProblem = kind ? { kind, at: new Date().toISOString() } : null; };
  /** What to warn about, for this business: { kind: 'key' | 'credit', failed } or null */
  const readerWarning = (accountUUID) => {
    const failed = repo.readerFailures(accountUUID); const rp = processor.readerProblem || null;
    if (!rp && !failed) return null;
    return { kind: rp ? rp.kind : 'key', failed, since: rp ? rp.at : null };
  };
  app.locals.readerWarning = readerWarning;

  processor.lookupJobs = app.locals.lookupJobs = async (invoiceId) => {
    const inv = repo.getInvoice(invoiceId);
    let found = false;
    for (const n of repo.jobNumbersOn(invoiceId)) {
      if (repo.findJobByNumber(inv.account_uuid, n)) continue;
      if (await jobByNumber(inv.account_uuid, n).catch(() => null)) found = true;
    }
    return found;
  };

  /** Read the statement (once), find each invoice and its jobs, then have Claude review it all. */
  const stopRequested = new Set(); // checks asked to stop (they stop at the next step)
  async function runCheck(accountUUID, id) {
    const now = () => new Date().toISOString();
    stopRequested.delete(id);
    const stillWanted = () => {
      const cur = repo.db.prepare('SELECT status FROM statement_checks WHERE id = ?').get(id);
      if (stopRequested.has(id) || !cur || !['reading', 'checking'].includes(cur.status)) { const e = new Error('stopped'); e.stopped = true; throw e; }
    };
    const progress = (text) => { stillWanted(); repo.updateCheck(id, { progress: text, progress_at: now() }); };
    try {
      let c = repo.getCheck(accountUUID, id);
      repo.updateCheck(id, { started_at: now() });
      let statement = c.statement;
      if (!statement) {
        repo.updateCheck(id, { status: 'reading' });
        progress('Reading the statement…');
        statement = await checker.readStatement({ filePath: path.join(repo.filesDir, c.file_path), fileName: c.file_name, mimeType: c.mime_type });
        recordUsage(accountUUID, 'statement_read', statement && statement.usage);
        repo.updateCheck(id, { statement, supplier: statement.supplier_name || null, statement_date: statement.statement_date || null });
      }
      repo.updateCheck(id, { status: 'checking' });
      c = repo.getCheck(accountUUID, id);
      const inRange = (d) => (!c.date_from || (d && d >= c.date_from)) && (!c.date_to || (d && d <= c.date_to));
      const seen = new Set();
      const lines = (statement.lines || []).filter((l) => ['invoice', 'credit'].includes(l.type) && inRange(l.date))
        .filter((l) => { const k = `${l.reference}|${l.type}|${Number(l.amount).toFixed(2)}`; return !seen.has(k) && seen.add(k); });
      // Invoices on the statement that aren't in Job Costs yet: look for their emails in Outlook and import them.
      const missing = lines.filter((l) => l.type === 'invoice' && !repo.findInvoiceByNumber(accountUUID, l.reference, statement.supplier_name)).map((l) => l.reference);
      if (missing.length && repo.getOutlook(accountUUID)) {
        progress(`Looking for ${missing.length} invoice${missing.length === 1 ? '' : 's'} in Outlook…`);
        try {
          const r = await outlook.findAndImport({ repo, config, api: outlookApi, accountKey: accountUUID, references: missing,
            onMail: (mail, account) => processMail(mail, { accountUUID: account || null, source: 'outlook' }),
            onProgress: (k, n) => progress(`Looking for invoices in Outlook (${k}/${n})…`) });
          if (r.found.length) {
            progress(`Reading ${r.found.length} invoice${r.found.length === 1 ? '' : 's'} found in Outlook…`);
            let timer;
            await Promise.race([processor.idle(), new Promise((res) => { timer = setTimeout(res, 4 * 60 * 1000); })]);
            clearTimeout(timer);
          }
          c.found_in_outlook = r.found;
        } catch (e) { console.error(`Statement check ${id}: Outlook search failed: ${e.message}`); }
      }
      const token = await accessTokenFor(accountUUID, eventTokens.get(accountUUID ?? null));
      const jobInfo = new Map();
      const jobsTotal = new Set(lines.flatMap((l) => { const i = repo.findInvoiceByNumber(accountUUID, l.reference, statement.supplier_name); return i ? repo.jobsOnInvoice(i.id).map((j) => j.job_uuid) : []; })).size;
      const matched = [];
      const forClaude = [];
      const invoiceFiles = [];
      for (const l of lines) {
        const inv = repo.findInvoiceByNumber(accountUUID, l.reference, statement.supplier_name);
        const jobs = [];
        if (inv) {
          // the jobs it's on; one that's still waiting in the Inbox: the job suggested for it
          let onJobs = repo.jobsOnInvoice(inv.id).map((j) => ({ ...j, suggested: false }));
          if (!onJobs.length && inv.suggested_job_uuid) onJobs = [{ job_uuid: inv.suggested_job_uuid, job_number: (repo.getJob(inv.suggested_job_uuid) || {}).job_number, suggested: true }];
          for (const j of onJobs) {
            if (!jobInfo.has(j.job_uuid)) {
              progress(`Getting job ${jobInfo.size + 1}${jobsTotal ? ' of ' + jobsTotal : ''} from ServiceM8…`);
              const info = token ? await fetchJobImpl(j.job_uuid, token).catch(() => null) : null;
              const local = repo.getJob(j.job_uuid) || {};
              jobInfo.set(j.job_uuid, {
                job_number: local.job_number || j.job_number, client: (info && info.clientName) || local.client_name || null,
                address: (info && (info.address || info.jobTitle)) || local.job_title || null, status: (info && info.status) || local.sm8_status || null,
                quoted_price_ex_gst: local.quote_amount ?? null, notes: (info && info.description) || null,
                servicem8_badges: (info && info.badges) || [],
              });
            }
            jobs.push({ job_uuid: j.job_uuid, job_number: jobInfo.get(j.job_uuid).job_number, badges: jobInfo.get(j.job_uuid).servicem8_badges, suggested: j.suggested });
          }
          if (inv.file_path && invoiceFiles.length < 40 && isSupported(inv.file_name, inv.mime_type)) {
            invoiceFiles.push({ reference: l.reference, file_path: inv.file_path, file_name: inv.file_name, mime_type: inv.mime_type });
          }
        }
        matched.push({ reference: l.reference, date: l.date, amount: l.amount, type: l.type, from_outlook: (c.found_in_outlook || []).includes(l.reference),
          invoice: inv ? { id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number, total: inv.total, paid: repo.itemsOf(inv.id).every((x) => x.paid) } : null, jobs });
        forClaude.push({
          reference: l.reference, date: l.date, amount_inc_gst: l.amount, type: l.type,
          invoice: inv ? { found_in_job_costs: true, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date, total_inc_gst: inv.total, gst: inv.tax,
            references_on_invoice: (() => { try { return JSON.parse(inv.refs || '[]'); } catch { return []; } })(), lines: repo.itemsOf(inv.id).map(({ paid, ...x }) => x),
            in_stock: !!inv.kept_as_stock } : { found_in_job_costs: false },
          jobs: jobs.map((j) => jobInfo.get(j.job_uuid)),
        });
      }
      const reconcile = reconcileMoney(statement, matched, lines, { from: c.date_from, to: c.date_to, supplier: statement.supplier_name, accountUUID });
      const sup = String(statement.supplier_name || '').toLowerCase();
      const allLists = repo.listPriceLists(accountUUID);
      const word = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const fits = allLists.filter((p) => word(p.supplier).some((w) => sup.includes(w)));
      const priceLists = (fits.length ? fits : allLists).slice(0, 4);
      const rulesUsed = repo.rulesFor(accountUUID, lines.map((l) => l.reference), statement.supplier_name || '');
      progress(`Claude is checking ${lines.length} line${lines.length === 1 ? '' : 's'} against the price list, your rules and the jobs… (usually 1–4 minutes)`);
      const result = await checker.review({
        business: settingsFor(accountUUID).business_type,
        statement: { supplier: statement.supplier_name, account_number: statement.account_number, statement_date: statement.statement_date, total_due: statement.total_due,
          checking_only: c.date_from || c.date_to ? `invoices dated ${c.date_from || 'any'} to ${c.date_to || 'any'}` : 'all invoices on the statement' },
        rules: rulesUsed.map((r) => r.text),
        notes_for_this_check: c.instructions || null,
        price_lists: priceLists.map((p) => `${p.supplier}: ${p.name || 'price list'} (uploaded ${String(p.created_at).slice(0, 10)})`),
        lines: forClaude,
        // Worked out in code: use these totals as they are (don't add them up again).
        money_checks: reconcile,
      }, { priceLists, invoiceFiles, onProgress: (text) => progress(text) });
      recordUsage(accountUUID, 'statement_check', result && result.usage);
      stillWanted();
      repo.updateCheck(id, { status: 'done', matched, result, reconcile, error: null, progress: null, attempts: 0, finished_at: new Date().toISOString() });
      repo.markRulesUsed(rulesUsed, `statement check of ${statement.supplier_name || 'a statement'}${statement.statement_date ? ' ' + statement.statement_date : ''}`);
    } catch (e) {
      // stopped (the Claude request is cancelled too): leave it as "not run yet", not as an error
      const cur = repo.db.prepare('SELECT status FROM statement_checks WHERE id = ?').get(id);
      if (e.stopped || (cur && cur.status === 'waiting')) { stopRequested.delete(id); if (cur && cur.status !== 'error') repo.updateCheck(id, { status: 'waiting', progress: null, error: null }); return; }
      console.error(`Statement check ${id}: ${e.message}`);
      const msg = /credit balance/i.test(e.message || '') ? 'Your Claude API account is out of credit. Add credit at console.anthropic.com, then click Run again.'
        : e.status === 429 || e.status >= 500 ? 'Claude is busy right now. Click Run again in a minute.' : e.message || 'The check failed.';
      repo.updateCheck(id, { status: 'error', error: msg, progress: null, finished_at: new Date().toISOString() });
    }
  }
  app.locals.runCheck = runCheck;

  /**
   * Plain arithmetic, no AI: do the statement's lines add up to its printed total, does each
   * statement amount match the invoice in Job Costs, and does each invoice add up to its own total.
   * All in cents, so there's no rounding drift.
   */
  function reconcileMoney(statement, matched, checkedLines, { from = null, to = null, supplier = null, accountUUID = null } = {}) {
    const c = (n) => Math.round((Number(n) || 0) * 100);
    const $ = (cents) => cents / 100;
    const all = (statement.lines || []);
    const seenAll = new Set();
    const unique = all.filter((l) => { const k = `${l.reference}|${l.type}|${c(l.amount)}`; return !seenAll.has(k) && seenAll.add(k); });
    const owing = unique.filter((l) => l.type !== 'payment').reduce((s, l) => s + c(l.amount), 0);
    const withPayments = unique.reduce((s, l) => s + c(l.amount), 0);
    const total = statement.total_due == null ? null : c(statement.total_due);
    const statementAddsUp = total == null ? null : Math.abs(owing - total) <= 1 || Math.abs(withPayments - total) <= 1;
    const amountMismatches = [];
    const invoiceMath = [];
    for (const m of matched) {
      if (!m.invoice) continue;
      const inv = repo.getInvoice(m.invoice.id);
      if (!inv) continue;
      // a credit with the invoice's number isn't the invoice: only invoice lines are compared
      if (m.type !== 'credit' && inv.total != null && Math.abs(c(inv.total) - c(m.amount)) > 1) {
        amountMismatches.push({ reference: m.reference, on_statement: $(c(m.amount)), in_job_costs: $(c(inv.total)), difference: $(c(m.amount) - c(inv.total)) });
      }
      if (m.type !== 'credit' && inv.subtotal != null && inv.tax != null && inv.total != null && Math.abs(c(inv.subtotal) + c(inv.tax) - c(inv.total)) > 2) {
        invoiceMath.push({ reference: m.reference, subtotal: $(c(inv.subtotal)), gst: $(c(inv.tax)), total: $(c(inv.total)), difference: $(c(inv.total) - c(inv.subtotal) - c(inv.tax)) });
      }
    }
    const checked = checkedLines.reduce((s, l) => s + c(l.amount), 0);
    // The rest of the statement (only when a date range was chosen): earlier months, quickly – no price or job check.
    const outside = (from || to) ? unique.filter((l) => l.type !== 'payment' && !((!from || (l.date && l.date >= from)) && (!to || (l.date && l.date <= to)))) : [];
    const earlierLines = outside.filter((l) => !from || !l.date || l.date < from);
    const laterLines = outside.filter((l) => !earlierLines.includes(l));
    const earlier = earlierLines.map((l) => {
      const inv = l.type === 'invoice' ? repo.findInvoiceByNumber(accountUUID, l.reference, supplier) : null;
      const items = inv ? repo.itemsOf(inv.id) : [];
      return { reference: l.reference, date: l.date, amount: $(c(l.amount)), type: l.type, invoice_id: inv ? inv.id : null,
        in_job_costs: !!inv, paid: !!inv && items.length > 0 && items.every((x) => x.paid) };
    });
    const sum = (arr) => $(arr.reduce((s, l) => s + c(l.amount), 0));
    const rest = (from || to) ? {
      earlier_count: earlierLines.length, earlier_total: sum(earlierLines),
      later_count: laterLines.length, later_total: sum(laterLines),
      payments_total: sum(unique.filter((l) => l.type === 'payment')),
      // you marked these paid, but the supplier still lists them as owing
      paid_but_listed: earlier.filter((l) => l.paid && l.type === 'invoice'),
      earlier_unpaid: earlier.filter((l) => !l.paid && l.type === 'invoice'),
      earlier_credits: earlier.filter((l) => l.type === 'credit'),
    } : null;
    return {
      period: from || to ? { from, to } : null,
      rest,
      statement_total: total == null ? null : $(total),
      statement_lines_total: $(owing),
      statement_adds_up: statementAddsUp,
      checked_count: checkedLines.length,
      checked_total_inc_gst: $(checked),
      not_in_job_costs: matched.filter((m) => !m.invoice).map((m) => m.reference),
      amount_mismatches: amountMismatches,
      invoice_math: invoiceMath,
      ok: statementAddsUp !== false && !amountMismatches.length && !invoiceMath.length,
    };
  }
  const appStarted = Date.now();
  // Checks interrupted by a restart: run them again, but not forever (a check that keeps getting cut short stops).
  if (checker) setTimeout(() => {
    for (const c of repo.db.prepare("SELECT id, account_key, attempts, progress_at, started_at FROM statement_checks WHERE status IN ('reading', 'checking')").all()) {
      if (Date.parse(c.progress_at || c.started_at || 0) >= appStarted) continue; // started by this app, not cut short
      if ((c.attempts || 0) >= 2) {
        repo.updateCheck(c.id, { status: 'error', progress: null, attempts: 0, finished_at: new Date().toISOString(),
          error: 'The app restarted 3 times while this check was running, so it was stopped. Try a shorter date range, or send the Render logs from that time.' });
        console.error(`Statement check ${c.id}: stopped after 3 restarts`);
        continue;
      }
      repo.updateCheck(c.id, { attempts: (c.attempts || 0) + 1 });
      console.log(`Statement check ${c.id}: carrying on after a restart (attempt ${(c.attempts || 0) + 2})`);
      runCheck(c.account_key || null, c.id).catch(() => {});
    }
  }, 3000).unref?.();

  const redirectUri = () => `${config.publicUrl}/servicem8/oauth/callback`;
  const sm8Notes = new Map(); // job -> why ServiceM8 info is missing (shown on the card)
  const htmlPage = (title, body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
    <body style="margin:0;background:#f4f7f6;font:15px/1.5 'Segoe UI',Arial,sans-serif;color:#17312b;display:flex;min-height:100vh;align-items:center;justify-content:center">
    <div style="background:#fff;border:1px solid #e3ece9;border-radius:18px;padding:28px 32px;max-width:460px;box-shadow:0 6px 18px rgba(16,40,34,.08)">${body}</div></body>`;

  // ---------- ServiceM8 ----------

  // Installing the add-on: ServiceM8 sends the user here; we ask ServiceM8 for approval.
  app.get('/servicem8/activate', (req, res) => {
    if (!config.servicem8AppId) {
      return res.status(500).type('html').send(htmlPage('Job Costs', '<h2>Almost there</h2><p>Set <b>SERVICEM8_APP_ID</b> (and <b>SERVICEM8_APP_SECRET</b>) in Render, then try again.</p>'));
    }
    res.redirect(approvalUrl(0));
  });

  // Permissions to ask for, best first. If ServiceM8 rejects one, the next (smaller) set is tried.
  const BASE_SCOPES = 'read_jobs read_customers read_job_materials';
  const scopeSets = () => [...new Set([config.servicem8Scopes, `${BASE_SCOPES} read_attachments manage_attachments read_job_notes publish_job_notes`,
    `${BASE_SCOPES} manage_attachments publish_job_notes`, `${BASE_SCOPES} manage_attachments`, BASE_SCOPES].map((x) => x.trim().replace(/\s+/g, ' ')))];
  function approvalUrl(attempt) {
    const state = jwt.sign({ purpose: 'sm8-oauth', attempt }, config.sessionSecret, { expiresIn: '15m' });
    return oauth.authorizeUrl({ appId: config.servicem8AppId, redirectUri: redirectUri(), scope: scopeSets()[attempt], state });
  }

  // ServiceM8 sends the user back here after they approve.
  app.get('/servicem8/oauth/callback', async (req, res) => {
    let st;
    try {
      st = jwt.verify(String(req.query.state || ''), config.sessionSecret);
      if (st.purpose !== 'sm8-oauth') throw new Error('bad state');
    } catch {
      return res.status(400).type('html').send(htmlPage('Job Costs', '<h2>That link has expired</h2><p>Please install / activate the add-on again from ServiceM8.</p>'));
    }
    const attempt = Number(st.attempt) || 0;
    if (/scope/i.test(`${req.query.error || ''} ${req.query.error_description || ''}`) && attempt + 1 < scopeSets().length) {
      console.log(`ServiceM8 rejected permissions "${scopeSets()[attempt]}"; trying "${scopeSets()[attempt + 1]}"`);
      return res.redirect(approvalUrl(attempt + 1));
    }
    if (req.query.error || !req.query.code) {
      return res.status(400).type('html').send(htmlPage('Job Costs', `<h2>Not connected</h2><p>ServiceM8 said: ${String(req.query.error_description || req.query.error || 'no approval code').replace(/</g, '&lt;')}</p>`));
    }
    try {
      const tokens = await oauth.exchangeCode({ appId: config.servicem8AppId, appSecret: config.servicem8AppSecret, code: String(req.query.code), redirectUri: redirectUri() });
      console.log(`ServiceM8 approved permissions: ${scopeSets()[attempt]}`);
      const diaryOk = /attachments/.test(scopeSets()[attempt]);
      const acc = await oauth.fetchAccount(tokens.accessToken);
      if (acc) {
        repo.saveTokens(acc.accountUUID, tokens);
        // what this approval allowed (shown when something can't be read)
        repo.saveSettings(acc.accountUUID, { granted_scopes: scopeSets()[attempt], granted_at: new Date().toISOString(), asked_scopes: scopeSets()[0] });
        await syncJobs(acc.accountUUID, tokens.accessToken, { force: true }).catch(() => {});
      } else {
        // Couldn't tell which account: keep it until the first Job Costs click says.
        repo.savePendingTokens(tokens);
      }
      res.type('html').send(htmlPage('Job Costs connected', `<div style="font-size:40px">✅</div><h2 style="margin:6px 0">Job Costs is connected</h2>
        <p>${acc && acc.name ? `Connected to <b>${String(acc.name).replace(/</g, '&lt;')}</b>. ` : ''}Open any job in ServiceM8 and click <b>Job Costs</b>.</p>${diaryOk ? '' : '<p>Note: ServiceM8 didn\u2019t allow access to the job diary, so invoices won\u2019t be copied there.</p>'}${/read_job_payments/.test(scopeSets()[attempt]) ? '<p>✓ Customer payments can be read (Statement check and each job show what the customer has paid).</p>' : '<p>Note: ServiceM8 didn\u2019t allow reading customer payments, so what customers have paid can\u2019t be shown.</p>'}<p style="color:#6b8a82">You can close this page.</p>`));
    } catch (e) {
      console.error(`ServiceM8 connect failed: ${e.message}`);
      res.status(502).type('html').send(htmlPage('Job Costs', `<h2>Couldn't connect to ServiceM8</h2><p>${String(e.message).replace(/</g, '&lt;')}</p><p>Check SERVICEM8_APP_ID and SERVICEM8_APP_SECRET in Render, then try again.</p>`));
    }
  });

  app.get('/manifest.json', (req, res) => {
    res.json({
      name: 'Job Costs',
      version: '1.0',
      iconURL: `${config.publicUrl}/icon.png`,
      supportURL: config.publicUrl,
      ...(config.supportEmail ? { supportEmail: config.supportEmail } : {}),
      actions: [
        { name: 'Job Costs', type: 'online', entity: 'job', iconURL: `${config.publicUrl}/icon.png`, event: 'job_costs_open' },
        { name: 'Job Costs', type: 'app', entity: 'job', iconURL: `${config.publicUrl}/icon.png`, event: 'job_costs_open' }, // the iPhone / iPad app
      ],
      menuItems: [
        { name: 'Job Costs', type: 'addon', iconURL: `${config.publicUrl}/icon.png`, event: 'job_costs_menu' }, // the Add-ons menu
        { name: 'Job Costs', type: 'app', iconURL: `${config.publicUrl}/icon.png`, event: 'job_costs_menu' }, // the app's More tab
      ],
    });
  });

  // The window ServiceM8 shows: our page in a frame, sized to fit (the app shows it full screen).
  // (The viewport line makes phones use their real width: without it the ServiceM8 app draws the window
  // at desktop width and shrinks it, which squeezes and cuts the page.)
  const windowHtml = (url, size = 'compact') => `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #f4f7f6; }</style>
<script src="https://platform.servicem8.com/sdk/1.0/sdk.js"></script>
<script>
var sm8 = null;
try { sm8 = SMClient.init(); } catch (e) {}
function fit(size) {
  try {
    // Leave room for the browser's tabs, address bar and ServiceM8's top bar.
    var aw = (screen.availWidth || 1320), ah = (screen.availHeight || 860);
    if (size === 'full') sm8.resizeWindow(Math.max(700, Math.min(1320, aw - 100)), Math.max(480, Math.min(820, ah - 260)));
    else sm8.resizeWindow(Math.min(500, aw - 40), Math.max(420, Math.min(680, ah - 260)));
  } catch (e) {}
}
fit(${JSON.stringify(size)});
window.addEventListener('message', function (e) {
  if (e.origin === ${JSON.stringify(new URL(config.publicUrl).origin)} && e.data && e.data.jobcosts === 'size') fit(e.data.size);
});
</script>
<iframe src="${url}" style="position:fixed;top:0;left:0;right:0;bottom:0;width:100%;height:100%;border:0;display:block" allow="clipboard-write"></iframe>`;

  // ================= The picking list: a separate ServiceM8 add-on run by this server =================
  const pickRedirect = () => `${config.publicUrl}/pick/servicem8/oauth/callback`;
  const PICK_SCOPES = ['read_jobs read_job_materials read_customers publish_job_notes', 'read_jobs read_job_materials read_customers'];
  const pickApproval = (attempt) => oauth.authorizeUrl({ appId: config.pickAppId, redirectUri: pickRedirect(), scope: PICK_SCOPES[attempt],
    state: jwt.sign({ purpose: 'pick-oauth', attempt }, config.sessionSecret, { expiresIn: '15m' }) });
  /** A ServiceM8 token for the picking list: its own approval, or Job Costs' if the business has both. */
  async function pickTokenFor(accountUUID, eventToken) {
    const t = repo.getAppTokens(accountUUID, 'pick');
    if (!t) return accessTokenFor(accountUUID, eventToken || eventTokens.get(accountUUID ?? null));
    if (t.refreshToken && Date.parse(t.expiresAt) - Date.now() < 120000) {
      try { const fresh = await oauth.refreshAccessToken({ appId: config.pickAppId, appSecret: config.pickAppSecret, refreshToken: t.refreshToken });
        repo.saveAppTokens(accountUUID, 'pick', fresh); return fresh.accessToken; }
      catch (e) { console.error(`Picking list token refresh failed: ${e.message}`); }
    }
    return t.accessToken;
  }
  const pickName = () => config.pickAddonName || 'Picking List Creator';
  app.get('/pick/servicem8/activate', (req, res) => {
    if (!config.pickAppId) return res.status(500).type('html').send(htmlPage(pickName(), '<h2>Almost there</h2><p>Set <b>PICK_APP_ID</b> and <b>PICK_APP_SECRET</b> in Render, then try again.</p>'));
    res.redirect(pickApproval(0));
  });
  app.get('/pick/servicem8/oauth/callback', async (req, res) => {
    let st;
    try { st = jwt.verify(String(req.query.state || ''), config.sessionSecret); if (st.purpose !== 'pick-oauth') throw new Error('bad state'); }
    catch { return res.status(400).type('html').send(htmlPage(pickName(), '<h2>That link has expired</h2><p>Please install the add-on again from ServiceM8.</p>')); }
    const attempt = Number(st.attempt) || 0;
    if (/scope/i.test(`${req.query.error || ''} ${req.query.error_description || ''}`) && attempt + 1 < PICK_SCOPES.length) return res.redirect(pickApproval(attempt + 1));
    if (req.query.error || !req.query.code) return res.status(400).type('html').send(htmlPage(pickName(), `<h2>Not connected</h2><p>ServiceM8 said: ${String(req.query.error_description || req.query.error || 'no approval code').replace(/</g, '&lt;')}</p>`));
    try {
      const tokens = await oauth.exchangeCode({ appId: config.pickAppId, appSecret: config.pickAppSecret, code: String(req.query.code), redirectUri: pickRedirect() });
      const acc = await oauth.fetchAccount(tokens.accessToken);
      if (acc) { repo.ensureAccount(acc.accountUUID); repo.saveAppTokens(acc.accountUUID, 'pick', tokens); repo.saveSettings(acc.accountUUID, { pick_enabled: true }); }
      else repo.saveAppTokens('__pending__', 'pick', tokens);
      res.type('html').send(htmlPage(`${pickName()} connected`, `<div style="font-size:40px">✅</div><h2 style="margin:6px 0">${pickName()} is connected</h2>
        <p>Open any job in ServiceM8 and click <b>${pickName()}</b>.</p><p style="color:#6b8a82">You can close this page.</p>`));
    } catch (e) {
      console.error(`Picking list connect failed: ${e.message}`);
      res.status(502).type('html').send(htmlPage(pickName(), `<h2>Couldn't connect to ServiceM8</h2><p>${String(e.message).replace(/</g, '&lt;')}</p><p>Check PICK_APP_ID and PICK_APP_SECRET in Render.</p>`));
    }
  });
  app.get('/pick/manifest.json', (req, res) => {
    const name = pickName(); const icon = `${config.publicUrl}/icon-pick.png`;
    res.json({
      $schema: 'https://api.servicem8.com/api_1.0/addonsdk/manifest-schema/v1.json',
      name, version: '1.0', iconURL: icon, supportURL: `${config.publicUrl}/help`,
      ...(config.supportEmail ? { supportEmail: config.supportEmail } : {}),
      actions: [
        { name, type: 'online', entity: 'job', iconURL: icon, event: 'pick_list_open' },
        { name, type: 'app', entity: 'job', iconURL: icon, event: 'pick_list_open' }, // the iPhone / iPad app
      ],
    });
  });
  // Someone clicked the picking list on a job.
  app.post('/pick/servicem8/addon', express.text({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const reply = (html) => res.set('Cache-Control', 'no-store').json({ eventResponse: html });
    let event;
    try { event = verifyEvent(req.body, config.pickAppSecret || config.servicem8AppSecret); }
    catch (e) { return reply(`<div style="font-family:sans-serif;padding:16px"><b>Could not open ${pickName()}</b><p>${String(e.message).replace(/</g, '&lt;')}</p><p>Check PICK_APP_SECRET in Render matches the add-on's App Secret.</p></div>`); }
    if (!event.jobUUID) return reply(`<div style="font-family:sans-serif;padding:16px">Open ${pickName()} from a job.</div>`);
    repo.ensureAccount(event.accountUUID);
    repo.claimPendingAppTokens(event.accountUUID, 'pick');
    if (!settingsFor(event.accountUUID).pick_enabled) repo.saveSettings(event.accountUUID, { pick_enabled: true });
    if (event.accessToken) eventTokens.set(event.accountUUID ?? null, event.accessToken);
    // the job's details, notes and lines from ServiceM8 (quickly; the page shows what's there if ServiceM8 is slow)
    const work = (async () => {
      const token = await pickTokenFor(event.accountUUID, event.accessToken);
      const info = token ? await fetchJobImpl(event.jobUUID, token) : null;
      return repo.ensureJob({ jobUUID: event.jobUUID, accountUUID: event.accountUUID, ...(withStockFlag(info, event.accountUUID) || {}) });
    })();
    work.catch((e) => console.error(`Picking list click: ${e.message}`));
    let job = await Promise.race([work.catch(() => null), new Promise((r) => setTimeout(() => r(null), config.clickTimeoutMs || 3000))]);
    if (!job) job = repo.ensureJob({ jobUUID: event.jobUUID, accountUUID: event.accountUUID });
    reply(windowHtml(`${config.publicUrl}/picklist?t=${encodeURIComponent(sessionToken(job.job_uuid))}`));
  });

  // ServiceM8 calls this when someone clicks "Job Costs" on a job card.
  app.post('/servicem8/addon', express.text({ type: '*/*', limit: '1mb' }), async (req, res) => {
    // ServiceM8 expects JSON: { eventResponse: "<html to show in the window>" }.
    const reply = (html) => res.set('Cache-Control', 'no-store').json({ eventResponse: html });
    let event;
    try {
      event = verifyEvent(req.body, config.servicem8AppSecret);
    } catch (e) {
      console.error(`ServiceM8 click rejected: ${e.message} (body ${String(req.body || '').length} chars, type ${req.get('content-type') || '-'})`);
      return reply(`<div style="font-family:sans-serif;padding:16px"><b>Could not open Job Costs</b><p>${String(e.message).replace(/</g, '&lt;')}</p>
        <p>Check SERVICEM8_APP_SECRET in Render matches the add-on's App Secret.</p></div>`);
    }
    if (!event.jobUUID) {
      // From the Add-ons menu / the app's More tab: the Job Costs home page for the whole business.
      repo.ensureAccount(event.accountUUID);
      if (event.accessToken) eventTokens.set(event.accountUUID ?? null, event.accessToken);
      const claimed = repo.claimPendingTokens(event.accountUUID);
      accessTokenFor(event.accountUUID, event.accessToken).then((token) => syncJobs(event.accountUUID, token, { force: claimed })).catch(() => {});
      console.log('Job Costs opened from the menu');
      return reply(windowHtml(`${config.publicUrl}/home?t=${encodeURIComponent(accountToken(event.accountUUID))}`));
    }
    // ServiceM8 only waits a few seconds for an answer. Get the job's details from ServiceM8 if that's
    // quick; otherwise open the window straight away and finish in the background.
    let job = null;
    const t0 = Date.now();
    try {
      const work = prepareClick(event);
      work.catch((e) => console.error(`Job Costs click (background): ${e.message}`))
        .finally(() => { for (const [k, v] of sm8Notes) if (v === LOADING) sm8Notes.delete(k); });
      job = await Promise.race([work, new Promise((r) => setTimeout(() => r(null), config.clickTimeoutMs || 3000))]);
    } catch (e) {
      console.error(`Job Costs click: ${e.message}`);
    }
    console.log(`Job Costs click: job ${event.jobUUID} answered in ${Date.now() - t0} ms${job ? '' : ' (details still loading)'}`);
    if (!job) {
      job = repo.ensureJob({ jobUUID: event.jobUUID, accountUUID: event.accountUUID });
      const main = mainJobNumber(job.job_number);
      const mainUUID = main && repo.findJobByNumber(job.account_uuid, main);
      if (mainUUID) job = repo.getJob(mainUUID);
      if (!sm8Notes.get(job.job_uuid)) sm8Notes.set(job.job_uuid, LOADING);
    }
    // The window shows our page (from our own address, so everything on it works),
    // and asks ServiceM8 to make the window big enough.
    const pick = event.eventName === 'pick_list_open';
    const url = `${config.publicUrl}/${pick ? 'picklist' : 'card'}?t=${encodeURIComponent(sessionToken(job.job_uuid))}`;
    reply(windowHtml(url, pick ? 'compact' : 'full'));
  });

  const LOADING = '__loading__'; // details still coming from ServiceM8 (the card checks again shortly)
  // When each job's details (price, lines) were last read from ServiceM8. A job opened any other way than its
  // ServiceM8 button (the Inbox's "Open job", Bills, Stock, the home page) is read again so its profit is right.
  const fetchedAt = new Map();
  const REFRESH_MS = 5 * 60 * 1000;
  const refreshWaiters = new Map();
  /** Resolves when a refresh of this job (started by refreshJob) has finished. */
  const refreshDone = (jobUUID) => (sm8Notes.get(jobUUID) === LOADING ? new Promise((r) => {
    if (!refreshWaiters.has(jobUUID)) refreshWaiters.set(jobUUID, []);
    refreshWaiters.get(jobUUID).push(r);
  }) : Promise.resolve());
  const refreshFinished = (jobUUID) => { for (const r of refreshWaiters.get(jobUUID) || []) r(); refreshWaiters.delete(jobUUID); };
  function refreshJob(job, accountUUID) {
    if (!job || Date.now() - (fetchedAt.get(job.job_uuid) || 0) < REFRESH_MS || sm8Notes.get(job.job_uuid) === LOADING) return;
    fetchedAt.set(job.job_uuid, Date.now());
    sm8Notes.set(job.job_uuid, LOADING);
    (async () => {
      const token = await accessTokenFor(accountUUID, eventTokens.get(accountUUID ?? null));
      const info = await fetchJobImpl(job.job_uuid, token);
      if (info) repo.ensureJob({ jobUUID: job.job_uuid, accountUUID, ...(withStockFlag(info, accountUUID) || {}) });
      sm8Notes.set(job.job_uuid, info ? info.linesError || null : null);
      if (!info) fetchedAt.delete(job.job_uuid); // try again next time
    })().catch((e) => { console.error(`Job refresh: ${e.message}`); sm8Notes.delete(job.job_uuid); fetchedAt.delete(job.job_uuid); })
      .finally(() => refreshFinished(job.job_uuid));
  }

  /** Everything a click needs from ServiceM8: the job, its price, split parts, the job list. Returns the job to show. */
  async function prepareClick(event) {
    const claimed = repo.claimPendingTokens(event.accountUUID);
    let token = await accessTokenFor(event.accountUUID, event.accessToken);
    let info = await fetchJobImpl(event.jobUUID, token);
    // Saved access not working (e.g. revoked)? Try the pass that came with the click.
    if ((!info || info.linesError) && event.accessToken && event.accessToken !== token) {
      const alt = await fetchJobImpl(event.jobUUID, event.accessToken);
      if (alt && (!info || !alt.linesError)) { info = alt; token = event.accessToken; }
    }
    let job = repo.ensureJob({ jobUUID: event.jobUUID, accountUUID: event.accountUUID, ...(withStockFlag(info, event.accountUUID) || {}) });
    // A split part (#207974A) opens its main job (#207974): one Job Costs for the whole job.
    let partNote = null;
    const main = mainJobNumber(job.job_number);
    if (main) {
      let mainUUID = repo.findJobByNumber(job.account_uuid, main);
      if (!mainUUID) mainUUID = await findJobByNumberImpl(main, token);
      if (mainUUID) {
        const partUUID = job.job_uuid;
        const mainInfo = await fetchJobImpl(mainUUID, token);
        if (mainInfo) info = mainInfo;
        job = repo.ensureJob({ jobUUID: mainUUID, accountUUID: event.accountUUID, ...(withStockFlag(mainInfo, event.accountUUID) || { jobNumber: main }) });
        // Anything added on the split part itself (e.g. before parts were linked) belongs to the main job.
        repo.mergeJobInto(partUUID, mainUUID);
      } else {
        partNote = `This looks like part of job #${main}, but that job couldn\u2019t be found in ServiceM8, so it\u2019s shown on its own.`;
      }
    }
    repo.ensureAccount(job.account_uuid);
    if (info) fetchedAt.set(job.job_uuid, Date.now());
    if (event.accessToken) eventTokens.set(job.account_uuid ?? null, event.accessToken);
    // Remember what ServiceM8 said, so the window can explain a missing price.
    sm8Notes.set(job.job_uuid, partNote || (!token ? 'Job Costs isn\u2019t approved in ServiceM8 yet: open the add-on\u2019s install link and approve it.'
      : (info && info.linesError) || (!info ? `Couldn\u2019t read this job from ServiceM8${fetchJobImpl.lastError ? ` (${fetchJobImpl.lastError})` : ''}. Close Job Costs and open it again to retry.` : null)));
    // Sync jobs in the background; wait at most a moment so the card opens quickly.
    const sync = Promise.all([
      syncJobs(job.account_uuid, token, { force: claimed }).catch(() => {}),
      checkDiaryDeletions(job.job_uuid, token).catch((e) => console.error(`Diary check failed: ${e.message}`)),
    ]);
    kickDiary();
    await Promise.race([sync, new Promise((r) => setTimeout(r, 1500))]);
    return job;
  }

  // The Job Costs window itself (opened inside ServiceM8's window, using the click's session).
  app.get('/card', (req, res) => {
    const job = jobFromToken(req.query.t);
    if (!job) return res.status(401).type('html').send('<p style="font-family:sans-serif">Session expired. Close this window and click Job Costs again.</p>');
    // ?inv=12 opens with that invoice selected; ?back=check:5 shows a link back to that statement check
    const back = /^check:\d+$/.test(String(req.query.back || '')) ? String(req.query.back) : null;
    renderCard(res, job, { embedded: false, select: Number(req.query.inv) || null, back });
  });

  // Old links to the compact view (it's gone): the full Job Costs.
  app.get('/summary', (req, res) => res.redirect(`/card?t=${encodeURIComponent(String(req.query.t || ''))}`));

  // Reports and Inbox pages (opened from the card, using the card's session).
  for (const name of ['report', 'inbox', 'bills', 'checks', 'prices', 'stock', 'home', 'settings', 'welcome', 'picklist', 'kits', 'statements']) {
    app.get(`/${name}`, (req, res) => {
      const sess = sessionFrom(req.query.t);
      if (!sess) {
        return res.status(401).type('html').send('<p style="font-family:sans-serif">Session expired. Open Job Costs from ServiceM8 and try again.</p>');
      }
      // home: opened from the menu, so "Back" goes to the Job Costs home page instead of a job
      const boot = { token: String(req.query.t), reasons: MISTAKE_REASONS, categories: CATEGORIES, home: !sess.job };
      res.set('Cache-Control', 'no-store').type('html').send(inject(PAGES[name], boot));
    });
  }

  // Local testing without ServiceM8.
  app.get('/dev/job/:jobUUID', (req, res) => {
    if (!config.devMode) return res.status(404).send('Not found');
    const job = repo.ensureJob({ jobUUID: req.params.jobUUID, jobNumber: req.query.number || null, jobTitle: req.query.title || null,
      quoteAmount: req.query.quote ? Number(req.query.quote) : null });
    repo.ensureAccount(job.account_uuid);
    renderCard(res, job, { embedded: false });
  });

  // ---------- Card API ----------
  const api = express.Router();
  api.use(express.json({ limit: '100kb' }));
  api.use(requireSession);
  // After any change, the diary copier takes a look (it only acts on invoices flagged for it).
  api.use((req, res, next) => { if (req.method !== 'GET') res.on('finish', kickDiary); next(); });

  // Invoices that came in before their supplier's price list (or before price checks existed) get checked now.
  const PRICE_CHECK_BATCH = 30;
  function priceCheckUnchecked(account, invoices) {
    let n = 0;
    for (const inv of invoices) {
      if (n >= PRICE_CHECK_BATCH) break;
      if (inv.status !== 'ready' || inv.duplicate_of || (inv.price_check_status && inv.price_check_status !== 'none')) continue;
      if (!repo.priceListFor(account, inv.supplier)) continue;
      if (priceCheck(inv.id, { auto: true }).started) { inv.price_check_status = 'checking'; n++; } // the card shows "Checking…" and polls
    }
    return n;
  }
  // ?job=1: which job this window is (read from ServiceM8 again if it's been a while), so a window can check it's still right
  api.get('/ping', async (req, res) => {
    if (!req.query.job || !req.job) return res.json({ ok: true });
    // ask ServiceM8 itself (not what's saved here)
    const token = await accessTokenFor(req.account, eventTokens.get(req.account ?? null)).catch(() => null);
    const info = token ? await Promise.race([fetchJobImpl(req.job.job_uuid, token).catch(() => null), new Promise((r) => setTimeout(() => r(null), 5000))]) : null;
    if (!info || !info.jobNumber) return res.json({ ok: true, job_number: null });
    const saved = req.job.job_number;
    if (saved && String(saved) !== String(info.jobNumber)) console.error(`Window check: job ${req.job.job_uuid} is saved as #${saved} (${req.job.client_name || '-'}), ServiceM8 says #${info.jobNumber} (${info.clientName || '-'})`);
    repo.ensureJob({ jobUUID: req.job.job_uuid, accountUUID: req.account, ...(withStockFlag(info, req.account) || {}) });
    fetchedAt.set(req.job.job_uuid, Date.now());
    res.json({ ok: true, job_uuid: req.job.job_uuid, job_number: info.jobNumber, client_name: info.clientName || null });
  });
  /** A business that hasn't set up yet (and has no invoices) gets the welcome page offered. */
  const needsWelcome = (accountUUID) => !settingsFor(accountUUID).onboarded
    && !repo.db.prepare('SELECT 1 FROM invoices WHERE account_uuid IS ? LIMIT 1').get(accountUUID);
  // ---------- A business's own mailbox (Gmail or any IMAP mailbox) ----------
  // The password is kept encrypted with a key made from SESSION_SECRET.
  const imapKey = () => crypto.createHash('sha256').update(`${config.sessionSecret}:imap`).digest();
  const seal = (text) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', imapKey(), iv);
    const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]); return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.'); };
  const unseal = (sealed) => { const [iv, tag, data] = String(sealed).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', imapKey(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(data), d.final()]).toString('utf8'); };
  const imapRunning = new Set();
  async function checkOneMailbox(conn) {
    const acc = conn.account_key === '' ? null : conn.account_key;
    if (imapRunning.has(conn.account_key)) return 0;
    imapRunning.add(conn.account_key);
    try {
      const client = imapClient({ host: conn.host, port: conn.port, user: conn.email, password: unseal(conn.password_enc) });
      // the first look goes back 3 days before connecting; after that, two weeks of already-seen emails are skipped
      const since = new Date(Math.max(Date.parse(conn.connected_at) - 3 * 86400000, Date.now() - 14 * 86400000));
      const n = await mailbox.checkMailbox(client, { repo, keyPrefix: `imap:${conn.account_key}:`, since,
        onMail: (mail) => processMail(mail, { accountUUID: acc, source: 'mailbox' }) });
      repo.setImapStatus(acc, { error: null });
      return n;
    } catch (e) {
      console.error(`Mailbox ${conn.email}: ${e.message}`);
      repo.setImapStatus(acc, { error: /auth|password|credential|login/i.test(e.message) ? 'The mailbox password stopped working – connect it again in ⚙ Settings.' : e.message });
      return 0;
    } finally { imapRunning.delete(conn.account_key); }
  }
  /** Check every connected mailbox; { scheduled: true } only those in their business's checking hours. */
  app.locals.checkMailboxes = async ({ scheduled = false } = {}) => {
    let n = 0;
    for (const conn of repo.listImap()) {
      if (scheduled && !outlook.inCheckingHours(hoursOf(conn.account_key === '' ? null : conn.account_key))) continue;
      n += await checkOneMailbox(conn);
    }
    return n;
  };
  api.post('/imap', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '').replace(/\s+/g, ''); // app passwords are shown in groups of 4
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Type the mailbox\u2019s email address' });
    if (!password) return res.status(400).json({ error: 'Type the mailbox\u2019s (app) password' });
    const host = String(req.body?.host || '').trim().toLowerCase() || mailbox.imapHostFor(email);
    if (!host) return res.status(400).json({ error: 'Type the incoming mail (IMAP) server, e.g. mail.yourdomain.com.au', needHost: true });
    const port = Number(req.body?.port) || 993;
    try { await mailbox.testMailbox({ host, port, user: email, password }, imapClient); } catch (e) { return res.status(400).json({ error: e.message }); }
    repo.saveImap(req.account, { email, host, port, passwordEnc: seal(password) });
    checkOneMailbox(repo.getImap(req.account)).catch(() => {});
    res.json({ ok: true, email, host });
  });
  api.delete('/imap', (req, res) => { repo.removeImap(req.account); res.json({ ok: true }); });
  api.post('/imap/check', async (req, res) => {
    const conn = repo.getImap(req.account);
    if (!conn) return res.status(400).json({ error: 'No mailbox connected' });
    const found = await checkOneMailbox(conn);
    const after = repo.getImap(req.account);
    if (after && after.error) return res.status(502).json({ error: after.error });
    res.json({ ok: true, found });
  });

  // ---------- ServiceM8 lines without a cost: pull them from a stock invoice ----------
  // Stock lines with something left, the ones of the same kind first (oldest invoice first).
  api.get('/joblines/stock', (req, res) => {
    const kinds = String(req.query.kinds || '').split(',').filter(Boolean);
    const opts = [];
    for (const inv of repo.listStock(req.account).stock) {
      for (const l of inv.lines || []) {
        if (!(l.trace.left > 1e-6)) continue;
        const kind = joblines.mainKind(l.description);
        opts.push({ item_id: l.item_id, description: l.description, kind, match: kinds.includes(kind), unit: l.unit,
          left_quantity: l.trace.quantity ? l.trace.left_quantity : null, left_amount: l.trace.left_amount, unit_cost: l.unit_cost,
          invoice: { id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date } });
      }
    }
    opts.sort((a, b) => (b.match - a.match) || String(a.invoice.invoice_date || '').localeCompare(String(b.invoice.invoice_date || '')));
    res.json({ options: opts });
  });
  // Take some of a stock line onto this job (as its cost).
  api.post('/joblines/pull', (req, res) => {
    const item = repo.getItem(Number(req.body?.item_id));
    if (!item || (item.account_uuid ?? null) !== req.account) return res.status(404).json({ error: 'Not found' });
    const trace = repo._trace({ ...item, quantity: Number(item.quantity) > 0 ? item.quantity : null }, repo.db.prepare('SELECT * FROM allocations WHERE item_id = ?').all(item.id), req.job.job_uuid);
    const mine = repo.db.prepare('SELECT fraction FROM allocations WHERE item_id = ? AND job_uuid = ?').get(item.id, req.job.job_uuid);
    const have = mine ? mine.fraction : 0;
    let add;
    if (item.quantity) {
      const q = Number(req.body?.qty ?? 1);
      if (!(q > 0)) return res.status(400).json({ error: 'How many?' });
      if (q > trace.left_quantity + 1e-9) return res.status(400).json({ error: `Only ${trace.left_quantity} left on that invoice` });
      add = q / item.quantity;
    } else {
      add = trace.left; // no quantity on the line: the rest of it
      if (!(add > 1e-9)) return res.status(400).json({ error: 'Nothing left on that line' });
    }
    try { repo.setShare(item.id, req.job.job_uuid, Math.min(1, have + add), {}); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    res.json({ ok: true });
  });
  api.post('/joblines/:uuid/not-needed', (req, res) => {
    repo.setJobLineFlag(req.job.job_uuid, String(req.params.uuid), req.body?.not_needed !== false);
    res.json({ ok: true });
  });
  // ---------- Pick list ----------
  /** The business's own items. The three starting kits of the first version are built in now: removed once (unless changed). */
  function kitsFor(accountUUID) {
    const st = settingsFor(accountUUID);
    if (!st.kits_v2) {
      const OLD = { Motor: '["Motor","Track (chain or belt)"]', 'Sectional door': '["Door panels","Tracks","Springs","Bar (shaft)","Hardware box","Back support bar","Low headroom kit"]',
        'Roller door': '["Door","Tracks","Hardware box / bag","Brackets"]' };
      for (const k of repo.listKits(accountUUID)) if (OLD[k.name] === JSON.stringify((k.parts || []).map((x) => x.name))) repo.deleteKit(accountUUID, k.id);
      repo.saveSettings(accountUUID, { kits_v2: true, kits_seeded: true });
    }
    return repo.listKits(accountUUID);
  }
  const pickListOf = (job, accountUUID) => picklist.buildPickList({
    summary: repo.getJobSummary(job.job_uuid), notes: (repo.getJob(job.job_uuid) || {}).notes || '', settings: settingsFor(accountUUID),
    kits: kitsFor(accountUUID), ticks: repo.pickTicks(job.job_uuid), extra: repo.listPickExtra(job.job_uuid), jobLines: repo.jobLines(job.job_uuid),
  });
  const hasJobCosts = (accountUUID) => !!repo.getTokens(accountUUID) || !!repo.db.prepare('SELECT 1 FROM invoices WHERE account_uuid IS ? LIMIT 1').get(accountUUID);
  api.get('/picklist', (req, res) => {
    refreshJob(req.job, req.account);
    const j = repo.getJob(req.job.job_uuid);
    res.json({ jobCosts: hasJobCosts(req.account), job: { job_uuid: j.job_uuid, job_number: j.job_number, job_title: j.job_title, client_name: j.client_name, has_notes: !!j.notes }, ...pickListOf(req.job, req.account),
      kits: kitsFor(req.account).length });
  });
  api.post('/picklist/tick', (req, res) => {
    const key = String(req.body?.key || '');
    if (!/^([inxl]:[\w-]+(:\d+)?|t:[\w-]+(:[\w-]+)?)$/.test(key)) return res.status(400).json({ error: 'Which item?' });
    repo.setPickTick(req.job.job_uuid, key, req.body?.picked !== false);
    res.json({ ok: true, progress: pickListOf(req.job, req.account).progress });
  });
  // Chain or belt: chosen on the job, and remembered for that motor model (so the next job with it knows)
  api.post('/picklist/drive', (req, res) => {
    const drive = req.body?.drive;
    if (!['chain', 'belt'].includes(drive)) return res.status(400).json({ error: 'Chain or belt?' });
    repo.setPickTick(req.job.job_uuid, 'o:drive-chain', drive === 'chain');
    repo.setPickTick(req.job.job_uuid, 'o:drive-belt', drive === 'belt');
    const motor = pickListOf(req.job, req.account).groups.flatMap((g) => g.items).find((i) => i.type === 'motor');
    let remembered = null;
    if (motor && motor.model && motor.motorKind !== 'either' && req.body?.remember !== false) { // a model that comes either way isn't remembered
      const st = settingsFor(req.account);
      const other = drive === 'belt' ? 'chain_models' : 'belt_models'; const mine = `${drive}_models`;
      repo.saveSettings(req.account, { [other]: (st[other] || []).filter((m) => m !== motor.model), [mine]: [...new Set([...(st[mine] || []), motor.model])].slice(-200) });
      remembered = motor.model;
    }
    res.json({ ok: true, remembered, progress: pickListOf(req.job, req.account).progress });
  });
  api.post('/picklist/all', (req, res) => {
    const list = pickListOf(req.job, req.account);
    for (const k of picklist.allKeys(list)) repo.setPickTick(req.job.job_uuid, k, req.body?.picked !== false);
    res.json({ ok: true });
  });
  api.post('/picklist/extra', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'What needs picking up?' });
    const qty = req.body?.qty === undefined || req.body?.qty === '' || req.body?.qty === null ? null : Number(req.body.qty);
    if (qty !== null && !(qty > 0)) return res.status(400).json({ error: 'Quantity must be a number' });
    res.status(201).json({ id: repo.addPickExtra(req.job.job_uuid, { name, qty }) });
  });
  api.delete('/picklist/extra/:id', (req, res) => (repo.deletePickExtra(req.job.job_uuid, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));
  // "Note it in the diary": what was picked up (and what's still missing), for the office
  api.post('/picklist/diary', async (req, res) => {
    const list = pickListOf(req.job, req.account);
    const missing = [];
    for (const g of list.groups) for (const it of g.items) {
      if (it.parts.length) { const m = it.parts.filter((p) => !p.optional && !p.picked).map((p) => `${it.name}: ${p.name}`); missing.push(...m); }
      else if (!it.picked) missing.push(it.name);
    }
    const text = (missing.length ? `Pick list: ${list.progress.picked} of ${list.progress.total} picked up. Still to get: ${missing.join('; ')}`
      : `Pick list: everything picked up (${list.progress.total} item${list.progress.total === 1 ? '' : 's'}).`).slice(0, 1000);
    const token = await diaryToken(req.account);
    if (!token) return res.status(400).json({ error: 'Job Costs isn\u2019t approved in ServiceM8 yet' });
    try { await diaryApi.addJobNote({ jobUUID: req.job.job_uuid, text }, token); res.json({ ok: true, text }); }
    catch (e) { res.status(502).json({ error: diaryProblem(e) }); }
  });
  // Kits: what an item is made of (shared by the whole business)
  api.get('/kits', (req, res) => { const st = settingsFor(req.account);
    res.json({ kits: kitsFor(req.account), builtIn: picklist.catalogue(), chain_models: st.chain_models || [], belt_models: st.belt_models || [] }); });
  api.put('/kits/models', (req, res) => {
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,\n]/)).map((w) => String(w).trim().toLowerCase()).filter(Boolean).slice(0, 200);
    const chain = list(req.body?.chain_models); const belt = list(req.body?.belt_models);
    const both = chain.filter((m) => belt.includes(m));
    if (both.length) return res.status(400).json({ error: `${both[0]} can't be both chain and belt` });
    repo.saveSettings(req.account, { chain_models: chain, belt_models: belt });
    res.json({ ok: true });
  });
  api.post('/kits', (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'Name the item (e.g. Gate motor)' });
    const match = (Array.isArray(b.match_words) ? b.match_words : String(b.match_words || '').split(','))
      .map((w) => String(w).trim().toLowerCase()).filter(Boolean).slice(0, 12);
    if (!match.length) return res.status(400).json({ error: 'Add at least one word that finds it on the job (e.g. gate motor)' });
    const parts = (Array.isArray(b.parts) ? b.parts.map((x) => (typeof x === 'string' ? x : x.name)) : String(b.parts || '').split(/\r?\n/))
      .map(picklist.parsePart).filter(Boolean).slice(0, 30);
    const id = repo.saveKit(req.account, { id: b.id || null, name, match_words: match, parts });
    return id ? res.json({ ok: true, id }) : res.status(404).json({ error: 'Not found' });
  });
  api.delete('/kits/:id', (req, res) => (repo.deleteKit(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));

  // ---------- Settings of the business ----------
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  api.get('/settings', (req, res) => {
    const o = repo.getOutlook(req.account);
    const month = repo.listUsage(req.account, 1).find((m) => m.month === new Date().toISOString().slice(0, 7));
    const used = Object.fromEntries(Object.entries(month ? month.kinds : {}).map(([k, v]) => [k, v.count]));
    const im = repo.getImap(req.account);
    const accRow = repo.ensureAccount(req.account);
    res.json({ settings: settingsFor(req.account), days: DAYS, used, inboxAddress: inboxAddress(accRow.inbox_code, config), ignored: repo.listIgnored(req.account),
      priceLists: repo.listPriceLists(req.account).map((p) => ({ id: p.id, supplier: p.supplier, name: p.name })),
      imap: im ? { email: im.email, host: im.host, error: im.error, last_check: im.last_check } : null,
      outlook: { available: !!(config.msClientId && config.msClientSecret), connected: !!(o && o.refresh_token), email: o ? o.email : null, error: o ? o.error : null, canWrite: !!(o && o.can_write) },
      payBanks: PAY_BANKS, payees: repo.listPayees(req.account), supplierFolders: repo.listSupplierFolders(req.account) });
  });
  api.put('/settings', (req, res) => {
    const b = req.body || {};
    const words = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 20);
    const ch = {};
    if (b.business_name !== undefined) ch.business_name = String(b.business_name).trim().slice(0, 120);
    if (b.business_type !== undefined) ch.business_type = String(b.business_type).trim().slice(0, 120) || repo.settingDefaults.business_type;
    if (b.stock_clients !== undefined) ch.stock_clients = words(b.stock_clients);
    if (b.stock_categories !== undefined) ch.stock_categories = words(b.stock_categories);
    if (b.timezone !== undefined) {
      try { new Intl.DateTimeFormat('en-AU', { timeZone: String(b.timezone) }); ch.timezone = String(b.timezone); } catch { return res.status(400).json({ error: 'Unknown time zone' }); }
    }
    if (b.check_days !== undefined) ch.check_days = (Array.isArray(b.check_days) ? b.check_days : []).map(String).filter((d) => DAYS.includes(d));
    for (const k of ['check_from', 'check_to']) if (b[k] !== undefined) {
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < 0 || n > 24) return res.status(400).json({ error: 'Hours are 0 to 24' });
      ch[k] = n;
    }
    if ((ch.check_from ?? settingsFor(req.account).check_from) >= (ch.check_to ?? settingsFor(req.account).check_to)) return res.status(400).json({ error: 'The checking hours end before they start' });
    if (b.diary_summary !== undefined) ch.diary_summary = !!b.diary_summary;
    if (b.ask_ignore_on_delete !== undefined) ch.ask_ignore_on_delete = !!b.ask_ignore_on_delete;
    if (b.onboarded !== undefined) ch.onboarded = !!b.onboarded;
    // paying suppliers
    if (b.pay_bank !== undefined) { if (!PAY_BANKS[b.pay_bank]) return res.status(400).json({ error: 'Choose your bank' }); ch.pay_bank = b.pay_bank; }
    if (b.pay_bsb !== undefined) { const v = String(b.pay_bsb).trim(); if (v && !aba.normBsb(v)) return res.status(400).json({ error: 'Your BSB is 6 digits' }); ch.pay_bsb = v ? aba.normBsb(v) : ''; }
    if (b.pay_account !== undefined) { const v = String(b.pay_account).trim(); if (v && !aba.normAccount(v)) return res.status(400).json({ error: 'Your account number is 5 to 9 digits' }); ch.pay_account = v ? aba.normAccount(v) : ''; }
    if (b.pay_account_name !== undefined) ch.pay_account_name = aba.clean(b.pay_account_name).slice(0, 26);
    if (b.pay_apca_id !== undefined) { const v = String(b.pay_apca_id).trim(); if (v && !/^\d{6}$/.test(v)) return res.status(400).json({ error: 'The Direct Entry user ID is 6 digits' }); ch.pay_apca_id = v; }
    if (b.pay_remitter !== undefined) ch.pay_remitter = aba.clean(b.pay_remitter).slice(0, 16);
    if (b.pay_reference !== undefined) ch.pay_reference = String(b.pay_reference).trim().slice(0, 60) || repo.settingDefaults.pay_reference;
    if (b.pay_folder !== undefined) ch.pay_folder = String(b.pay_folder).trim().slice(0, 100) || 'Paid';
    if (b.pay_balance !== undefined) ch.pay_balance = !!b.pay_balance;
    if (b.pay_move_email !== undefined) ch.pay_move_email = !!b.pay_move_email;
    if (b.pay_mode !== undefined) ch.pay_mode = b.pay_mode === 'file' ? 'file' : 'manual';
    if (b.pay_confirm_folder !== undefined) ch.pay_confirm_folder = !!b.pay_confirm_folder;
    const wasOn = settingsFor(req.account).diary_summary;
    const saved = repo.saveSettings(req.account, ch);
    if (saved.diary_summary && !wasOn) { repo.markSummaryDirty(repo.jobsWithCosts(req.account)); kickDiary(); }
    // new stock words: sort the business's jobs again
    if (ch.stock_clients || ch.stock_categories) {
      const w = stockWords(req.account);
      const upd = repo.db.prepare('UPDATE jobs SET stock_auto = ? WHERE job_uuid = ?');
      for (const j of repo.db.prepare('SELECT job_uuid, client_name, category_name FROM jobs WHERE account_uuid IS ?').all(req.account)) {
        upd.run(looksLikeStockJob({ clientName: j.client_name, categoryName: j.category_name }, w) ? 1 : 0, j.job_uuid);
      }
    }
    res.json({ ok: true, settings: saved });
  });
  // Job Costs home (from the menu / the app's More tab): what needs doing across the business.
  api.get('/home', (req, res) => {
    const bills = repo.listBills(req.account);
    const unpaid = bills.filter((b) => b.payment_state !== 'paid');
    const flags = repo.checkFlagsFor(req.account, unpaid.map((b) => b.id));
    res.json({ welcome: needsWelcome(req.account), inboxCount: repo.inboxCount(req.account), unpaidCount: unpaid.length,
      toPay: Math.round(unpaid.reduce((a, b) => a + (Number(b.total) || 0), 0) * 100) / 100,
      duplicates: unpaid.filter((b) => b.twin).length, flagged: flags.size, stockLeft: repo.listStock(req.account).leftTotal,
      sameSupplier: repo.sameSupplierOnJobs(req.account), readerWarning: readerWarning(req.account),
      statementsWaiting: repo.listChecks(req.account).filter((c) => ['waiting', 'reading', 'checking'].includes(c.status)).length,
      jobs: repo.listJobs(req.account).slice(0, 300).map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number, job_title: j.job_title })) });
  });
  // Every job with two or more invoices from the same supplier; "they're right" hides that set
  api.get('/same-supplier', (req, res) => res.json({ jobs: repo.sameSupplierOnJobs(req.account) }));
  api.post('/same-supplier/ok', (req, res) => {
    const job = repo.getJob(String(req.body?.job_uuid || ''));
    if (!job || (job.account_uuid ?? null) !== req.account) return res.status(404).json({ error: 'Job not found' });
    const ids = String(req.body?.ids || '').split(',').map(Number).filter(Number.isInteger).sort((a, b) => a - b).join(',');
    if (!ids) return res.status(400).json({ error: 'Which invoices?' });
    repo.sameSupplierOk(req.account, job.job_uuid, ids);
    res.json({ ok: true });
  });
  api.get('/jobs/find', async (req, res) => {
    const n = String(req.query.number || '').trim().replace(/^#/, '');
    if (!n) return res.status(400).json({ error: 'Type a job number' });
    const job = await jobByNumber(req.account, n).catch(() => null);
    if (!job || (job.account_uuid ?? null) !== req.account) return res.status(404).json({ error: `Job #${n} wasn\u2019t found in ServiceM8` });
    res.json({ token: sessionToken(job.job_uuid), job_number: job.job_number });
  }); // open windows check in, so their session stays fresh
  /** The job's ServiceM8 lines, each with the cost that covers it (or none yet). null when not known yet. */
  function linesCheck(job, summary) {
    const lines = repo.jobLines(job.job_uuid);
    if (!lines) return null;
    const costs = [];
    for (const inv of summary.invoices || []) {
      if (inv.status !== 'ready' || inv.duplicate_of) continue;
      for (const l of inv.items || []) costs.push({ key: `${inv.id}:${l.id}`, description: l.description,
        invoice: { id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number }, stock: !!inv.kept_as_stock });
    }
    return joblines.matchLines(lines, costs, repo.jobLineFlags(job.job_uuid));
  }
  api.get('/job', async (req, res) => {
    if (!fetchedAt.has(req.job.job_uuid)) {
      refreshJob(req.job, req.account);
      await Promise.race([refreshDone(req.job.job_uuid), new Promise((r) => setTimeout(r, 3000))]);
      req.job = repo.getJob(req.job.job_uuid) || req.job;
    } else refreshJob(req.job, req.account);
    const summary = repo.getJobSummary(req.job.job_uuid);
    summary.jobLines = repo.isStockJob(req.job.job_uuid) ? null : linesCheck(req.job, summary);
    if (checker) priceCheckUnchecked(req.account, summary.invoices || []);
    // what the statement checks found on this job's invoices (until marked resolved)
    const flags = repo.checkFlagsFor(req.account, (summary.invoices || []).map((i) => i.id));
    for (const i of summary.invoices || []) i.check_flag = flags.get(i.id) || null;
    // two or more invoices from the same supplier on this job: worth a look (the same order invoiced twice?)
    summary.sameSupplier = repo.isStockJob(req.job.job_uuid) ? [] : repo.sameSupplierOnJobs(req.account, req.job.job_uuid);
    summary.readerWarning = readerWarning(req.account);
    // paid with 💳 Pay: what happened to its email
    const payMail = repo.paymentEmails((summary.invoices || []).map((i) => i.id));
    for (const i of summary.invoices || []) i.pay_email = payMail.get(i.id) || null;
    const ruleTexts = new Set(repo.listRules(req.account).map((r) => r.text));
    for (const i of summary.invoices || []) if (i.price_check && i.price_check.suggested_rule) i.price_check.rule_saved = ruleTexts.has(i.price_check.suggested_rule);
    const acc = repo.ensureAccount(req.account);
    const note = sm8Notes.get(req.job.job_uuid) || null;
    res.json({ ...summary, welcome: needsWelcome(req.account), pickList: !!settingsFor(req.account).pick_enabled, splitParts: repo.splitParts(req.account, req.job.job_number), sm8Note: note === LOADING ? null : note, sm8Loading: note === LOADING,
      diaryNote: diaryErrors.get(req.account) || null,
      priceLists: repo.listPriceLists(req.account).map((p) => ({ id: p.id, supplier: p.supplier, name: p.name })),
      inboxAddress: inboxAddress(acc.inbox_code, config), inboxCount: repo.inboxCount(req.account),
      jobs: repo.listJobs(req.account).filter((j) => j.job_uuid !== req.job.job_uuid) });
  });

  api.patch('/job', async (req, res) => {
    const { quote_amount, is_stock } = req.body || {};
    // "This is a stock order job" switch: true / false, or null for automatic.
    if (is_stock !== undefined) {
      if (is_stock !== null && typeof is_stock !== 'boolean') return res.status(400).json({ error: 'is_stock must be true, false or null' });
      // The window says which job number it's showing; ServiceM8 must agree before invoices are moved.
      const shown = req.body?.job_number != null ? String(req.body.job_number).replace(/^#/, '').trim() : null;
      // A window opened before this check doesn't say which job it shows: it may be showing another job's details.
      if (!shown && req.job.job_number) return res.status(409).json({ error: 'Nothing changed: this Job Costs window is out of date. Close it and open Job Costs again from the job in ServiceM8.' });
      if (shown) {
        const token = await accessTokenFor(req.account, eventTokens.get(req.account ?? null));
        const info = token ? await Promise.race([fetchJobImpl(req.job.job_uuid, token).catch(() => null), new Promise((r) => setTimeout(() => r(null), 5000))]) : null;
        // Only ServiceM8's own answer counts (what's saved here could be out of date); no answer, no block.
        const real = info && info.jobNumber ? String(info.jobNumber) : null;
        if (info) { repo.ensureJob({ jobUUID: req.job.job_uuid, accountUUID: req.account, ...(withStockFlag(info, req.account) || {}) }); fetchedAt.set(req.job.job_uuid, Date.now()); }
        if (real && real !== shown) {
          console.log(`Stock switch refused: window shows #${shown}, ServiceM8 says job ${req.job.job_uuid} is #${real}`);
          return res.status(409).json({ error: `Nothing changed: this window is really job #${real} in ServiceM8, not #${shown}. Close Job Costs and open it from job #${shown} in ServiceM8.`, real_job_number: real });
        }
      }
      repo.setStockManual(req.job.job_uuid, is_stock);
      if (quote_amount === undefined) return res.json({ ok: true });
    }
    if (quote_amount === null || quote_amount === '') repo.setQuote(req.job.job_uuid, null);
    else {
      const q = money(quote_amount);
      if (!isFinite(q) || q < 0) return res.status(400).json({ error: 'Quoted price must be a number' });
      repo.setQuote(req.job.job_uuid, q);
    }
    res.json({ ok: true });
  });

  // Everything not assigned to a job yet (whole invoices, and what's left on lines).
  api.get('/unassigned', (req, res) => {
    res.json(repo.getUnassigned(req.account, req.job.job_uuid));
  });

  /**
   * Add costs to this job:
   *   { invoice_id, category?, mistake_reason? }              -> everything still left on that invoice
   *   { item_id, quantity | amount, category?, mistake_reason? } -> part of one line, added to what this job has
   */
  // A new copy of a bill that's already in Job Costs can't go on a job (it could get paid twice).
  const twinBlocks = (res, inv) => {
    if (inv.kept_as_stock || repo.jobsOnInvoice(inv.id).length) return false;
    const t = repo.twinOf(inv);
    if (!t) return false;
    res.status(409).json({ error: duplicateMessage(t), duplicate: t });
    return true;
  };
  api.post('/assign', (req, res) => {
    const b = req.body || {};
    const c = parseCategory(b.category);
    const m = parseReason(b.mistake_reason);
    if (c.error || m.error) return res.status(400).json({ error: c.error || m.error });
    const fields = { ...(c.skip ? {} : { category: c.category }), ...(m.skip ? {} : { mistake_reason: m.reason }) };
    if (b.invoice_id != null) {
      const inv = accountInvoice(req, res, b.invoice_id);
      if (!inv) return;
      if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
      if (twinBlocks(res, inv)) return;
      const untouched = !repo.jobsOnInvoice(inv.id).length && !inv.kept_as_stock;
      repo.assignWhole(inv.id, req.job.job_uuid, fields);
      if (untouched) repo.markApproved(inv.id, repo.isStockJob(req.job.job_uuid) ? null : req.job.job_uuid);
      return res.json({ ok: true, invoice_id: inv.id });
    }
    const item = accountItem(req, res, b.item_id);
    if (!item) return;
    const extra = fractionFrom(item, b);
    if (extra == null || !isFinite(extra) || extra <= 0) return res.status(400).json({ error: 'Enter how much to add' });
    try {
      repo.addShare(item.id, req.job.job_uuid, extra, fields);
    } catch (e) {
      if (e.status !== 400) throw e;
      const mine = repo.getShare(item.id, req.job.job_uuid)?.fraction || 0;
      return res.status(400).json({ error: `${e.message} (${leftText(item, Math.max(0, e.left - mine))})` });
    }
    res.json({ ok: true, invoice_id: item.invoice_id });
  });

  // Change how much of a line this job has. { quantity } or { amount }; 0 takes it off the job.
  api.put('/items/:id/share', (req, res) => {
    const item = accountItem(req, res);
    if (!item) return;
    const fraction = fractionFrom(item, req.body);
    if (fraction == null || !isFinite(fraction)) return res.status(400).json({ error: 'Enter a quantity or an amount' });
    try {
      repo.setShare(item.id, req.job.job_uuid, fraction);
    } catch (e) {
      if (e.status !== 400) throw e;
      return res.status(400).json({ error: `${e.message} (${leftText(item, e.left)})` });
    }
    res.json({ ok: true });
  });

  // Type / screw-up of this job's share of a line; description / amount of the line itself.
  api.patch('/items/:id', (req, res) => {
    const item = accountItem(req, res);
    if (!item) return;
    const { description, line_total, category, mistake_reason } = req.body || {};
    const c = parseCategory(category);
    const m = parseReason(mistake_reason);
    if (c.error || m.error) return res.status(400).json({ error: c.error || m.error });
    const lt = line_total === undefined || line_total === '' ? undefined : Number(line_total);
    if (lt !== undefined && !isFinite(lt)) return res.status(400).json({ error: 'Amount must be a number' });
    if (!c.skip || !m.skip) {
      if (!repo.getShare(item.id, req.job.job_uuid)) return res.status(400).json({ error: 'This line is not on this job' });
      repo.setShareFields(item.id, req.job.job_uuid, { ...(c.skip ? {} : { category: c.category }), ...(m.skip ? {} : { mistake_reason: m.reason }) });
    }
    if (description !== undefined || lt !== undefined) repo.updateItem(item.id, { description, line_total: lt });
    res.json({ ok: true });
  });

  api.patch('/invoices/:id', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    const { paid, supplier, invoice_number, total, mistake_reason, category, gst } = req.body || {};
    if (gst !== undefined && !['incl', 'none'].includes(gst)) return res.status(400).json({ error: 'GST: incl or none' });
    const m = parseReason(mistake_reason);
    const c = parseCategory(category);
    if (m.error || c.error) return res.status(400).json({ error: m.error || c.error });
    const t = total === undefined || total === '' ? undefined : Number(total);
    if (t !== undefined && !isFinite(t)) return res.status(400).json({ error: 'Total must be a number' });
    if (paid === true && !req.body.force) {
      const t = repo.twinOf(inv);
      if (t && t.paid) return res.status(409).json({ error: `Not marked paid: ${duplicateMessage(t).replace(/^Duplicate – not added\. /, '')}`.replace(/ Delete this copy\.$/, ' Delete this copy instead of paying it again.'), duplicate: t });
    }
    if (typeof paid === 'boolean') repo.setInvoicePaid(inv.id, paid);
    // Type and screw-up apply to this job's share of the invoice.
    if (!m.skip) repo.setInvoiceShareFields(inv.id, req.job.job_uuid, { mistake_reason: m.reason });
    if (!c.skip) {
      repo.setInvoiceShareFields(inv.id, req.job.job_uuid, { category: c.category });
      repo.setInvoiceCategory(inv.id, c.category);
    }
    if (supplier !== undefined || invoice_number !== undefined || t !== undefined || gst !== undefined) repo.updateInvoice(inv.id, { supplier, invoice_number, total: t, gst });
    res.json({ ok: true });
  });

  // Take an invoice off this job (it goes back to "not assigned yet"),
  // or with ?completely=1 delete it, if no other job has part of it.
  // ?diary=1 also removes its file and note from the ServiceM8 job diary.
  api.delete('/invoices/:id', async (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (req.query.completely) {
      const others = repo.jobsOnInvoice(inv.id).filter((j) => j.job_uuid !== req.job.job_uuid);
      if (others.length) return res.status(409).json({ error: `Other jobs have part of this invoice (${jobList(others)}). Take it off those jobs first.` });
    }
    const diaryWarning = req.query.diary ? await removeFromDiary(inv, req.account) : null;
    if (req.query.completely) {
      repo.deleteInvoice(inv.id);
      return res.json({ ok: true, deleted: true, diaryWarning });
    }
    repo.removeFromJob(inv.id, req.job.job_uuid);
    if (inv.stock_job_uuid === req.job.job_uuid) repo.unlinkStock(inv.id);
    // An upload that was never read can't be "unassigned" – it's simply removed.
    if (inv.status !== 'ready' && inv.origin_job_uuid === req.job.job_uuid) repo.deleteInvoice(inv.id);
    res.json({ ok: true, diaryWarning });
  });

  /** Take an invoice's file and note out of the ServiceM8 diary. Returns a warning if that failed. */
  async function removeFromDiary(inv, accountUUID) {
    if (!inv.sm8_attachment_uuid && !inv.sm8_note_uuid) return null;
    try {
      const token = await diaryToken(accountUUID);
      if (!token) throw new Error('401');
      const gone = (e) => /\b404\b/.test(e.message); // already deleted there: fine
      if (inv.sm8_attachment_uuid && !inv.sm8_missing) await diaryApi.removeJobFile(inv.sm8_attachment_uuid, token).catch((e) => { if (!gone(e)) throw e; });
      if (inv.sm8_note_uuid) await diaryApi.removeJobNote(inv.sm8_note_uuid, token).catch((e) => { if (!gone(e)) throw e; });
      repo.setDiary(inv.id, { sm8_attachment_uuid: null, sm8_note_uuid: null, sm8_job_uuid: null, sm8_link: null, sm8_missing: 0, diary_pending: 0 });
      return null;
    } catch (e) {
      return `Removed from Job Costs, but not from the ServiceM8 diary: ${diaryProblem(e)}`;
    }
  }

  // Deleted in the ServiceM8 diary, but keep it in Job Costs: forget the link.
  api.post('/invoices/:id/diary-keep', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    repo.setDiary(inv.id, { sm8_attachment_uuid: null, sm8_note_uuid: null, sm8_job_uuid: null, sm8_link: null, sm8_missing: 0, diary_pending: 0 });
    res.json({ ok: true });
  });

  // PDFs and photos in this job's ServiceM8 diary (and its split parts'), to add as invoices.
  const diaryCache = new Map(); // job -> { at, files } (so previews don't ask ServiceM8 every time)
  async function diaryFiles(req, { cached = false } = {}) {
    const hit = diaryCache.get(req.job.job_uuid);
    const token = await diaryToken(req.account);
    if (cached && hit && token && Date.now() - hit.at < 5 * 60000) return { token, files: hit.files };
    if (!token) { const e = new Error('Job Costs isn\u2019t approved in ServiceM8 yet: open the add-on\u2019s install link and approve it.'); e.status = 400; throw e; }
    const files = (await diaryApi.listJobFiles(repo.familyJobUUIDs(req.job.job_uuid), token))
      .filter((f) => f.active && isSupported(f.name + (/\.[a-z0-9]+$/i.test(f.name) ? '' : f.file_type), guessMime(f.name + (/\.[a-z0-9]+$/i.test(f.name) ? '' : f.file_type))));
    diaryCache.set(req.job.job_uuid, { at: Date.now(), files });
    return { token, files };
  }

  /**
   * Your own paperwork in the diary (ServiceM8 quotes / invoices / work orders for this job) and
   * quotes are hidden by default: they aren't supplier costs.
   */
  function diaryKind(f, jobNumbers) {
    const text = `${f.name} ${f.source}`;
    const docWord = /\b(invoice|quote|quotation|work\s*order|proposal|job\s*sheet)\b/i.test(text);
    const mentionsJob = jobNumbers.some((n) => n && new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(f.name));
    if ((docWord && mentionsJob) || /\b(invoice|quote|proposal|work\s*order)\b/i.test(f.source)) return 'own';
    if (/\bquot(e|ation)\b/i.test(f.name)) return 'quote';
    return 'file';
  }
  const fileExt = (f) => (/\.[a-z0-9]+$/i.test(f.name) ? f.name.match(/\.[a-z0-9]+$/i)[0] : (f.file_type || '')).toLowerCase();
  api.get('/diary', async (req, res) => {
    let r;
    try { r = await diaryFiles(req); } catch (e) { return res.status(e.status || 502).json({ error: e.status ? e.message : diaryProblem(e) }); }
    const jobs = new Map(repo.familyJobUUIDs(req.job.job_uuid).map((u) => [u, repo.getJob(u)?.job_number || null]));
    const numbers = [...new Set([...jobs.values()].filter(Boolean).map((n) => String(n).match(/^\d+/)?.[0]).filter(Boolean))];
    res.json({
      files: r.files.map((f) => {
        const inv = repo.invoiceByAttachment(f.uuid);
        const ext = fileExt(f);
        return { uuid: f.uuid, name: f.name, date: f.date, job_number: jobs.get(f.job_uuid), invoice_id: inv ? inv.id : null, pushed: inv?.sm8_link === 'pushed',
          kind: inv?.sm8_link === 'pushed' ? 'file' : diaryKind(f, numbers), is_photo: /^\.(jpe?g|png|gif|webp)$/.test(ext), is_pdf: ext === '.pdf' };
      }).sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
    });
  });
  // Look at a diary file before adding it (photos show as thumbnails, PDFs in the viewer).
  api.get('/diary/:uuid/file', async (req, res) => {
    let r;
    try { r = await diaryFiles(req, { cached: true }); } catch (e) { return res.status(e.status || 502).json({ error: e.status ? e.message : diaryProblem(e) }); }
    const f = r.files.find((x) => x.uuid === req.params.uuid);
    if (!f) return res.status(404).json({ error: 'That file isn\u2019t in this job\u2019s diary' });
    try {
      const file = await diaryApi.downloadJobFile(f.uuid, r.token);
      const byName = guessMime(f.name + (/\.[a-z0-9]+$/i.test(f.name) ? '' : f.file_type), '');
      const type = byName !== 'application/octet-stream' ? byName : (file.contentType || byName);
      res.set('Cache-Control', 'private, max-age=600').type(type).send(file.buffer);
    } catch (e) {
      res.status(502).json({ error: diaryProblem(e) });
    }
  });
  api.post('/diary/:uuid/import', async (req, res) => {
    const existing = repo.invoiceByAttachment(req.params.uuid);
    if (existing && (existing.account_uuid ?? null) === req.account) return res.json({ id: existing.id, already: true });
    let r;
    try { r = await diaryFiles(req); } catch (e) { return res.status(e.status || 502).json({ error: e.status ? e.message : diaryProblem(e) }); }
    const f = r.files.find((x) => x.uuid === req.params.uuid);
    if (!f) return res.status(404).json({ error: 'That file isn\u2019t in this job\u2019s diary' });
    let file;
    try { file = await diaryApi.downloadJobFile(f.uuid, r.token); } catch (e) { return res.status(502).json({ error: diaryProblem(e) }); }
    const name = /\.[a-z0-9]+$/i.test(f.name) ? f.name : f.name + (f.file_type || '');
    const inv = addInvoiceFile({ accountUUID: req.account, originJobUUID: req.job.job_uuid, source: 'diary', name, contentType: file.contentType, buffer: file.buffer });
    repo.setDiary(inv.id, { sm8_attachment_uuid: f.uuid, sm8_job_uuid: f.job_uuid, sm8_link: 'pulled' });
    res.status(201).json({ id: inv.id });
  });

  // Check this invoice's prices now (optionally against a chosen price list).
  api.post('/invoices/:id/price-check', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (!checker) return res.status(500).json({ error: 'Price checks aren\u2019t set up on the server (ANTHROPIC_API_KEY).' });
    if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
    const r = priceCheck(inv.id, { priceListId: req.body?.price_list_id ? Number(req.body.price_list_id) : null, note: String(req.body?.note || '').trim().slice(0, 2000) || null });
    if (!r.started) return res.status(400).json({ error: 'There\u2019s no price list for this supplier. Choose one, or upload it in 🔎 Statement check → Price lists.' });
    res.json({ ok: true, price_list: r.price_list });
  });

  api.get('/invoices/:id/file', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (!inv.file_path) return res.status(404).json({ error: 'No file' });
    // An invoice that was only the text of an email: show it as a readable page with working links.
    if (req.query.view === 'html' && /^text\//.test(inv.mime_type || '')) {
      const text = fs.readFileSync(path.join(repo.filesDir, inv.file_path), 'utf8');
      const escHtml = (x) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const body = escHtml(text)
        .replace(/&lt;(https?:\/\/[^\s&]+(?:&amp;[^\s&]+)*)&gt;/g, (m, u) => ` <a href="${u}" target="_blank" rel="noopener noreferrer">🔗 link</a>`)
        .replace(/(^|\s)(https?:\/\/\S{60,})/g, (m, sp, u) => `${sp}<a href="${u}" target="_blank" rel="noopener noreferrer">🔗 link</a>`)
        .replace(/\n{3,}/g, '\n\n');
      res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      return res.type('html').send(`<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff;font:13.5px/1.55 'Segoe UI',Arial,sans-serif;color:#17312b">
        <div style="padding:14px 18px;background:#f4f7f6;border-bottom:1px solid #e3ece9;font-size:12px;color:#6b8a82">📧 This invoice came as the text of an email (no PDF attached).${inv.email_from ? ' From ' + escHtml(inv.email_from) : ''}</div>
        <div style="padding:16px 18px;white-space:pre-wrap;word-break:break-word">${body}</div></body>`);
    }
    res.type(inv.mime_type || 'application/octet-stream');
    res.set('Content-Disposition', `inline; filename="${safeName(inv.file_name)}"`);
    res.sendFile(path.join(repo.filesDir, inv.file_path));
  });

  // Upload on a job: read, then put on this job.
  api.post('/invoices', upload.array('files', 30), (req, res) => {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files received' });
    const created = files.map((f) => addInvoiceFile({
      accountUUID: req.account, originJobUUID: req.job.job_uuid, source: 'upload', name: f.originalname, contentType: f.mimetype, buffer: f.buffer,
    }));
    res.status(201).json({ created: created.map((i) => i.id) });
  });

  // An invoice typed in by hand (e.g. the paper copy was lost); it goes on this job.
  // Lines are optional; whatever they don't cover shows as "Other items (not listed)".
  api.post('/invoices/manual', (req, res) => {
    const b = req.body || {};
    const supplier = String(b.supplier || '').trim().slice(0, 200);
    if (!supplier) return res.status(400).json({ error: 'Supplier is required' });
    const date = String(b.invoice_date || '');
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });
    const c = parseCategory(b.category || 'materials');
    const mk = parseReason(b.mistake_reason);
    if (c.error || mk.error) return res.status(400).json({ error: c.error || mk.error });

    const lines = [];
    for (const l of Array.isArray(b.items) ? b.items.slice(0, 50) : []) {
      const description = String(l?.description || '').trim().slice(0, 500);
      const amount = money(l?.amount);
      if (!description && amount == null) continue; // empty row
      if (!description) return res.status(400).json({ error: 'Each line needs a description' });
      if (amount == null || !isFinite(amount)) return res.status(400).json({ error: `Enter an amount for "${description}"` });
      lines.push({ description, category: c.category, line_total: amount });
    }
    // GST: the amounts include it (default), there's none, or they are ex GST and it goes on top
    const gstMode = b.gst || (b.includes_gst === false ? 'none' : 'incl');
    if (!['incl', 'none', 'ex'].includes(gstMode)) return res.status(400).json({ error: 'GST: incl, none or ex' });
    const listed = lines.reduce((sum, l) => sum + l.line_total, 0);
    let total = money(b.total);
    if (total != null && !isFinite(total)) return res.status(400).json({ error: 'Total must be a number' });
    if (total == null) total = listed;
    if (!lines.length && !total) return res.status(400).json({ error: 'Enter the total or at least one line' });
    if (listed - total > 0.005) return res.status(400).json({ error: 'The lines add up to more than the total' });
    if (total - listed > 0.005) lines.push({ description: lines.length ? 'Other items (not listed)' : `Invoice from ${supplier}`, category: c.category, line_total: Math.round((total - listed) * 100) / 100 });

    let gst;
    if (gstMode === 'ex') {
      // amounts typed ex GST: the invoice is them + 10%
      const r2 = (n) => Math.round(n * 100) / 100;
      gst = r2(total * 0.1);
      for (const l of lines) l.line_total = r2(l.line_total * 1.1);
      const newTotal = r2(total + gst);
      const diff = r2(newTotal - lines.reduce((s, l) => s + l.line_total, 0));
      if (lines.length && diff) lines[lines.length - 1].line_total = r2(lines[lines.length - 1].line_total + diff);
      total = newTotal;
    } else gst = gstMode === 'none' ? 0 : Math.round(total / 11 * 100) / 100;
    const inv = repo.createInvoice({ accountUUID: req.account, originJobUUID: req.job.job_uuid, source: 'manual' });
    repo.saveExtraction(inv.id, {
      document_type: 'manual', supplier_name: supplier, invoice_number: String(b.invoice_number || '').trim().slice(0, 100) || null,
      invoice_date: date || null, currency: 'AUD', subtotal: Math.round((total - gst) * 100) / 100, tax: gst, total,
      notes: 'Added by hand – no invoice file.', items: lines,
    });
    repo.setInvoiceCategory(inv.id, c.category);
    if (gstMode === 'none') repo.db.prepare('UPDATE invoices SET gst_ok = 1 WHERE id = ?').run(inv.id); // chosen on purpose
    repo.assignWhole(inv.id, req.job.job_uuid, { category: c.category, ...(mk.skip ? {} : { mistake_reason: mk.reason }) });
    if (b.paid === true) repo.setInvoicePaid(inv.id, true);
    res.status(201).json({ id: inv.id });
  });

  // Found the paper invoice for one that was added by hand: attach it and read it.
  api.post('/invoices/:id/file', upload.single('file'), (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (inv.file_path) return res.status(400).json({ error: 'This invoice already has a file' });
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    const mimeType = guessMime(req.file.originalname, req.file.mimetype);
    if (!isSupported(req.file.originalname, mimeType)) return res.status(400).json({ error: 'Unsupported file type. Use a PDF or a photo (JPG/PNG).' });
    repo.attachFile(inv.id, { fileName: req.file.originalname, mimeType, filePath: saveFile(folderFor(req.account), req.file.originalname, req.file.buffer) });
    processor.enqueue(inv.id);
    res.json({ ok: true });
  });

  api.post('/invoices/:id/reanalyze', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (!inv.file_path) return res.status(400).json({ error: 'This invoice was added by hand, so there is no file to read' });
    if (!isSupported(inv.file_name, inv.mime_type)) return res.status(400).json({ error: 'Unsupported file type' });
    processor.enqueue(inv.id);
    res.json({ ok: true });
  });

  // One-click suggestions shown on a job card.
  api.post('/suggestions/:id/accept', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (twinBlocks(res, inv)) return;
    repo.assignWhole(inv.id, req.job.job_uuid, { category: inv.category });
    repo.markApproved(inv.id, repo.isStockJob(req.job.job_uuid) ? null : req.job.job_uuid);
    if (req.body?.paid === true) repo.setInvoicePaid(inv.id, true);
    res.json({ ok: true });
  });
  api.post('/suggestions/:id/dismiss', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    repo.dismissSuggestion(inv.id);
    res.json({ ok: true });
  });

  // ---------- Inbox (all invoices not assigned yet, for the whole business) ----------
  api.get('/inbox', (req, res) => {
    const acc = repo.ensureAccount(req.account);
    for (const i of repo.db.prepare(`SELECT id FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND suggested_job_uuid IS NULL AND kept_as_stock = 0
        AND approved_at IS NULL AND NOT EXISTS (SELECT 1 FROM allocations JOIN items ON items.id = allocations.item_id WHERE items.invoice_id = invoices.id) LIMIT 100`).all(req.account)) {
      repo.suggestJob(i.id);
    }
    res.json({ ...repo.getUnassigned(req.account), jobs: repo.listJobs(req.account), inboxAddress: inboxAddress(acc.inbox_code, config),
      recent: repo.listRecentlyApproved(req.account), outlookHours: outlook.scheduleText(hoursOf(req.account)),
      statementsWaiting: repo.listChecks(req.account).filter((c) => ['waiting', 'reading', 'checking'].includes(c.status)).length,
      askIgnore: settingsFor(req.account).ask_ignore_on_delete !== false, readerWarning: readerWarning(req.account),
      job: req.job ? { job_uuid: req.job.job_uuid, job_number: req.job.job_number } : null });
  });
  // "Try reading them again" (e.g. after adding credit): the invoices that failed for that reason go back in the queue
  api.post('/reader/retry', (req, res) => {
    const ids = repo.readerFailureIds(req.account);
    processor.readerProblem = null;
    for (const id of ids) processor.enqueue(id);
    res.json({ ok: true, queued: ids.length });
  });
  // ---- one invoice for several jobs ----
  // the lines (this job's cost of each, ex GST) and the jobs the invoice mentions, with the job each line looks like it's for
  api.get('/inbox/:id/split', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
    if (repo.jobsOnInvoice(inv.id).length) return res.status(400).json({ error: 'It\u2019s already on a job – split it from that job\u2019s Job Costs' });
    const jobs = repo.jobsMentioned(inv.id);
    const lines = repo.db.prepare('SELECT id, description, category, quantity, unit, line_total, cost, job_ref FROM items WHERE invoice_id = ? ORDER BY position, id').all(inv.id)
      .map((l) => ({ ...l, job_uuid: (jobs.find((j) => j.lines.includes(l.id)) || {}).job_uuid || null }));
    res.json({ invoice: { id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number, total: inv.total, total_ex: Math.round((inv.total - (inv.tax || 0)) * 100) / 100 },
      jobs: jobs.map(({ lines: _l, ...j }) => j), lines });
  });
  // { lines: [{ item_id, shares: [{ job, fraction }] }], paid } – every line's shares add up to the whole line
  api.post('/inbox/:id/split', async (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
    if (repo.jobsOnInvoice(inv.id).length) return res.status(400).json({ error: 'It\u2019s already on a job' });
    const items = repo.db.prepare('SELECT id, category FROM items WHERE invoice_id = ?').all(inv.id);
    const given = new Map((Array.isArray(req.body?.lines) ? req.body.lines : []).map((l) => [Number(l.item_id), Array.isArray(l.shares) ? l.shares : []]));
    // the jobs: by uuid or number, this business's, not stock order jobs
    const jobCache = new Map();
    const jobOf = async (ref) => {
      const k = String(ref || '').trim().replace(/^#/, '');
      if (!k) return null;
      if (!jobCache.has(k)) jobCache.set(k, repo.getJob(k) || await jobByNumber(req.account, k).catch(() => null));
      const j = jobCache.get(k);
      return j && (j.account_uuid ?? null) === req.account ? j : null;
    };
    const plan = [];
    for (const it of items) {
      const shares = given.get(it.id);
      if (!shares || !shares.length) return res.status(400).json({ error: 'Every line needs a job' });
      let sum = 0;
      for (const s of shares) {
        const f = Number(s.fraction);
        if (!(f > 0) || f > 1 + 1e-9) return res.status(400).json({ error: 'A line\u2019s share isn\u2019t right' });
        const job = await jobOf(s.job);
        if (!job) return res.status(404).json({ error: `Job #${String(s.job || '').replace(/^#/, '')} wasn\u2019t found` });
        if (repo.isStockJob(job.job_uuid)) return res.status(400).json({ error: `#${job.job_number} is a stock order job – it doesn\u2019t take costs` });
        sum += f; plan.push({ item: it, job, fraction: f });
      }
      if (Math.abs(sum - 1) > 0.001) return res.status(400).json({ error: 'Each line has to be shared out in full (100%)' });
    }
    if (twinBlocks(res, inv)) return;
    try {
      repo.db.exec('BEGIN');
      // each job's shares of a line add up (a line may be on one job twice in the list)
      const byKey = new Map();
      for (const p of plan) { const k = `${p.item.id}|${p.job.job_uuid}`; byKey.set(k, { ...p, fraction: (byKey.get(k)?.fraction || 0) + p.fraction }); }
      for (const p of byKey.values()) repo.setShare(p.item.id, p.job.job_uuid, Math.min(1, p.fraction), { category: p.item.category });
      repo.db.prepare('UPDATE invoices SET suggested_job_uuid = NULL, suggestion_reason = NULL, diary_pending = 1 WHERE id = ?').run(inv.id);
      repo.markApproved(inv.id, null);
      if (req.body?.paid === true) repo.setInvoicePaid(inv.id, true);
      repo.db.exec('COMMIT');
    } catch (e) { try { repo.db.exec('ROLLBACK'); } catch { /* fine */ } return res.status(e.status || 500).json({ error: e.message }); }
    const jobs = repo.jobsOnInvoice(inv.id);
    kickDiary();
    res.json({ ok: true, jobs: jobs.map((j) => ({ job_uuid: j.job_uuid, job_number: j.job_number })), totals: jobs.map((j) => ({ job_number: j.job_number, total: repo.getJobSummary(j.job_uuid).invoices.find((i) => i.id === inv.id)?.job_total ?? null })) });
  });
  api.post('/inbox/:id/assign', async (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    // { job_uuid } from the list, or { job_number } typed in (looked up in ServiceM8 if needed)
    let job = req.body?.job_uuid ? repo.getJob(String(req.body.job_uuid)) : null;
    const typed = String(req.body?.job_number || '').trim().replace(/^#/, '');
    if (!job && typed) {
      job = await jobByNumber(req.account, typed).catch(() => null);
      if (!job) return res.status(404).json({ error: `Job #${typed} wasn\u2019t found in ServiceM8` });
    }
    if (!job || (job.account_uuid ?? null) !== req.account) return res.status(400).json({ error: 'Choose a job' });
    const c = parseCategory(req.body?.category);
    if (c.error) return res.status(400).json({ error: c.error });
    if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
    if (twinBlocks(res, inv)) return;
    repo.assignWhole(inv.id, job.job_uuid, { category: c.category || inv.category });
    repo.markApproved(inv.id, job.is_stock ? null : job.job_uuid);
    if (req.body?.paid === true) repo.setInvoicePaid(inv.id, true);
    res.json({ ok: true, job_number: job.job_number, job_uuid: job.job_uuid, is_stock: !!job.is_stock });
  });
  // Upload invoices straight into the Inbox (read, then a job is suggested for each).
  api.post('/inbox/upload', upload.array('files', 30), (req, res) => {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files received' });
    const created = files.map((f) => addInvoiceFile({ accountUUID: req.account, source: 'upload', name: f.originalname, contentType: f.mimetype, buffer: f.buffer }));
    res.status(201).json({ created: created.map((i) => i.id) });
  });
  api.post('/inbox/:id/stock', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    repo.keepAsStock(inv.id);
    repo.markApproved(inv.id, null);
    if (req.body?.paid === true) repo.setInvoicePaid(inv.id, true);
    res.json({ ok: true });
  });
  // Approved by mistake: back to the Inbox (and out of the ServiceM8 diary if it was copied there).
  api.post('/inbox/:id/undo', async (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (!inv.approved_at) return res.status(400).json({ error: 'This invoice wasn\u2019t approved from the Inbox' });
    const diaryWarning = inv.sm8_link === 'pushed' ? await removeFromDiary(inv, req.account) : null;
    // straight after adding it: also off the job it was added to (a stock order job too), and not paid if that was ticked with it
    const jobUUID = req.body?.job_uuid ? String(req.body.job_uuid) : null;
    if (jobUUID && repo.jobsOnInvoice(inv.id).some((j) => j.job_uuid === jobUUID)) repo.removeFromJob(inv.id, jobUUID);
    if (req.body?.all_jobs === true) for (const j of repo.jobsOnInvoice(inv.id)) repo.removeFromJob(inv.id, j.job_uuid); // split between jobs
    if (req.body?.unpaid === true) repo.setInvoicePaid(inv.id, false);
    repo.undoApproval(inv.id);
    repo.suggestJob(inv.id);
    res.json({ ok: true, diaryWarning });
  });
  // Put a whole invoice somewhere else: another job, or stock (fixing a mistake). Not for invoices shared between jobs.
  api.post('/inbox/:id/move', async (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    if (inv.status !== 'ready') return res.status(400).json({ error: 'Wait until the invoice has been read' });
    const on = repo.jobsOnInvoice(inv.id);
    const from = on.length ? repo.wholeJobOf(inv.id) : null;
    if (on.length && !from) return res.status(400).json({ error: 'This invoice is shared between jobs (or part of it is used) – change it on each job\u2019s card' });
    let job = null;
    if (!req.body?.to_stock) {
      const typed = String(req.body?.job_number || '').trim().replace(/^#/, '');
      if (!typed) return res.status(400).json({ error: 'Type a job number' });
      job = await jobByNumber(req.account, typed).catch(() => null);
      if (!job || (job.account_uuid ?? null) !== req.account) return res.status(404).json({ error: `Job #${typed} wasn\u2019t found in ServiceM8` });
      if (from === job.job_uuid || (job.is_stock && inv.stock_job_uuid === job.job_uuid)) return res.json({ ok: true, job_number: job.job_number, unchanged: true });
    }
    // out of the old job's diary if Job Costs copied it there
    const diaryWarning = from && inv.sm8_link === 'pushed' ? await removeFromDiary(inv, req.account).catch((e) => e.message) : null;
    try { repo.moveWhole(inv.id, from, job ? job.job_uuid : null); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    res.json({ ok: true, job_number: job ? job.job_number : null, to_stock: !job || !!job.is_stock, diaryWarning });
  });
  // Open another job's Job Costs (e.g. to check a possible duplicate there).
  api.get('/jobs/:uuid/open', (req, res) => {
    const job = repo.getJob(String(req.params.uuid));
    if (!job || (job.account_uuid ?? null) !== req.account) return res.status(404).json({ error: 'Job not found' });
    res.json({ token: sessionToken(job.job_uuid), job_number: job.job_number });
  });
  api.delete('/inbox/:id', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    const jobs = repo.jobsOnInvoice(inv.id);
    if (jobs.length) return res.status(409).json({ error: `Part of this invoice is on ${jobList(jobs)}. Take it off those jobs first.` });
    // "Ignore it in the future": this bill (?ignore=1 or bill), or everything from its supplier (?ignore=supplier), dropped quietly if it comes again
    const scope = req.query.ignore === 'supplier' ? 'supplier' : (req.query.ignore === '1' || req.query.ignore === 'bill' || req.body?.ignore === true) ? 'bill' : null;
    const like = repo.inboxLike(inv); // the others still in the Inbox: offered to delete too
    if (scope) repo.addIgnored(inv, scope);
    repo.deleteInvoice(inv.id);
    res.json({ ok: true, ignored: !!scope, scope, others: scope === 'supplier' ? like.supplier : scope === 'bill' ? like.bill : [] });
  });
  // Before deleting: should we ask "ignore it in the future?" Not when the business said don't ask, or when it's ignored already.
  api.get('/inbox/:id/delete-check', (req, res) => {
    const inv = accountInvoice(req, res);
    if (!inv) return;
    const already = repo.supplierIgnored(req.account, inv.supplier) || repo.isIgnored(inv);
    const like = repo.inboxLike(inv);
    res.json({ ask: settingsFor(req.account).ask_ignore_on_delete !== false && !already, already, supplier: inv.supplier || null,
      sameSupplier: like.supplier.length, sameBill: like.bill.length });
  });
  // Delete several Inbox invoices (e.g. the rest from a supplier just ignored); ones on a job are left alone.
  api.post('/inbox/delete-many', (req, res) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
    let deleted = 0;
    for (const id of ids) {
      const inv = repo.getInvoice(id);
      if (!inv || (inv.account_uuid ?? null) !== req.account || inv.kept_as_stock || repo.jobsOnInvoice(id).length) continue;
      repo.deleteInvoice(id); deleted++;
    }
    res.json({ ok: true, deleted });
  });
  api.get('/ignored', (req, res) => res.json({ ignored: repo.listIgnored(req.account) }));
  api.delete('/ignored/:id', (req, res) => (repo.removeIgnored(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));

  api.get('/inbox-count', (req, res) => res.json({ count: repo.inboxCount(req.account) }));

  // Outlook connection status (shown on the card and the Inbox).
  api.get('/outlook', (req, res) => {
    const o = repo.getOutlook(req.account);
    res.json({ available: !!(config.msClientId && config.msClientSecret), connected: !!(o && o.refresh_token), hours: outlook.scheduleText(hoursOf(req.account)),
      email: o?.email || null, lastCheck: o?.last_check || null, error: o?.error || null });
  });
  api.delete('/outlook', (req, res) => { repo.removeOutlook(req.account); res.json({ ok: true }); });
  /** Midnight at the start of a day (YYYY-MM-DD) in the business's time zone (daylight saving included). */
  function zonedMidnight(day, tz = config.outlookTimezone || 'Australia/Melbourne') {
    for (const off of [10, 11, 9, 9.5, 10.5, 8, 0]) {
      const sign = off >= 0 ? '+' : '-';
      const hh = String(Math.floor(Math.abs(off))).padStart(2, '0'), mm = Math.abs(off) % 1 ? '30' : '00';
      const t = new Date(`${day}T00:00:00${sign}${hh}:${mm}`);
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(t).map((x) => [x.type, x.value]));
      if (`${p.year}-${p.month}-${p.day}` === day && Number(p.hour) === 0) return t;
    }
    return new Date(`${day}T00:00:00Z`);
  }
  const nextDay = (day) => new Date(Date.parse(`${day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  // Import a whole Outlook folder for a date range (e.g. "Need to pay / Gliderol", October).
  api.get('/outlook/folders', async (req, res) => {
    const conn = repo.getOutlook(req.account);
    if (!conn) return res.status(400).json({ error: 'Outlook isn\u2019t connected yet' });
    try {
      const token = await outlook.tokenFor(conn, { repo, config, api: outlookApi });
      res.json({ folders: await outlookApi.listFolders(token) });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  // Browse Outlook: the folders inside a folder, and a page of its emails (marked if already imported).
  api.get('/outlook/browse', async (req, res) => {
    const conn = repo.getOutlook(req.account);
    if (!conn) return res.status(400).json({ error: 'Outlook isn\u2019t connected yet' });
    try {
      const token = await outlook.tokenFor(conn, { repo, config, api: outlookApi });
      const folder = req.query.folder ? String(req.query.folder) : null;
      const [folders, page] = await Promise.all([
        req.query.page ? Promise.resolve(null) : outlookApi.childFolders(token, folder),
        folder ? outlookApi.folderPage(token, folder, req.query.page ? String(req.query.page) : null) : Promise.resolve({ messages: [], next: null }),
      ]);
      res.json({ folders, next: page.next, messages: page.messages.map((m) => {
        const st = repo.importStatus(req.account, outlook.importKey(m), m.subject);
        return { ...m, status: st.state, why: st.why || null, where: st.where || null, imported: st.state === 'imported' };
      }) });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  // Import what was ticked: { message_ids: [...], folder_ids: [...] }
  api.post('/outlook/import-chosen', async (req, res) => {
    const ids = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, 300) : []);
    const messageIds = ids(req.body?.message_ids), folderIds = ids(req.body?.folder_ids).slice(0, 20);
    if (!messageIds.length && !folderIds.length) return res.status(400).json({ error: 'Tick the emails or folders to import' });
    // { to_job: true } from a job's Job Costs: straight onto that job (not the Inbox)
    const toJob = req.body?.to_job === true ? req.job : null;
    if (req.body?.to_job === true && !toJob) return res.status(400).json({ error: 'Open Job Costs from a job to bring emails onto it' });
    try {
      const r = await outlook.importChosen({ repo, config, api: outlookApi, accountKey: req.account, messageIds, folderIds, again: req.body?.again === true, chosen: true,
        onMail: (mail, account) => processMail(mail, { accountUUID: account || null, source: 'outlook', chosen: true, originJobUUID: toJob ? toJob.job_uuid : null }) });
      res.json({ ...r, job_number: toJob ? toJob.job_number : null });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  api.post('/outlook/import', async (req, res) => {
    const b = req.body || {};
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const from = day(b.from), to = day(b.to);
    if (!b.folder_id || !from || !to) return res.status(400).json({ error: 'Choose a folder and the dates' });
    if (to < from) return res.status(400).json({ error: 'The end date is before the start date' });
    try {
      const r = await outlook.importFolder({
        repo, config, api: outlookApi, accountKey: req.account, folderId: String(b.folder_id),
        // whole days in the business's time zone: from midnight on the first day to midnight after the last
        from: zonedMidnight(from), to: zonedMidnight(nextDay(to)),
        onMail: (mail, account) => processMail(mail, { accountUUID: account || null, source: 'outlook', chosen: true }),
      });
      res.json(r);
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  // "Check now": look in Outlook straight away (any day, any time).
  api.post('/outlook/check', async (req, res) => {
    if (!repo.getOutlook(req.account)) return res.status(400).json({ error: 'Outlook isn\u2019t connected yet' });
    try {
      const found = await app.locals.checkOutlook();
      const o = repo.getOutlook(req.account);
      if (o?.error) return res.status(502).json({ error: o.error });
      res.json({ ok: true, found });
    } catch (e) {
      res.status(502).json({ error: e.message });
    }
  });

  // Bills: every invoice of the business, to find them and mark several paid at once.
  // ---------- Paying suppliers ----------
  // "Pay" makes the bank's payment file (ABA) for the chosen invoices, after a confirm box that shows every detail.
  // The bank details are checked against what's printed on the invoice; the amount is always the invoice's total.
  const payerOf = (st) => ({ bank: st.pay_bank, bsb: st.pay_bsb, account: st.pay_account, name: st.pay_account_name || st.business_name, apcaId: st.pay_apca_id,
    remitter: st.pay_remitter || st.business_name, balance: !!st.pay_balance, description: 'CREDITORS' });
  const payerMissing = (st) => [!aba.normBsb(st.pay_bsb) && 'your BSB', !aba.normAccount(st.pay_account) && 'your account number', !(st.pay_account_name || st.business_name) && 'your account name',
    !/^\d{6}$/.test(String(st.pay_apca_id || '')) && 'your bank’s Direct Entry user ID'].filter(Boolean);
  const sameBank = (a, b) => !!a && !!b && aba.normBsb(a.bsb) === aba.normBsb(b.bsb) && aba.normAccount(a.account_number) === aba.normAccount(b.account_number);
  /** Everything about paying one invoice: amount, reference, where the money goes, and anything that stops it. */
  function payPlan(inv, accountUUID, st, stmt = null) {
    const jobs = repo.jobsOnInvoice(inv.id);
    const items = repo.db.prepare('SELECT paid FROM items WHERE invoice_id = ?').all(inv.id);
    const paidState = !items.length ? 'unpaid' : items.every((i) => i.paid) ? 'paid' : items.some((i) => i.paid) ? 'part' : 'unpaid';
    const printed = inv.pay_bsb || inv.pay_account ? { bsb: aba.normBsb(inv.pay_bsb) || inv.pay_bsb, account_number: aba.normAccount(inv.pay_account) || inv.pay_account, account_name: inv.pay_account_name || '' } : null;
    const saved = repo.getPayee(accountUUID, inv.supplier);
    const payee = saved ? { bsb: saved.bsb, account_number: saved.account_number, account_name: saved.account_name, from: 'saved' }
      : printed && aba.normBsb(printed.bsb) && aba.normAccount(printed.account_number) ? { ...printed, account_name: printed.account_name || inv.supplier || '', from: 'invoice' } : null;
    // Bought for stock: the stock order job is the PO the supplier knows (not the jobs that later took parts from stock).
    const stockJob = inv.stock_job_uuid ? repo.getJob(inv.stock_job_uuid) : null;
    let jobNumbers = stockJob && stockJob.job_number ? [stockJob.job_number]
      : jobs.filter((j) => !repo.isStockJob(j.job_uuid)).map((j) => j.job_number).filter(Boolean);
    // still in the Inbox: the job it looks like it's for
    if (!jobNumbers.length && inv.suggested_job_uuid && !repo.isStockJob(inv.suggested_job_uuid)) { const sj = repo.getJob(inv.suggested_job_uuid); if (sj && sj.job_number) jobNumbers = [sj.job_number]; }
    const plan = {
      id: inv.id, supplier: inv.supplier, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date, due_date: inv.due_date,
      amount: inv.total, amount_cents: aba.toCents(inv.total), jobs: jobNumbers,
      // in full for paying in the banking app; the bank file allows 18 characters
      reference: aba.makeReference(st.pay_reference, { invoice: inv.invoice_number || '', job: jobNumbers.join('/') }, st.pay_mode === 'file' ? 18 : Infinity),
      payee, printed, bpay: inv.bpay_biller ? { biller: inv.bpay_biller, ref: inv.bpay_ref } : null,
      // 'first': the first payment to this supplier – the details come from this invoice, so there's nothing yet to compare them with
      check: !printed ? 'not_printed' : !payee ? 'no_payee' : payee.from === 'invoice' ? 'first' : sameBank(payee, printed) ? 'match' : 'mismatch',
      email: !!inv.email_message_id || !!inv.email_subject, blocked: null, warnings: [],
    };
    const twin = repo.twinOf(inv);
    if (inv.status !== 'ready') plan.blocked = 'It hasn’t been read yet';
    else if (inv.duplicate_of) plan.blocked = 'It’s a duplicate';
    else if (paidState === 'paid') plan.blocked = 'Already paid';
    else if (paidState === 'part') plan.blocked = 'Part of it is marked paid already – pay this one in your banking';
    else if (twin && twin.paid) plan.blocked = 'The same invoice was already paid (another copy)';
    else if (inv.total < 0 && stmt && stmt.invoice_ids.includes(inv.id)) { plan.credit = true; plan.check = 'credit'; return plan; } // taken off the statement's payment
    else if (!(inv.total > 0)) plan.blocked = inv.total < 0 ? 'It’s a credit note – nothing to pay' : 'No amount to pay';
    else if (plan.check === 'mismatch') plan.blocked = 'The bank details on this invoice are DIFFERENT from the ones you paid this supplier before';
    else if (!payee) plan.blocked = inv.bpay_biller ? 'It’s paid by BPAY – pay it in your banking' : 'No bank details for this supplier yet – enter them';
    if (!plan.blocked && plan.check === 'not_printed') plan.warnings.push('The invoice doesn’t print bank details, so they couldn’t be checked against it');
    if (!inv.invoice_number) plan.warnings.push('No invoice number on it');
    return plan;
  }
  /** The plans for paying (part of) a statement: its credit notes take the payee of its invoices, and are only paid along with them. */
  function statementPlans(plans) {
    const pay = plans.filter((p) => !p.credit && !p.blocked);
    for (const c of plans.filter((p) => p.credit)) {
      c.payee = pay.length ? pay[0].payee : null;
      if (!pay.length) c.blocked = 'A credit note is only taken off when invoices are paid with it';
    }
    const net = plans.filter((p) => !p.blocked).reduce((x, p) => x + p.amount_cents, 0);
    if (pay.length && net <= 0) for (const p of plans) if (!p.blocked) p.blocked = 'The credit notes come to more than the invoices – nothing to pay';
    return plans;
  }
  const payInvoices = (req, ids) => ids.map(Number).filter(Number.isInteger).slice(0, 200).map((id) => repo.getInvoice(id))
    .filter((inv) => inv && (inv.account_uuid ?? null) === req.account);
  api.get('/pay/preview', (req, res) => {
    const st = settingsFor(req.account);
    const invs = payInvoices(req, String(req.query.ids || '').split(','));
    if (!invs.length) return res.status(404).json({ error: 'Invoice not found' });
    const stmt = req.query.statement ? repo.getSupplierStatement(req.account, req.query.statement) : null;
    let plans = invs.map((inv) => payPlan(inv, req.account, st, stmt));
    if (stmt) plans = statementPlans(plans);
    const ok = plans.filter((p) => !p.blocked);
    res.json({ confirmFolder: st.pay_confirm_folder !== false, mode: st.pay_mode === 'file' ? 'file' : 'manual', payer: { ...payerOf(st), missing: st.pay_mode === 'file' ? payerMissing(st) : [], bankName: PAY_BANKS[st.pay_bank] }, folder: st.pay_folder, moveEmail: st.pay_move_email,
      plans, total: ok.reduce((s, p) => s + p.amount_cents, 0) / 100, count: ok.length });
  });
  // Enter (or, on purpose, change) a supplier's bank details
  api.put('/pay/payee', (req, res) => {
    const inv = payInvoices(req, [req.body?.invoice_id])[0];
    if (!inv || !inv.supplier) return res.status(404).json({ error: 'Invoice not found' });
    const bsb = aba.normBsb(req.body?.bsb); const acc = aba.normAccount(req.body?.account_number); const name = aba.clean(req.body?.account_name).slice(0, 32);
    if (!bsb) return res.status(400).json({ error: 'The BSB is 6 digits' });
    if (!acc) return res.status(400).json({ error: 'The account number is 5 to 9 digits' });
    if (!name) return res.status(400).json({ error: 'Enter the account name' });
    const old = repo.getPayee(req.account, inv.supplier);
    if (old && !sameBank(old, { bsb, account_number: acc }) && req.body?.confirm_change !== true) {
      return res.status(409).json({ error: `${inv.supplier} is already paid to ${old.bsb} ${old.account_number}. Changing it needs confirming – call the supplier on a number you trust first.`, needsConfirm: true });
    }
    repo.savePayee(req.account, inv.supplier, { bsb, account_number: acc, account_name: name });
    res.json({ ok: true });
  });
  // Pay: the confirmed invoices go in one bank file and are marked paid; their emails are marked read and filed
  // "I've paid it" (manual: paid in the business's own banking) – or, with pay_mode 'file', the bank payment file
  api.post('/pay', (req, res) => {
    const st = settingsFor(req.account);
    const fileMode = st.pay_mode === 'file';
    const missing = fileMode ? payerMissing(st) : [];
    if (missing.length) return res.status(400).json({ error: `Fill in ${missing.join(', ')} in Settings → Paying suppliers first` });
    const invs = payInvoices(req, Array.isArray(req.body?.ids) ? req.body.ids : []);
    if (!invs.length) return res.status(400).json({ error: 'Nothing to pay' });
    // paying one of our statements: one payment for all its invoices (less its credit notes), with the statement's reference
    const stmt = req.body?.statement_id ? repo.getSupplierStatement(req.account, req.body.statement_id) : null;
    if (req.body?.statement_id && !stmt) return res.status(404).json({ error: 'Statement not found' });
    if (stmt && !invs.every((i) => stmt.invoice_ids.includes(i.id))) return res.status(400).json({ error: 'Those invoices aren’t all on this statement' });
    let plans = invs.map((inv) => payPlan(inv, req.account, st, stmt));
    if (stmt) plans = statementPlans(plans);
    const stopped = plans.filter((p) => p.blocked);
    if (stopped.length) return res.status(409).json({ error: `Not paid – ${stopped.map((p) => `${p.supplier || 'invoice'} ${p.invoice_number || ''}: ${p.blocked}`).join('; ')}` });
    // what was confirmed must still be what gets paid (the amount and the account)
    const confirmed = req.body?.confirm || {};
    for (const p of plans) {
      const c = confirmed[p.id];
      if (!c || Number(c.amount_cents) !== p.amount_cents || aba.normBsb(c.bsb) !== aba.normBsb(p.payee.bsb) || aba.normAccount(c.account_number) !== aba.normAccount(p.payee.account_number)) {
        return res.status(409).json({ error: `The details for ${p.supplier} changed since you looked – check them again`, changed: true });
      }
    }
    const lines = plans.map((p) => ({ invoice_id: p.id, amount_cents: p.amount_cents, reference: p.reference, bsb: aba.normBsb(p.payee.bsb),
      account_number: aba.normAccount(p.payee.account_number), account_name: p.payee.account_name || p.supplier }));
    if (stmt) {
      if (new Set(lines.map((l) => `${l.bsb} ${l.account_number}`)).size > 1) return res.status(409).json({ error: 'The invoices on this statement aren’t all paid to the same bank account – pay them one by one from Bills', changed: true });
      for (const l of lines) l.reference = `STATEMENT ${stmt.number}`;
    }
    const bankLines = stmt && lines.length ? [{ ...lines.find((l) => l.amount_cents > 0), amount_cents: lines.reduce((x, l) => x + l.amount_cents, 0) }] : lines;
    let file = '';
    if (fileMode) try { file = aba.buildAba({ payer: payerOf(st), lines: bankLines.map((l) => ({ bsb: l.bsb, account: l.account_number, name: l.account_name, amountCents: l.amount_cents, reference: l.reference })) }); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    // the first payment to a supplier saves their bank details (from then on they're checked against every invoice)
    for (const p of plans) if (!p.credit && p.payee.from === 'invoice') repo.savePayee(req.account, p.supplier, p.payee);
    const id = repo.recordPayment(req.account, { aba: file, lines });
    const chosen = {};
    for (const [k, v] of Object.entries(req.body?.folders || {})) {
      if (v && v.skip) chosen[Number(k)] = { skip: true };
      else if (v && v.id) chosen[Number(k)] = { id: String(v.id), path: String(v.path || '').slice(0, 300) };
    }
    if (st.pay_move_email) fileEmails(req.account, id, chosen).catch((e) => console.error(`Filing paid emails: ${e.message}`));
    else for (const l of lines) repo.setPaymentEmail(id, l.invoice_id, 'off');
    res.status(201).json({ ok: true, id, total: lines.reduce((s, l) => s + l.amount_cents, 0) / 100, count: lines.length });
  });
  // ---- choosing the email folder ----
  /** The mailbox an invoice's email is in: { kind: 'outlook' | 'imap', token | client } or a reason it can't be filed. */
  async function mailboxOf(accountUUID, inv) {
    if (!inv.email_message_id && !inv.email_subject) return { none: 'Not from an email' };
    const out = repo.getOutlook(accountUUID); const im = repo.getImap(accountUUID);
    if (inv.source === 'outlook' && out) {
      if (!out.can_write) return { none: 'Reconnect Outlook in ⚙ Settings and allow filing' };
      return { kind: 'outlook', token: await outlook.tokenFor(out, { repo, config, api: outlookApi }) };
    }
    if (inv.source === 'mailbox' && im) return { kind: 'imap', make: () => imapClient({ host: im.host, port: im.port, user: im.email, password: unseal(im.password_enc) }) };
    return { none: inv.source === 'email' ? 'Came to the Job Costs email address' : 'Its mailbox isn\u2019t connected' };
  }
  // where each invoice's email will go: { [id]: { status: 'found' | 'new' | 'no_folder' | 'none', path, note } }
  api.get('/pay/mailplan', async (req, res) => {
    const st = settingsFor(req.account);
    const out = {};
    let outlookToken = null;
    for (const inv of payInvoices(req, String(req.query.ids || '').split(',')).slice(0, 30)) {
      try {
        const saved = repo.getSupplierFolder(req.account, inv.supplier);
        const mb = await mailboxOf(req.account, inv);
        if (mb.none) { out[inv.id] = { status: 'none', note: mb.none }; continue; }
        if (saved) { out[inv.id] = { status: 'found', id: saved.id, path: saved.path, chosen: true }; continue; }
        if (mb.kind === 'outlook') {
          outlookToken = outlookToken || mb.token;
          const plan = await mailFiler.planOutlook(outlookToken, { root: st.pay_folder || 'Inbox/Paid', supplier: inv.supplier });
          out[inv.id] = plan.status === 'found' ? { status: 'found', id: plan.dest.id, path: plan.dest.path } : { status: 'no_folder', note: plan.note };
        } else out[inv.id] = { status: 'no_folder', note: `Choose the folder for ${mailfile.folderName(inv.supplier)}` }; // IMAP: chosen by hand
      } catch (e) { out[inv.id] = { status: 'error', note: String(e.message).slice(0, 160) }; }
    }
    res.json({ plans: out });
  });
  // browse the mailbox's folders (Outlook: one level at a time; IMAP: all at once)
  api.get('/pay/mailfolders', async (req, res) => {
    const inv = payInvoices(req, [req.query.invoice])[0];
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    try {
      const mb = await mailboxOf(req.account, inv);
      if (mb.none) return res.status(400).json({ error: mb.none });
      if (mb.kind === 'outlook') return res.json({ folders: await mailfile.outlookApi.folders(mb.token, req.query.parent ? String(req.query.parent) : null), nested: true });
      res.json({ folders: await mailfile.listImapFolders(mb.make()), nested: false });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  /** After paying: each invoice's email marked read and moved to Paid / <supplier>. Results show in the payment. */
  // folders: { [invoiceId]: { id, path } } chosen by hand (remembered for the supplier); a chosen one is moved even if filed already
  async function fileEmails(accountUUID, paymentId, folders = {}) {
    const p = repo.getPayment(accountUUID, paymentId);
    if (!p) return;
    const st = settingsFor(accountUUID);
    const out = repo.getOutlook(accountUUID); const im = repo.getImap(accountUUID);
    for (const item of p.items) {
      const chosen = folders[item.invoice_id] || null;
      if (chosen && chosen.skip) { repo.setPaymentEmail(p.id, item.invoice_id, 'off', 'You chose not to file it'); continue; }
      if (item.email_status === 'done' && !chosen) continue; // filed already (e.g. "try again" after one failed)
      const inv = repo.getInvoice(item.invoice_id);
      if (chosen) repo.saveSupplierFolder(accountUUID, inv.supplier, chosen); // chosen or confirmed: remembered for the supplier
      const what = { messageId: inv.email_message_id, subject: inv.email_subject, from: inv.email_from, root: st.pay_folder || 'Inbox/Paid', supplier: inv.supplier,
        folder: chosen || repo.getSupplierFolder(accountUUID, inv.supplier) };
      try {
        if (!inv.email_message_id && !inv.email_subject) { repo.setPaymentEmail(p.id, inv.id, 'no_email', 'Not from an email (uploaded or typed in)'); continue; }
        let r;
        if (inv.source === 'outlook' && out) {
          if (!out.can_write) { repo.setPaymentEmail(p.id, inv.id, 'needs_reconnect', 'Reconnect Outlook in ⚙ Settings and allow Job Costs to file emails'); continue; }
          r = await mailFiler.fileInOutlook(await outlook.tokenFor(out, { repo, config, api: outlookApi }), what);
        } else if (inv.source === 'mailbox' && im) {
          r = await mailFiler.fileInImap(imapClient({ host: im.host, port: im.port, user: im.email, password: unseal(im.password_enc) }), what);
        } else { repo.setPaymentEmail(p.id, inv.id, 'no_mailbox', inv.source === 'email' ? 'It came to the Job Costs email address – nothing to file' : 'Its mailbox isn\u2019t connected'); continue; }
        repo.setPaymentEmail(p.id, inv.id, r.status, r.folder || (r.status === 'not_found' ? 'The email wasn\u2019t found (moved or deleted already?)' : null));

      } catch (e) {
        repo.setPaymentEmail(p.id, inv.id, 'error', String(e.message).slice(0, 200));
      }
    }
  }
  app.locals.fileEmails = fileEmails;
  api.get('/pay/:id', (req, res) => {
    const p = repo.getPayment(req.account, req.params.id);
    if (!p) return res.status(404).json({ error: 'Not found' });
    const { aba: _f, ...rest } = p;
    res.json({ ...rest, has_file: !!p.aba });
  });
  // the bank file, to upload in the bank's "import payments" page
  api.get('/pay/:id/file', (req, res) => {
    const p = repo.getPayment(req.account, req.params.id);
    if (!p || !p.aba) return res.status(404).json({ error: 'Not found' });
    res.set({ 'Content-Type': 'text/plain', 'Content-Disposition': `attachment; filename="supplier-payments-${p.id}.aba"`, 'Cache-Control': 'no-store' }).send(p.aba);
  });
  // file the email again (after a problem was fixed, e.g. Outlook reconnected or the Paid folder made)
  api.post('/pay/:id/email', async (req, res) => {
    const p = repo.getPayment(req.account, req.params.id);
    if (!p || p.cancelled_at) return res.status(404).json({ error: 'Not found' });
    // { invoice_id, folder: { id, path } }: put it in this folder (and remember it for the supplier)
    const f = req.body?.folder && req.body.folder.id ? { id: String(req.body.folder.id), path: String(req.body.folder.path || '').slice(0, 300) } : null;
    await fileEmails(req.account, p.id, f && req.body?.invoice_id ? { [Number(req.body.invoice_id)]: f } : {});
    const { aba: _f, ...rest } = repo.getPayment(req.account, p.id);
    res.json(rest);
  });
  // didn't use the file: the invoices go back to unpaid
  api.post('/pay/:id/cancel', (req, res) => (repo.cancelPayment(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found or already cancelled' })));
  // each supplier's email folder: forget it (asked again the next time one of theirs is paid)
  api.post('/supplier-folders/forget', (req, res) => (repo.forgetSupplierFolder(req.account, String(req.body?.supplier || '')) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));
  api.get('/payees', (req, res) => res.json({ payees: repo.listPayees(req.account) }));
  api.delete('/payees/:id', (req, res) => (repo.deletePayee(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));

  api.get('/bills', (req, res) => res.json({ bills: repo.listBills(req.account) }));
  // "Export everything": one zip (spreadsheets + the original files) for the business's own records.
  api.get('/export', async (req, res) => {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: settingsFor(req.account).timezone || 'UTC' });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="Job Costs export ${day}.zip"`, 'Cache-Control': 'no-store' });
    let closed = false;
    res.on('close', () => { closed = true; });
    const write = (buf) => new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Download cancelled'));
      if (res.write(buf)) return resolve();
      const done = () => { res.off('close', gone); resolve(); };
      const gone = () => { res.off('drain', done); reject(new Error('Download cancelled')); };
      res.once('drain', done); res.once('close', gone);
    });
    try {
      const r = await exportEverything(repo, req.account, write);
      res.end();
      console.log(`Export: ${r.invoices} invoices, ${r.jobs} jobs`);
    } catch (e) {
      console.error(`Export: ${e.message}`);
      res.destroy();
    }
  });
  api.get('/stock', (req, res) => res.json({ ...repo.listStock(req.account), jobs: repo.listJobs(req.account) }));
  api.post('/bills/paid', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger).slice(0, 500) : [];
    if (!ids.length || typeof req.body?.paid !== 'boolean') return res.status(400).json({ error: 'Choose invoices first' });
    let n = 0; const skipped = []; // copies of a bill that's already paid
    for (const id of ids) {
      const inv = repo.getInvoice(id);
      if (!inv || (inv.account_uuid ?? null) !== req.account) continue;
      if (req.body.paid) { const t = repo.twinOf(inv); if (t && t.paid) { skipped.push({ id, invoice_number: inv.invoice_number, twin: t }); continue; } }
      repo.setInvoicePaid(id, req.body.paid);
      n++;
    }
    res.json({ ok: true, updated: n, skipped });
  });

  // ---------- Statements we make: a supplier's invoices summed into one amount to pay ----------
  // Same supplier however it's written on the invoices ("Fine Tuned Garage Doors Pty Ltd" = "Fine Tuned Garage Doors")
  const supplierKey = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(pty|ltd|limited|p l|the|co|inc|australia|aust|group)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const aud = (n) => (Number(n) || 0).toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });
  const invDay = (i) => String(i.invoice_date || i.created_at || '').slice(0, 10);
  /** Each invoice's paid state: 'paid' | 'part' | 'unpaid' (and when it was paid). */
  function paidStates(ids) {
    if (!ids.length) return new Map();
    return new Map(repo.db.prepare(`SELECT invoice_id, COUNT(*) AS n, SUM(paid) AS p, MAX(paid_at) AS at FROM items WHERE invoice_id IN (${ids.map(Number).join(',')}) GROUP BY invoice_id`).all()
      .map((r) => [r.invoice_id, { state: !r.n ? 'unpaid' : r.p >= r.n ? 'paid' : r.p > 0 ? 'part' : 'unpaid', at: r.at }]));
  }
  /** The account's invoices that can go on a statement: read, not a duplicate, an amount to pay. */
  const statementable = (accountUUID) => repo.db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND supplier IS NOT NULL AND supplier <> ''`).all(accountUUID);
  const invRow = (i, states, openOn) => {
    const ps = states.get(i.id) || { state: 'unpaid' };
    const jobs = repo.jobsOnInvoice(i.id).map((j) => j.job_number).filter(Boolean);
    const stockJob = i.stock_job_uuid ? repo.getJob(i.stock_job_uuid) : null;
    return { id: i.id, supplier: i.supplier, invoice_number: i.invoice_number, invoice_date: invDay(i), due_date: i.due_date, total: i.total, tax: i.tax,
      total_ex: exGst(i.total, i.tax), jobs: stockJob && stockJob.job_number ? [stockJob.job_number] : jobs, in_stock: !!i.kept_as_stock,
      paid: ps.state, paid_at: ps.at || null, on_statement: openOn ? openOn.get(i.id) || null : null, file: !!i.file_path, mime_type: i.mime_type };
  };
  /** A statement as shown: its invoices as they are now, and whether it's paid. */
  function statementView(accountUUID, st) {
    const invs = st.invoice_ids.map((id) => repo.getInvoice(id)).filter((i) => i && (i.account_uuid ?? null) === accountUUID);
    const states = paidStates(invs.map((i) => i.id));
    const rows = invs.map((i) => invRow(i, states)).sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || a.id - b.id);
    const unpaid = rows.filter((r) => r.paid !== 'paid');
    const status = !rows.length ? 'empty' : !unpaid.length ? 'paid' : unpaid.length < rows.length ? 'part' : 'unpaid';
    if (status === 'paid' && !st.paid_at) { st.paid_at = rows.map((r) => r.paid_at).filter(Boolean).sort().pop() || new Date().toISOString(); repo.setSupplierStatementPaid(accountUUID, st.id, st.paid_at); }
    if (status !== 'paid' && st.paid_at) { st.paid_at = null; repo.setSupplierStatementPaid(accountUUID, st.id, null); } // marked unpaid again
    const sum = (arr, k) => Math.round(arr.reduce((x, r) => x + (Number(r[k]) || 0), 0) * 100) / 100;
    const credits = rows.filter((r) => r.total < 0);
    return { invoices_total: sum(rows.filter((r) => r.total > 0), 'total'), credits_total: sum(credits, 'total'), credit_count: credits.length,
      id: st.id, number: st.number, reference: `STATEMENT ${st.number}`, supplier: st.supplier, date_from: st.date_from, date_to: st.date_to, unpaid_only: !!st.unpaid_only,
      created_at: st.created_at, paid_at: st.paid_at, status, invoices: rows, total: sum(rows, 'total'), total_ex: sum(rows, 'total_ex'),
      to_pay: sum(unpaid, 'total'), count: rows.length, unpaid_count: unpaid.length };
  }
  // unpaid statements each invoice is on (so it isn't put on two by mistake)
  function openStatementOf(accountUUID) {
    const m = new Map();
    for (const st of repo.listSupplierStatements(accountUUID)) {
      if (st.paid_at) continue;
      for (const id of st.invoice_ids) if (!m.has(id)) m.set(id, { id: st.id, number: st.number });
    }
    return m;
  }
  api.get('/statements', (req, res) => {
    const all = statementable(req.account);
    const states = paidStates(all.map((i) => i.id));
    const sup = new Map(); // supplier key → { name, names, count, unpaid, unpaid_total, last }
    for (const i of all) {
      const k = supplierKey(i.supplier); if (!k) continue;
      const g = sup.get(k) || { key: k, name: i.supplier, names: new Set(), count: 0, unpaid: 0, unpaid_total: 0, last: '' };
      g.names.add(i.supplier); g.count++;
      if ((states.get(i.id) || { state: 'unpaid' }).state !== 'paid' && i.total > 0) { g.unpaid++; g.unpaid_total += i.total; }
      if (invDay(i) > g.last) { g.last = invDay(i); g.name = i.supplier; } // the newest spelling
      sup.set(k, g);
    }
    res.json({
      suppliers: [...sup.values()].map((g) => ({ ...g, names: [...g.names], unpaid_total: Math.round(g.unpaid_total * 100) / 100 })).sort((a, b) => b.unpaid - a.unpaid || a.name.localeCompare(b.name)),
      statements: repo.listSupplierStatements(req.account).map((st) => { const v = statementView(req.account, st); delete v.invoices; return v; }),
    });
  });
  // a supplier's invoices to choose from: ?supplier=<key>&from=&to=&unpaid=1
  api.get('/statements/invoices', (req, res) => {
    const key = supplierKey(req.query.supplier);
    if (!key) return res.status(400).json({ error: 'Choose a supplier' });
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : null;
    const unpaidOnly = req.query.unpaid !== '0';
    const mine = statementable(req.account).filter((i) => supplierKey(i.supplier) === key);
    const states = paidStates(mine.map((i) => i.id));
    const openOn = openStatementOf(req.account);
    // a second copy of the same invoice (same file, or same number and amount): never counted twice
    const copyOf = new Map();
    for (const i of mine) { const tw = repo.twinOf(i, mine); if (tw && (tw.paid || tw.id < i.id)) copyOf.set(i.id, tw); }
    const rows = mine.filter((i) => !copyOf.has(i.id)).map((i) => invRow(i, states, openOn)).sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || a.id - b.id);
    const inRange = (r) => (!from || r.invoice_date >= from) && (!to || r.invoice_date <= to);
    const fits = (r) => (r.total > 0 && (!unpaidOnly || r.paid !== 'paid')) || (r.total < 0 && r.paid !== 'paid'); // credit notes: while not used yet
    res.json({
      invoices: rows.filter((r) => inRange(r) && fits(r)),
      // unpaid ones left out by the dates (e.g. last month's that are still owing)
      older_unpaid: rows.filter((r) => !inRange(r) && r.total > 0 && r.paid !== 'paid').length,
      older_credits: rows.filter((r) => !inRange(r) && r.total < 0 && r.paid !== 'paid').length,
    });
  });
  api.post('/statements', (req, res) => {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))].slice(0, 300);
    if (!ids.length) return res.status(400).json({ error: 'Tick at least one invoice' });
    const invs = ids.map((id) => repo.getInvoice(id)).filter((i) => i && (i.account_uuid ?? null) === req.account && i.status === 'ready' && i.total != null && i.total !== 0);
    if (invs.length !== ids.length) return res.status(400).json({ error: 'Some of those invoices can’t go on a statement (not read yet, or no amount) – reload and try again' });
    if (!invs.some((i) => i.total > 0)) return res.status(400).json({ error: 'Tick at least one invoice – credit notes are taken off invoices' });
    if (invs.some((i) => { const tw = repo.twinOf(i, invs); return tw && tw.id !== i.id; })) return res.status(400).json({ error: 'Two of those are copies of the same invoice – tick only one' });
    const keys = new Set(invs.map((i) => supplierKey(i.supplier)));
    if (keys.size !== 1) return res.status(400).json({ error: 'A statement is for one supplier – these invoices are from more than one' });
    const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const total = Math.round(invs.reduce((x, i) => x + i.total, 0) * 100) / 100;
    if (total <= 0) {
      const inv = invs.filter((i) => i.total > 0).reduce((x, i) => x + i.total, 0); const cr = -invs.filter((i) => i.total < 0).reduce((x, i) => x + i.total, 0);
      return res.status(400).json({ error: `The credit notes (${aud(cr)}) come to more than the invoices (${aud(inv)}) – untick a credit note and keep it for the next statement` });
    }
    const supplier = String(req.body?.supplier || '').trim() && supplierKey(req.body.supplier) === [...keys][0] ? String(req.body.supplier).trim().slice(0, 120) : invs[invs.length - 1].supplier;
    const id = repo.createSupplierStatement(req.account, { supplier, dateFrom: date(req.body?.from), dateTo: date(req.body?.to), unpaidOnly: req.body?.unpaid !== false, invoiceIds: invs.map((i) => i.id), total });
    res.status(201).json(statementView(req.account, repo.getSupplierStatement(req.account, id)));
  });
  api.get('/statements/:id', (req, res) => {
    const st = repo.getSupplierStatement(req.account, req.params.id);
    if (!st) return res.status(404).json({ error: 'Statement not found' });
    res.json(statementView(req.account, st));
  });
  // deleting a statement leaves its invoices as they are (paid or not)
  api.delete('/statements/:id', (req, res) => (repo.deleteSupplierStatement(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Statement not found' })));
  // the statement as a document: to print, save as PDF, or keep
  api.get('/statements/:id/document', (req, res) => {
    const st = repo.getSupplierStatement(req.account, req.params.id);
    if (!st) return res.status(404).type('html').send('Statement not found');
    const v = statementView(req.account, st);
    const set = settingsFor(req.account);
    const e = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const m = (n) => (Number(n) || 0).toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });
    const d = (x) => (x ? new Date(String(x).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
    const period = v.date_from || v.date_to ? `${v.date_from ? d(v.date_from) : 'Up'} – ${v.date_to ? d(v.date_to) : 'now'}`.replace(/^Up – /, 'Up to ') : 'All dates';
    const payee = repo.getPayee(req.account, v.supplier) || (v.invoices.length ? repo.getPayee(req.account, repo.getInvoice(v.invoices[0].id).supplier) : null);
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Statement ${v.number} – ${e(v.supplier)}</title>
<style>body{font:14px/1.45 "Segoe UI",Arial,sans-serif;color:#17312b;margin:0;background:#f4f7f6}.doc{max-width:820px;margin:20px auto;background:#fff;padding:34px 38px;border-radius:14px;box-shadow:0 4px 20px rgba(0,0,0,.06)}
h1{margin:0;font-size:26px}.top{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-bottom:22px}.muted{color:#6b8a82}table{width:100%;border-collapse:collapse;margin-top:8px}
th{text-align:left;font-size:12px;color:#6b8a82;border-bottom:2px solid #e3ece9;padding:7px 6px}td{padding:7px 6px;border-bottom:1px solid #eef3f1}.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tfoot td{font-weight:800;border-bottom:0;font-size:15px}.pay{margin-top:24px;padding:16px 18px;border:2px solid #10b981;border-radius:12px;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;align-items:center}
.pay .amt{font-size:28px;font-weight:800}.paid{color:#059669;font-weight:800}.bar{max-width:820px;margin:14px auto 0;display:flex;gap:8px}.bar button{font:inherit;font-weight:700;border:1px solid #d6e2de;background:#fff;border-radius:10px;padding:7px 14px;cursor:pointer}
@media print{body{background:#fff}.doc{box-shadow:none;margin:0;max-width:none;padding:0}.bar{display:none}}</style></head><body>
<div class="bar"><button onclick="print()">🖨 Print / save as PDF</button></div>
<div class="doc"><div class="top"><div><h1>Statement ${v.number}</h1><div class="muted">${e(period)} · made ${e(d(v.created_at))}</div></div>
<div style="text-align:right"><div class="muted">Supplier</div><div style="font-size:17px;font-weight:800">${e(v.supplier)}</div>${set.business_name || set.pay_account_name ? `<div class="muted" style="margin-top:6px">From ${e(set.business_name || set.pay_account_name)}</div>` : ''}</div></div>
<table><thead><tr><th>Date</th><th>Invoice</th><th>Job</th><th class="n">Ex GST</th><th class="n">GST</th><th class="n">Inc GST</th><th>Paid</th></tr></thead><tbody>
${v.invoices.map((r) => `<tr><td>${e(d(r.invoice_date))}</td><td>${e(r.invoice_number || '–')}</td><td>${r.total < 0 ? 'Credit note' : r.jobs.length ? '#' + r.jobs.map(e).join(', #') : r.in_stock ? 'Stock' : '–'}</td>
<td class="n">${m(r.total_ex)}</td><td class="n">${m(r.total - r.total_ex)}</td><td class="n">${m(r.total)}</td><td>${r.paid === 'paid' ? `<span class="paid">✓${r.total < 0 ? ' used' : ''}</span>` : ''}</td></tr>`).join('')}</tbody>
<tfoot>${v.credit_count ? `<tr><td colspan="5" style="font-weight:600">Invoices</td><td class="n" style="font-weight:600">${m(v.invoices_total)}</td><td></td></tr>
<tr><td colspan="5" style="font-weight:600">Less ${v.credit_count} credit note${v.credit_count === 1 ? '' : 's'}</td><td class="n" style="font-weight:600">${m(v.credits_total)}</td><td></td></tr>` : ''}<tr><td colspan="3">${v.count - v.credit_count} invoice${v.count - v.credit_count === 1 ? '' : 's'}${v.credit_count ? ` less ${v.credit_count} credit note${v.credit_count === 1 ? '' : 's'}` : ''}</td><td class="n">${m(v.total_ex)}</td><td class="n">${m(v.total - v.total_ex)}</td><td class="n">${m(v.total)}</td><td></td></tr></tfoot></table>
<div class="pay"><div><div class="muted">${v.status === 'paid' ? 'Paid' : 'Amount to pay'}</div><div class="amt">${m(v.status === 'paid' ? v.total : v.to_pay)}</div>${v.status === 'part' ? `<div class="muted">${m(v.total - v.to_pay)} of ${m(v.total)} paid already</div>` : ''}</div>
<div>${v.status === 'paid' ? `<div class="paid">✓ Paid ${e(d(v.paid_at))}</div>` : ''}${payee ? `<div><span class="muted">To</span> <b>${e(payee.account_name || v.supplier)}</b></div><div><span class="muted">BSB</span> <b>${e(payee.bsb)}</b> <span class="muted">Account</span> <b>${e(payee.account_number)}</b></div>` : ''}
<div><span class="muted">Reference</span> <b>${e(v.reference)}</b></div></div></div></div></body></html>`);
  });

  // ---------- Statement check: price lists, rules, checks ----------
  const pdfOrPhoto = (f) => isSupported(f.originalname, guessMime(f.originalname, f.mimetype));
  api.get('/checks', (req, res) => res.json({
    checks: repo.listChecks(req.account), rules: repo.listRules(req.account),
    priceLists: repo.listPriceLists(req.account).map((p) => ({ id: p.id, supplier: p.supplier, name: p.name, created_at: p.created_at, mime_type: p.mime_type })),
    available: !!checker,
  }));
  // The Prices & rules page: price lists (with how many invoices were checked against each) and the rules.
  api.get('/prices', (req, res) => {
    const counts = new Map(repo.db.prepare(`SELECT json_extract(price_check, '$.price_list.id') AS pl, COUNT(*) AS n,
        SUM(CASE WHEN json_extract(price_check, '$.verdict') IN ('problem', 'check') THEN 1 ELSE 0 END) AS flagged
      FROM invoices WHERE account_uuid IS ? AND price_check_status = 'done' GROUP BY pl`).all(req.account).map((r) => [Number(r.pl), r]));
    res.json({
      available: !!checker,
      priceLists: repo.listPriceLists(req.account).map((p) => ({ id: p.id, supplier: p.supplier, name: p.name, created_at: p.created_at, mime_type: p.mime_type,
        checked: (counts.get(p.id) || {}).n || 0, flagged: (counts.get(p.id) || {}).flagged || 0 })),
      rules: repo.listRules(req.account),
    });
  });
  // Price history: what each item has cost on a supplier's invoices.
  api.get('/price-history', (req, res) => {
    const supplier = String(req.query.supplier || '').trim().slice(0, 200);
    if (!supplier) return res.json({ suppliers: repo.priceSuppliers(req.account) });
    res.json(repo.priceHistory(req.account, supplier));
  });
  api.post('/rules', (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: 'Write the rule first' });
    res.status(201).json(repo.addRule(req.account, text, { kind: req.body?.kind === 'once' ? 'once' : 'always', target: req.body?.target || null,
      supplier: req.body?.supplier || null }));
  });
  api.patch('/rules/:id', (req, res) => {
    const b = req.body || {};
    const text = b.text === undefined ? undefined : String(b.text).trim().slice(0, 2000);
    if (text === '') return res.status(400).json({ error: 'A rule can\u2019t be empty' });
    const r = repo.updateRule(req.account, req.params.id, { text, active: typeof b.active === 'boolean' ? b.active : undefined });
    return r ? res.json(r) : res.status(404).json({ error: 'Not found' });
  });
  api.delete('/rules/:id', (req, res) => (repo.deleteRule(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));

  api.post('/price-lists', upload.single('file'), (req, res) => {
    const supplier = String(req.body?.supplier || '').trim().slice(0, 120);
    if (!supplier) return res.status(400).json({ error: 'Which supplier is this price list for?' });
    if (!req.file || !pdfOrPhoto(req.file)) return res.status(400).json({ error: 'Choose the price list (PDF or photo)' });
    const p = repo.addPriceList(req.account, { supplier, name: req.file.originalname, mimeType: guessMime(req.file.originalname, req.file.mimetype),
      filePath: saveFile(path.join(folderFor(req.account), 'price-lists'), req.file.originalname, req.file.buffer) });
    // check this supplier's unpaid invoices that haven't been checked yet (newest first)
    let queued = 0;
    if (checker) {
      const unchecked = repo.db.prepare(`SELECT * FROM invoices WHERE account_uuid IS ? AND status = 'ready' AND (price_check_status IS NULL OR price_check_status = 'none')
          AND EXISTS (SELECT 1 FROM items WHERE items.invoice_id = invoices.id AND items.paid = 0) ORDER BY COALESCE(invoice_date, created_at) DESC LIMIT 200`).all(req.account)
        .filter((i) => { const pl = repo.priceListFor(req.account, i.supplier); return pl && pl.id === p.id; });
      queued = priceCheckUnchecked(req.account, unchecked);
    }
    res.status(201).json({ id: p.id, queued });
  });
  api.get('/price-lists/:id/file', (req, res) => {
    const p = repo.getPriceList(req.account, req.params.id);
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.type(p.mime_type || 'application/pdf').set('Content-Disposition', `inline; filename="${safeName(p.name)}"`).sendFile(path.join(repo.filesDir, p.file_path));
  });
  api.delete('/price-lists/:id', (req, res) => (repo.deletePriceList(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));

  // Start a check: upload the statement (optionally only invoices dated from / to, and notes for this check).
  api.post('/checks', upload.single('statement'), (req, res) => {
    if (!checker) return res.status(500).json({ error: 'Statement checks aren\u2019t set up on the server (ANTHROPIC_API_KEY).' });
    if (!req.file || !pdfOrPhoto(req.file)) return res.status(400).json({ error: 'Choose the statement (PDF or photo)' });
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const c = repo.createCheck(req.account, {
      fileName: req.file.originalname, mimeType: guessMime(req.file.originalname, req.file.mimetype),
      filePath: saveFile(path.join(folderFor(req.account), 'statements'), req.file.originalname, req.file.buffer),
      dateFrom: day(req.body?.date_from), dateTo: day(req.body?.date_to), instructions: String(req.body?.instructions || '').trim().slice(0, 4000) || null,
    });
    runCheck(req.account, c.id).catch(() => {});
    res.status(201).json({ id: c.id });
  });
  api.get('/checks/:id', (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    // Job numbers known to Job Costs, so any job mentioned in the report can be a link.
    const jobs = Object.fromEntries(repo.listJobs(req.account).map((j) => [String(j.job_number), j.job_uuid]));
    // a pattern the check suggested as a rule: already saved?
    if (c.result && c.result.suggested_rule) c.result.rule_saved = repo.listRules(req.account).some((r) => r.text === c.result.suggested_rule);
    // Paid can change after the check ran: show it as it is now.
    for (const m of c.matched || []) if (m.invoice) {
      m.invoice.paid = repo.itemsOf(m.invoice.id).every((x) => x.paid) && repo.itemsOf(m.invoice.id).length > 0;
      m.invoice.due_date = (repo.getInvoice(m.invoice.id) || {}).due_date || null;
    }
    // Is everything on the statement paid? What's left, and what's overdue (as of today)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: settingsFor(req.account).timezone || 'Australia/Melbourne' });
    // the dates asked for (if any): the rest of the statement is shown at the bottom
    const inRange = (m) => (!c.date_from || !m.date || m.date >= c.date_from) && (!c.date_to || !m.date || m.date <= c.date_to);
    const bills = (c.matched || []).filter((m) => m.type !== 'payment' && m.type !== 'credit' && Number(m.amount) > 0 && inRange(m));
    const cents = (n) => Math.round(Number(n || 0) * 100);
    const left = bills.filter((m) => m.invoice && !m.invoice.paid).map((m) => {
      const due = m.invoice.due_date;
      const days = due && due < today ? Math.round((Date.parse(today) - Date.parse(due)) / 864e5) : 0;
      return { reference: m.reference, amount: Number(m.amount), due_date: due, overdue_days: days, invoice_id: m.invoice.id, jobs: (m.jobs || []).map((j) => j.job_number) };
    }).sort((a, b) => b.overdue_days - a.overdue_days || String(a.due_date || '9').localeCompare(String(b.due_date || '9')));
    const missing = bills.filter((m) => !m.invoice);
    const sum = (arr) => arr.reduce((t, x) => t + cents(x.amount), 0) / 100;
    const payStatus = {
      invoices: bills.length,
      paid: { count: bills.filter((m) => m.invoice && m.invoice.paid).length, amount: sum(bills.filter((m) => m.invoice && m.invoice.paid)) },
      unpaid: left, unpaid_total: sum(left),
      overdue: { count: left.filter((x) => x.overdue_days > 0).length, amount: sum(left.filter((x) => x.overdue_days > 0)) },
      not_in_job_costs: { count: missing.length, amount: sum(missing), references: missing.map((m) => m.reference) },
      statement_total_due: c.statement && c.statement.total_due != null ? Number(c.statement.total_due) : null,
      today,
    };
    res.json({ ...c, file_path: undefined, jobs, payStatus, server_now: new Date().toISOString() });
  });
  // ---------- Has the customer paid us? This job and every split part (#208364A, #208364B…), from ServiceM8 ----------
  const custPayCache = new Map(); // job uuid → { at, value }
  const partsProbed = new Map(); // main job number → { at, numbers }
  /** Why customer payments can't be read: is Job Costs asking for it, and what did the last approval allow? */
  function permissionInfo(accountUUID) {
    const st = settingsFor(accountUUID);
    return { asking: /\bread_job_payments\b/.test(config.servicem8Scopes), approved_at: st.granted_at || null,
      approved_payments: st.granted_scopes ? /\bread_job_payments\b/.test(st.granted_scopes) : null };
  }
  async function customerPayments(accountUUID, job, { fresh = false } = {}) {
    const token = await accessTokenFor(accountUUID, eventTokens.get(accountUUID ?? null)).catch(() => null);
    if (!token) return { status: 'no_access', parts: [], no_access: true, approve_url: `${config.publicUrl}/servicem8/activate`, permission: permissionInfo(accountUUID) };
    const main = String(job.job_number || '');
    const family = [{ job_number: main, job_uuid: job.job_uuid }];
    // the split parts: the ones known here, and ServiceM8 asked for the next letters until one doesn't exist
    const known = new Set(repo.splitParts(accountUUID, main));
    let probed = partsProbed.get(main);
    if (!probed || fresh || Date.now() - probed.at > 10 * 60 * 1000) {
      const found = [];
      for (const letter of 'ABCDEFGHIJ') {
        const n = main + letter;
        let uuid = repo.findJobByNumber(accountUUID, n);
        if (!uuid) {
          uuid = await findJobByNumberImpl(n, token).catch(() => null);
          if (uuid) repo.ensureJob({ jobUUID: uuid, accountUUID, jobNumber: n });
        }
        if (!uuid) break;
        found.push(n);
      }
      probed = { at: Date.now(), numbers: found };
      partsProbed.set(main, probed);
    }
    for (const n of [...known, ...probed.numbers]) {
      if (family.some((f) => f.job_number === n)) continue;
      const uuid = repo.findJobByNumber(accountUUID, n);
      if (uuid) family.push({ job_number: n, job_uuid: uuid });
    }
    const parts = [];
    let noAccess = false;
    for (const f of family) {
      const hit = custPayCache.get(f.job_uuid);
      let v = !fresh && hit && Date.now() - hit.at < 5 * 60 * 1000 ? hit.value : null;
      if (!v) {
        try { v = await jobPaymentsImpl(f.job_uuid, token); if (v.status !== 'no_access') custPayCache.set(f.job_uuid, { at: Date.now(), value: v }); }
        catch (e) { v = { status: 'unknown', note: String(e.message).slice(0, 120) }; }
      }
      if (v.status === 'no_access') noAccess = true;
      parts.push({ ...f, ...v });
    }
    const r2 = (x) => Math.round(x * 100) / 100;
    const counted = parts.filter((p) => p.status !== 'no_access' && p.status !== 'unknown');
    const invoiced = r2(counted.reduce((s, p) => s + (p.invoiced || 0), 0));
    const paid = r2(counted.reduce((s, p) => s + (p.paid || 0), 0));
    const owing = r2(counted.reduce((s, p) => s + (p.owing || 0), 0));
    const status = noAccess && !counted.length ? 'no_access'
      : !counted.length ? 'unknown'
      : invoiced <= 0.004 ? (paid > 0.004 ? 'part' : 'not_invoiced')
      : owing <= 0.01 ? 'paid' : paid > 0.004 ? 'part' : 'unpaid';
    const note = (parts.find((p) => p.note) || {}).note || null;
    if (!counted.length) console.error(`Customer payments for #${main}: ${noAccess ? 'no permission (read_job_payments)' : note || 'unknown'}`);
    return { status, invoiced, paid, owing, parts, no_access: noAccess, note, approve_url: `${config.publicUrl}/servicem8/activate`, ...(noAccess ? { permission: permissionInfo(accountUUID) } : {}) };
  }
  api.get('/job/customer-payments', async (req, res) => {
    if (!req.job) return res.status(400).json({ error: 'Open Job Costs from a job to see this.' });
    if (repo.isStockJob(req.job.job_uuid)) return res.json({ status: 'stock', parts: [] });
    res.json(await customerPayments(req.account, req.job, { fresh: req.query.fresh === '1' }));
  });

  // Have the customers paid us for the jobs on this statement? (from ServiceM8: what each job was invoiced and what was paid)
  const clientPayCache = new Map(); // job → { at, value }
  api.get('/checks/:id/clients', async (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const inRange = (m) => (!c.date_from || !m.date || m.date >= c.date_from) && (!c.date_to || !m.date || m.date <= c.date_to);
    const nums = [...new Set((c.matched || []).filter(inRange).flatMap((m) => (m.jobs || []).filter((j) => !j.suggested).map((j) => String(j.job_number))))].slice(0, 40);
    const token = await accessTokenFor(req.account, eventTokens.get(req.account ?? null)).catch(() => null);
    const jobs = [];
    let noAccess = !token;
    for (const n of nums) {
      const uuid = repo.findJobByNumber(req.account, n);
      const job = uuid && repo.getJob(uuid);
      if (!job) { jobs.push({ job_number: n, status: 'unknown' }); continue; }
      const hit = clientPayCache.get(job.job_uuid);
      let v = hit && Date.now() - hit.at < 10 * 60 * 1000 ? hit.value : null;
      if (!v && token) {
        try { v = await jobPaymentsImpl(job.job_uuid, token); if (v.status !== 'no_access') clientPayCache.set(job.job_uuid, { at: Date.now(), value: v }); }
        catch (e) { v = { status: 'unknown', note: String(e.message).slice(0, 120) }; }
      }
      if (!v || v.status === 'no_access') { noAccess = true; v = { status: 'unknown' }; }
      jobs.push({ job_number: n, job_uuid: job.job_uuid, client: job.client_name || job.job_title || null, ...v });
    }
    const owing = jobs.filter((j) => j.status === 'part' || j.status === 'unpaid');
    res.json({ jobs, owing_total: Math.round(owing.reduce((s, j) => s + (j.owing || 0), 0) * 100) / 100, owing_count: owing.length,
      all_paid: jobs.length > 0 && jobs.every((j) => j.status === 'paid'), no_access: noAccess && jobs.some((j) => j.status === 'unknown'),
      approve_url: `${config.publicUrl}/servicem8/activate` });
  });
  // Each job on this statement: its costs (paid or not, which are on this statement), the total,
  // and what the customer was invoiced / has paid in ServiceM8 (the job and every split part).
  api.get('/checks/:id/jobs', async (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const r2 = (x) => Math.round(x * 100) / 100;
    const inRange = (m) => (!c.date_from || !m.date || m.date >= c.date_from) && (!c.date_to || !m.date || m.date <= c.date_to);
    const matched = (c.matched || []).filter(inRange);
    // statement invoices by job (a split part's go to its main job)
    const byMain = new Map();
    for (const m of matched) {
      for (const j of (m.jobs || []).filter((x) => !x.suggested)) {
        const main = mainJobNumber(String(j.job_number)) || String(j.job_number);
        if (!byMain.has(main)) byMain.set(main, []);
        byMain.get(main).push({ reference: m.reference, amount: Number(m.amount) || 0, invoice_id: m.invoice ? m.invoice.id : null });
      }
    }
    const jobs = [];
    for (const [main, stmt] of [...byMain].slice(0, 40)) {
      const uuid = repo.findJobByNumber(req.account, main) || repo.findJobByNumber(req.account, (matched.find((m) => (m.jobs || []).some((j) => (mainJobNumber(String(j.job_number)) || String(j.job_number)) === main))?.jobs || [])[0]?.job_number);
      const job = uuid && repo.getJob(uuid);
      if (!job) { jobs.push({ job_number: main, missing: true, statement: stmt }); continue; }
      const sum = repo.getJobSummary(job.job_uuid);
      const onStatement = new Set(stmt.map((x) => x.invoice_id).filter(Boolean));
      const costs = (sum.invoices || []).filter((i) => i.status === 'ready' && !i.duplicate_of).map((i) => ({
        invoice_id: i.id, supplier: i.supplier || i.file_name || 'Invoice', invoice_number: i.invoice_number || null, invoice_date: i.invoice_date || null,
        cost: r2(i.job_total || 0), paid: i.payment_state, outstanding: r2(i.outstanding || 0), on_statement: onStatement.has(i.id),
      }));
      const customer = await customerPayments(req.account, job).catch(() => ({ status: 'unknown', parts: [] }));
      const otherUnpaid = costs.filter((x) => !x.on_statement && x.paid !== 'paid');
      const stmtUnpaid = costs.filter((x) => x.on_statement && x.paid !== 'paid');
      jobs.push({
        job_number: job.job_number, job_uuid: job.job_uuid, client: job.client_name || null, address: job.job_title || null, stock: !!sum.stock,
        costs, cost_total: r2(costs.reduce((t, x) => t + x.cost, 0)), cost_unpaid: r2(costs.reduce((t, x) => t + (x.paid === 'paid' ? 0 : x.outstanding), 0)),
        statement: stmt, customer,
        other_unpaid: otherUnpaid.length, statement_unpaid: stmtUnpaid.length,
        // the good case: the customer has paid everything, and every other bill on the job is paid (only this statement's are left)
        all_clear: customer.status === 'paid' && !otherUnpaid.length,
      });
    }
    jobs.sort((a, b) => (a.missing ? 1 : 0) - (b.missing ? 1 : 0) || (a.all_clear ? 1 : 0) - (b.all_clear ? 1 : 0) || String(b.job_number).localeCompare(String(a.job_number)));
    const real = jobs.filter((j) => !j.missing && !j.stock);
    res.json({ jobs, clear_count: real.filter((j) => j.all_clear).length, count: real.length,
      no_access: real.some((j) => j.customer && j.customer.no_access), permission: permissionInfo(req.account), approve_url: `${config.publicUrl}/servicem8/activate` });
  });
  api.get('/checks/:id/file', (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    res.type(c.mime_type || 'application/pdf').sendFile(path.join(repo.filesDir, c.file_path));
  });
  // Run again (e.g. after adding a rule or a newer price list). The statement isn't read again.
  // ▶ Run all waiting: every "not run yet" statement, one after another
  api.post('/checks/run-waiting', (req, res) => {
    if (!checker) return res.status(500).json({ error: 'Statement checks aren\u2019t set up on the server (ANTHROPIC_API_KEY).' });
    const waiting = repo.listChecks(req.account).filter((c) => c.status === 'waiting');
    for (const c of waiting) {
      repo.updateCheck(c.id, { status: 'reading', error: null, attempts: 0 });
      statementQueue = statementQueue.then(() => runCheck(req.account, c.id)).catch((e) => console.error(`Statement check ${c.id}: ${e.message}`));
    }
    res.json({ ok: true, started: waiting.length });
  });
  api.post('/checks/:id/rerun', (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    const lastMove = Date.parse(c.progress_at || c.started_at || c.created_at) || 0;
    if (['reading', 'checking'].includes(c.status) && Date.now() - lastMove < 12 * 60 * 1000) return res.status(409).json({ error: 'This check is still running' });
    const b = req.body || {};
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const set = {};
    if (b.date_from !== undefined) set.date_from = day(b.date_from);
    if (b.date_to !== undefined) set.date_to = day(b.date_to);
    if (b.instructions !== undefined) set.instructions = String(b.instructions || '').trim().slice(0, 4000) || null;
    if (!checker) return res.status(500).json({ error: 'Statement checks aren\u2019t set up on the server (ANTHROPIC_API_KEY).' });
    repo.updateCheck(c.id, { ...set, status: c.statement ? 'checking' : 'reading', error: null, attempts: 0 });
    runCheck(req.account, c.id).catch(() => {});
    res.json({ ok: true });
  });
  // Stop a running check: it goes back to "not run yet" and keeps its statement.
  api.post('/checks/:id/stop', (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (!['reading', 'checking'].includes(c.status)) return res.json({ ok: true });
    stopRequested.add(c.id);
    // saved straight away, so it holds even if the app restarts; the running work notices at its next step
    repo.updateCheck(c.id, { status: 'waiting', progress: null, attempts: 0 });
    res.json({ ok: true });
  });
  api.delete('/checks/:id', (req, res) => (repo.deleteCheck(req.account, req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' })));
  // Mark the invoices of a check paid: { references: [...] } (or all the ones found in Job Costs).
  api.post('/checks/:id/resolve', (req, res) => {
    const ref = String(req.body?.reference || '');
    const ok = repo.resolveCheckFlag(req.account, req.params.id, ref, { resolved: req.body?.resolved !== false, note: String(req.body?.note || '').trim().slice(0, 500) || null });
    return ok ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
  });
  api.post('/checks/:id/mark-paid', (req, res) => {
    const c = repo.getCheck(req.account, req.params.id);
    if (!c || !c.matched) return res.status(404).json({ error: 'Not found' });
    const want = Array.isArray(req.body?.references) ? new Set(req.body.references.map(String)) : null;
    let n = 0;
    const done = new Set();
    for (const m of c.matched) {
      if (!m.invoice || m.type === 'credit' || done.has(m.invoice.id) || (want && !want.has(String(m.reference)))) continue;
      done.add(m.invoice.id);
      const inv = repo.getInvoice(m.invoice.id);
      if (!inv || (inv.account_uuid ?? null) !== req.account) continue;
      const t = repo.twinOf(inv); if (t && t.paid) continue; // a copy of a bill that's already paid
      repo.setInvoicePaid(inv.id, true);
      n++;
    }
    res.json({ ok: true, updated: n });
  });

  // Reports across all jobs of the business.
  api.get('/report', (req, res) => {
    const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    res.json(repo.getReport(req.account, { from: date(req.query.from), to: date(req.query.to) }));
  });

  app.use('/api', api);

  // For the add-on's owner only (ADMIN_KEY): what each business used and roughly cost, to set prices and limits.
  app.get('/admin/usage', (req, res) => {
    if (!config.adminKey || String(req.query.key || '') !== config.adminKey) return res.status(404).type('text').send('Not found');
    const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const kinds = ['invoice_read', 'price_check', 'statement_read', 'statement_check'];
    const rows = [];
    for (const a of repo.db.prepare('SELECT account_key FROM accounts ORDER BY account_key').all()) {
      const acc = a.account_key === '' ? null : a.account_key;
      const st = repo.getSettings(acc);
      for (const m of repo.listUsage(acc, 3)) {
        rows.push(`<tr><td>${esc(st.business_name || a.account_key || '(test)')}</td><td>${esc(m.month)}</td>${kinds.map((k) => `<td style="text-align:right">${(m.kinds[k] || {}).count || 0}</td>`).join('')}
          <td style="text-align:right"><b>$${m.cost.toFixed(2)}</b></td><td style="text-align:right">${(m.kinds.invoice_read || {}).count ? '$' + (((m.kinds.invoice_read || {}).cost || 0) / m.kinds.invoice_read.count).toFixed(3) : ''}</td></tr>`);
      }
    }
    res.set('Cache-Control', 'no-store').type('html').send(htmlPage('Job Costs usage', `<h2 style="margin-top:0">Usage by business</h2>
      <p style="color:#6b8a82">Claude requests per month and the estimated cost in USD (from the token counts and CLAUDE_PRICE_* rates).</p>
      <table style="border-collapse:collapse;font-size:13px" cellpadding="6"><tr style="text-align:left"><th>Business</th><th>Month</th><th>Invoices read</th><th>Price checks</th><th>Statements read</th><th>Statement checks</th><th>Est. cost</th><th>Per invoice read</th></tr>
      ${rows.join('') || '<tr><td colspan="8">Nothing yet.</td></tr>'}</table>`).replace('max-width:460px', 'max-width:980px'));
  });

  // Opened in a browser by mistake: explain instead of "Cannot GET".
  app.get('/inbound/email', (req, res) => {
    res.type('text').send('This is the address Postmark sends invoice emails to. Paste it (with ?key=...) into Postmark\'s inbound webhook setting - it is not a page to open in a browser.');
  });

  // ---------- Incoming email (Postmark webhook, or the mailbox the app checks) ----------

  /**
   * File an email's invoices for the business it was sent to. The address's code says
   * which business; with no code (a mailbox the app checks), it's the only business.
   */
  // chosen: brought in on purpose (ticked in "Import from Outlook") – kept in the Inbox whatever it reads as
  // originJobUUID: imported from a job's own Job Costs – the invoices go straight onto that job once read
  function processMail(mail, { fallbackToOnlyAccount = false, accountUUID, source = 'email', chosen = false, originJobUUID = null } = {}) {
    let accounts = accountUUID !== undefined ? [{ accountUUID }] : [...new Map(codesFromAddresses(mail.recipients || []).map((c) => repo.accountByInboxCode(c)).filter(Boolean)
      .map((a) => [a.accountUUID ?? '', a])).values()];
    if (!accounts.length && fallbackToOnlyAccount) {
      const only = repo.defaultAccount();
      if (only) accounts = [only];
    }
    if (!accounts.length) return { matched: 0, created: 0 };

    const pdfs = mail.attachments.filter((a) => guessMime(a.name, a.contentType) === 'application/pdf');
    let files;
    if (pdfs.length) files = pdfs;
    else {
      // No PDFs: use real photos (skip small logos / signature images), else unsupported files so the user sees them.
      files = mail.attachments.filter((a) => {
        const m = guessMime(a.name, a.contentType);
        if (m.startsWith('image/')) return a.buffer.length >= 20 * 1024;
        return !m.startsWith('text/');
      });
    }
    const body = mail.text || (mail.html ? htmlToText(mail.html) : '');
    if (!files.length && body.trim().length > 80) {
      files = [{ name: `${safeName(mail.subject || 'email').slice(0, 60)}.txt`, contentType: 'text/plain', buffer: Buffer.from(body, 'utf8') }];
    }

    let created = 0;
    const ids = [];
    for (const acc of accounts) {
      for (const f of files) {
        const inv = addInvoiceFile({
          accountUUID: acc.accountUUID, source, name: f.name, contentType: f.contentType, buffer: f.buffer,
          emailFrom: mail.from, emailSubject: mail.subject, emailText: body, emailMessageId: mail.messageId || null, chosen, originJobUUID,
        });
        ids.push(inv.id);
        created++;
      }
    }
    return { matched: accounts.length, created, ids };
  }
  app.locals.processMail = processMail;

  // ---------- Outlook (Microsoft 365) ----------
  const msApp = () => ({ clientId: config.msClientId, clientSecret: config.msClientSecret, tenant: config.msTenantId });
  const outlookRedirect = () => `${config.publicUrl}/outlook/callback`;
  let outlookRunning = null; // one check at a time, so an email is never picked up twice
  // { scheduled: true }: the automatic check, only for businesses in their checking hours ("Check now" checks any time)
  app.locals.checkOutlook = ({ scheduled = false } = {}) => {
    if (!outlookRunning) {
      outlookRunning = outlook.checkOutlook({
        repo, config, api: outlookApi, only: scheduled ? (acc) => outlook.inCheckingHours(hoursOf(acc === '' ? null : acc)) : null,
        onMail: (mail, account) => processMail(mail, { accountUUID: account || null, source: 'outlook' }),
      }).finally(() => { outlookRunning = null; });
    }
    return outlookRunning;
  };

  // "Connect Outlook" (opened from the card): sign in to Microsoft and allow reading mail.
  app.get('/outlook/connect', (req, res) => {
    const sess = sessionFrom(req.query.t);
    if (!sess) return res.status(401).type('html').send(htmlPage('Job Costs', '<h2>Session expired</h2><p>Open Job Costs from ServiceM8 and try again.</p>'));
    const job = sess.job || { account_uuid: sess.account };
    if (!config.msClientId || !config.msClientSecret) {
      return res.status(500).type('html').send(htmlPage('Job Costs', '<h2>Almost there</h2><p>Set <b>MS_CLIENT_ID</b>, <b>MS_CLIENT_SECRET</b> and <b>MS_TENANT_ID</b> in Render (see the README), then try again.</p>'));
    }
    // Always asks to read and file (mark paid invoice emails read, move them to Paid) – every connect link, so
    // reconnecting from anywhere never takes filing away. ?write=0 asks to read only.
    const write = req.query.write !== '0';
    const state = jwt.sign({ purpose: 'outlook', account: job.account_uuid ?? null, write }, config.sessionSecret, { expiresIn: '15m' });
    res.redirect(outlookApi.authorizeUrl({ clientId: config.msClientId, tenant: config.msTenantId, redirectUri: outlookRedirect(), state, write }));
  });
  app.get('/outlook/callback', async (req, res) => {
    let st;
    try {
      st = jwt.verify(String(req.query.state || ''), config.sessionSecret);
      if (st.purpose !== 'outlook') throw new Error('bad state');
    } catch {
      return res.status(400).type('html').send(htmlPage('Job Costs', '<h2>That link has expired</h2><p>Click <b>Connect Outlook</b> in Job Costs again.</p>'));
    }
    if (req.query.error || !req.query.code) {
      return res.status(400).type('html').send(htmlPage('Job Costs', `<h2>Outlook not connected</h2><p>Microsoft said: ${String(req.query.error_description || req.query.error || 'no approval code').replace(/</g, '&lt;')}</p>`));
    }
    try {
      const tokens = await outlookApi.exchangeCode(msApp(), { code: String(req.query.code), redirectUri: outlookRedirect(), write: !!st.write });
      const me = await outlookApi.fetchMe(tokens.accessToken);
      repo.removeOutlook(st.account);
      repo.saveOutlook(st.account, { ...tokens, email: me.email, name: me.name, connectedAt: new Date().toISOString(), canWrite: !!st.write });
      app.locals.checkOutlook().catch(() => {});
      res.type('html').send(htmlPage('Outlook connected', `<div style="font-size:40px">✅</div><h2 style="margin:6px 0">Outlook is connected</h2>
        <p>Job Costs now checks <b>${String(me.email || 'your inbox').replace(/</g, '&lt;')}</b> every couple of minutes, keeps the invoices and ignores everything else. ${st.write
          ? 'When you pay an invoice with Job Costs, it marks that invoice\u2019s email as read and moves it to your Paid folder. It never deletes emails.'
          : 'It only reads – it never changes or deletes your emails.'}</p>
        <p>New invoices show up in the Job Costs <b>Inbox</b> with a suggested job (or stock), waiting for your OK.</p><p style="color:#6b8a82">You can close this page.</p>`));
    } catch (e) {
      console.error(`Outlook connect failed: ${e.message}`);
      res.status(502).type('html').send(htmlPage('Job Costs', `<h2>Couldn't connect Outlook</h2><p>${String(e.message).replace(/</g, '&lt;')}</p><p>Check MS_CLIENT_ID, MS_CLIENT_SECRET and MS_TENANT_ID in Render, then try again.</p>`));
    }
  });

  // Postmark (or SendGrid / Mailgun) webhook.
  app.post('/inbound/email',
    (req, res, next) => {
      const key = req.query.key || '';
      const ok = config.inboundSecret && key.length === config.inboundSecret.length &&
        crypto.timingSafeEqual(Buffer.from(String(key)), Buffer.from(config.inboundSecret));
      if (!ok) return res.status(403).json({ error: 'Forbidden' });
      next();
    },
    express.json({ limit: '60mb' }),
    upload.any(),
    (req, res) => {
      const r = processMail(parseInboundEmail(req));
      res.json({ ok: true, ...r });
    });

  // PDF.js, for drawing invoice PDFs in the preview (browsers won't show PDFs inside ServiceM8's window).
  app.use('/vendor/pdfjs', express.static(path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'build'), {
    index: false, maxAge: '7d',
    setHeaders: (res, file) => { if (file.endsWith('.mjs')) res.type('text/javascript'); },
  }));
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
  app.get('/', (req, res) => res.type('text').send('Job Costs add-on for ServiceM8 is running.'));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Files must be under ${MAX_FILE_MB} MB` : err.message });
    }
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}

module.exports = { createApp };
