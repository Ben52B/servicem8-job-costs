/* 💳 Pay: the confirm box (every detail, the bank-detail check against the invoice), then the bank file to upload.
 * Used by the job card, Bills and Statements: openPay([invoice ids], { onDone, statement: { id, number, reference } })
 * With a statement: one payment for all its invoices (one amount, the statement's reference). */
(function () {
  const css = `
  .pay-bg { position: fixed; inset: 0; background: rgba(15, 30, 26, .5); display: flex; align-items: flex-start; justify-content: center; padding: 24px 12px; z-index: 80; overflow-y: auto; }
  .pay { background: #fff; border-radius: 18px; width: min(620px, 100%); padding: 18px 18px 16px; box-shadow: 0 20px 60px rgba(0,0,0,.3); font-size: 14px; }
  .pay h3 { margin: 0 0 4px; font-size: 18px; } .pay .muted { color: #6b8a82; }
  .pay .p-row { border: 1px solid #e3ece9; border-radius: 14px; padding: 12px; margin-top: 10px; }
  .pay .p-row.blocked { border-color: #f5c2c0; background: #fff7f7; }
  .pay .p-top { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; } .pay .p-amt { font-size: 20px; font-weight: 800; white-space: nowrap; }
  .pay dl { display: grid; grid-template-columns: 110px 1fr; gap: 3px 10px; margin: 8px 0 0; } .pay dt { color: #6b8a82; } .pay dd { margin: 0; font-weight: 600; word-break: break-word; }
  .pay .ok { color: #0f7a4f; font-weight: 700; } .pay .warn { color: #92400e; } .pay .bad { color: #b42318; font-weight: 700; }
  .pay .p-check { margin-top: 8px; padding: 7px 9px; border-radius: 10px; font-size: 13px; }
  .pay .p-check.ok { background: #e8f8ef; } .pay .p-check.warn { background: #fef3c7; } .pay .p-check.bad { background: #fde8e8; }
  .pay .p-form { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; } .pay .p-form input { font: inherit; border: 1px solid #d6e2de; border-radius: 9px; padding: 7px 8px; min-width: 0; }
  .pay .p-form .full { grid-column: 1 / -1; }
  .pay .p-foot { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 14px; padding-top: 12px; border-top: 1px solid #e3ece9; }
  .pay .p-foot .sp { flex: 1; }
  .pay button, .pay .pbtn { font: inherit; font-weight: 700; border: 1px solid #d6e2de; background: #fff; border-radius: 10px; padding: 8px 14px; cursor: pointer; color: inherit; text-decoration: none; display: inline-block; white-space: normal; text-align: left; max-width: 100%; }
  .pay .go { background: #10b981; border-color: #10b981; color: #fff; } .pay .go:disabled { opacity: .5; cursor: default; }
  .pay .cp { display: flex; gap: 8px; align-items: center; } .pay .cp span { flex: 1; min-width: 0; }
  .pay .cpb { padding: 3px 10px; font-size: 12px; border-radius: 8px; flex: none; } .pay .cpb.done { background: #e8f8ef; border-color: #a7e3c4; }
  .pay .p-row.paid { border-color: #a7e3c4; background: #f3fbf7; }
  .pay .fold { margin-top: 8px; font-size: 13px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .pay .fold b { word-break: break-word; }
  .fb-bg { position: fixed; inset: 0; background: rgba(15, 30, 26, .45); display: flex; align-items: flex-start; justify-content: center; padding: 40px 12px; z-index: 90; overflow-y: auto; }
  .fb { background: #fff; border-radius: 16px; width: min(460px, 100%); padding: 16px; box-shadow: 0 20px 60px rgba(0,0,0,.3); font-size: 14px; }
  .fb h4 { margin: 0 0 4px; font-size: 16px; } .fb .crumb { color: #6b8a82; font-size: 12.5px; margin-bottom: 8px; word-break: break-word; }
  .fb .row { display: flex; gap: 6px; align-items: center; padding: 7px 0; border-top: 1px solid #eef3f1; } .fb .row span { flex: 1; min-width: 0; word-break: break-word; }
  .fb button { font: inherit; font-weight: 700; border: 1px solid #d6e2de; background: #fff; border-radius: 9px; padding: 5px 11px; cursor: pointer; }
  .fb .go { background: #10b981; border-color: #10b981; color: #fff; } .fb .fb-foot { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; } .fb .fb-foot .sp { flex: 1; }
  .pay ol { margin: 8px 0 0 18px; padding: 0; } .pay li { margin: 4px 0; }
  @media (max-width: 560px) { .pay dl { grid-template-columns: 1fr; } .pay dt { margin-top: 4px; } .pay .p-form { grid-template-columns: 1fr; } }`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });
  // the page's session (each page keeps it in its own BOOT, which isn't on window)
  // eslint-disable-next-line no-undef
  const tok = () => { try { return (typeof BOOT !== 'undefined' && BOOT && BOOT.token) || ''; } catch (e) { return ''; } };
  async function call(path, opts = {}) {
    const res = await fetch('/api' + path, { ...opts, headers: { Authorization: 'Bearer ' + tok(), ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
    if (typeof noteToken === 'function') noteToken(res);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.error || 'Something went wrong'); e.body = body; e.status = res.status; throw e; }
    return body;
  }
  const acct = (p) => `${esc(p.bsb)} ${esc(p.account_number)}`;

  /** Browse the mailbox's folders and pick one for an invoice's email. Resolves { id, path } or null. */
  window.browseMailFolders = function browseMailFolders(invoiceId, supplier) {
    return new Promise((resolve) => {
      const bg = document.createElement('div'); bg.className = 'fb-bg';
      bg.innerHTML = '<div class="fb"><div class="crumb">Opening your folders…</div></div>';
      document.body.appendChild(bg);
      const box = bg.firstChild;
      const trail = [{ id: null, name: 'Mailbox' }];
      let list = []; let nested = true;
      const done = (v) => { bg.remove(); resolve(v); };
      const pathOf = (f) => trail.slice(1).map((t) => t.name).concat(f ? [f.name] : []).join(' / ');
      async function show() {
        const here = trail[trail.length - 1];
        box.innerHTML = '<div class="crumb">Loading…</div>';
        try { const r = await call(`/pay/mailfolders?invoice=${invoiceId}${here.id ? '&parent=' + encodeURIComponent(here.id) : ''}`); list = r.folders || []; nested = r.nested; }
        catch (e) { box.innerHTML = `<div class="bad">${esc(e.message)}</div><div class="fb-foot"><span class="sp"></span><button data-fx>Close</button></div>`; return; }
        box.innerHTML = `<h4>📁 Where should ${esc(supplier || 'this')}'s paid invoices go?</h4>
          <div class="crumb">${trail.length > 1 ? `<button data-fback>‹ Back</button> ` : ''}${esc(trail.map((t) => t.name).join(' / '))}</div>
          ${list.length ? list.map((f, i) => `<div class="row"><span>📁 ${esc(f.name)}</span>${nested && f.children ? `<button data-fopen="${i}">Open ›</button>` : ''}<button class="go" data-fpick="${i}">Choose</button></div>`).join('') : '<div class="crumb">No folders here.</div>'}
          <div class="fb-foot">${nested && here.id ? `<button data-fhere>Choose ${esc(here.name)}</button>` : ''}<span class="sp"></span><button data-fx>Cancel</button></div>`;
      }
      box.addEventListener('click', async (e) => {
        const b = e.target.closest('button'); if (!b) return;
        const d = b.dataset;
        try {
          if (d.fx !== undefined) return done(null);
          if (d.fback !== undefined) { trail.pop(); return show(); }
          if (d.fopen) { const f = list[Number(d.fopen)]; trail.push({ id: f.id, name: f.name }); return show(); }
          if (d.fpick) { const f = list[Number(d.fpick)]; return done({ id: f.id, path: nested ? pathOf(f) : f.name }); }
          if (d.fhere !== undefined) { const h = trail[trail.length - 1]; return done({ id: h.id, path: trail.slice(1).map((t) => t.name).join(' / ') }); }
        } catch (x) { const t = document.createElement('div'); t.className = 'bad'; t.textContent = x.message; box.appendChild(t); b.disabled = false; }
      });
      bg.addEventListener('click', (e) => { if (e.target === bg) done(null); });
      show();
    });
  };

  window.openPay = async function openPay(ids, { onDone, statement = null } = {}) {
    const bg = document.createElement('div'); bg.className = 'pay-bg';
    bg.innerHTML = '<div class="pay"><div class="muted">Getting the details…</div></div>';
    document.body.appendChild(bg);
    const box = bg.firstChild;
    let data = null; let busy = false; let paid = null;
    const paidNow = new Map(); // invoice id → payment (marked "I've paid it" in this box)
    let mailPlan = null; const chosenFolder = {}; // where each email goes; folders chosen in this box
    // copy a detail for pasting into the banking app (works inside ServiceM8's window too)
    async function copy(text) {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) {
        const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select();
        let ok = false; try { ok = document.execCommand('copy'); } catch (x) { ok = false; } ta.remove(); return ok;
      }
    }
    const cp = (label, value, shown) => `<dt>${label}</dt><dd class="cp"><span>${esc(shown ?? value)}</span><button class="cpb" data-copy="${esc(value)}">Copy</button></dd>`;
    const close = () => { bg.remove(); if (paid && onDone) onDone(); };
    bg.addEventListener('click', (e) => { if (e.target === bg && !busy) close(); });

    async function loadMailPlan() {
      if (!data || !data.moveEmail) return;
      try { mailPlan = (await call('/pay/mailplan?ids=' + ids.join(','))).plans; } catch (e) { mailPlan = {}; }
      if (bg.isConnected) render();
    }
    function folderHtml(p) {
      if (!data.moveEmail) return '';
      const c = chosenFolder[p.id]; const m = mailPlan && mailPlan[p.id];
      if (c) return `<div class="fold">📁 Email goes to: <b>${esc(c.path)}</b> <button class="cpb" data-folder="${p.id}">Change</button></div>`;
      if (!mailPlan) return '<div class="fold muted">📁 Finding where the email goes…</div>';
      if (!m || m.status === 'none') return m ? `<div class="fold muted">📁 Email: ${esc(m.note)}</div>` : '';
      if (m.status === 'no_folder' || m.status === 'error') return `<div class="fold warn">📁 ${esc(m.note)} <button class="cpb" data-folder="${p.id}">Choose folder</button></div>`;
      return `<div class="fold">📁 Email goes to: <b>${esc(m.path)}</b>${m.status === 'new' ? ' <span class="muted">(new folder)</span>' : ''} <button class="cpb" data-folder="${p.id}">Change</button></div>`;
    }
    async function load() {
      try { data = await call('/pay/preview?ids=' + ids.join(',') + (statement ? '&statement=' + statement.id : '')); render(); loadMailPlan(); } catch (e) { box.innerHTML = `<div class="bad">${esc(e.message)}</div><div class="p-foot"><span class="sp"></span><button data-x>Close</button></div>`; }
    }
    function checkHtml(p) {
      if (p.check === 'match') return '<div class="p-check ok">✓ Same BSB and account number you paid this supplier before, and as printed on this invoice</div>';
      if (p.check === 'first') return `<div class="p-check warn">⚠ First payment to ${esc(p.supplier || 'this supplier')}: the bank details are read from this invoice. Check them (e.g. against a statement or a call) – after this, every invoice from them is checked against them.</div>`;
      if (p.check === 'mismatch') return `<div class="p-check bad">✗ The invoice says to pay <b>${acct(p.printed)}</b>${p.printed.account_name ? ' (' + esc(p.printed.account_name) + ')' : ''},
        but you've paid ${esc(p.supplier)} to <b>${acct(p.payee)}</b> before.<br>Changed bank details are a common scam. Call ${esc(p.supplier)} on a number you already have (not one on this invoice or email) before changing them.
        <div style="margin-top:6px"><button data-trust="${p.id}">The invoice's details are right – I've checked with ${esc(p.supplier)}</button></div></div>`;
      if (p.check === 'not_printed') return '<div class="p-check warn">⚠ The invoice doesn’t print bank details, so they couldn’t be checked against it</div>';
      return '';
    }
    function rowHtml(p) {
      const needDetails = !p.payee && !p.bpay && p.blocked && /No bank details/.test(p.blocked);
      return `<div class="p-row ${p.blocked ? 'blocked' : ''}">
        <div class="p-top"><div><b>${esc(p.supplier || 'Unknown supplier')}</b><div class="muted">${p.credit ? '<b style="color:#0f7a4f">Credit note – taken off the payment</b> ' : 'Invoice '}${esc(p.invoice_number || '(no number)')}${p.jobs.length ? ' · job #' + p.jobs.map(esc).join(', #') : ''}${p.due_date ? ' · due ' + esc(p.due_date.split('-').reverse().join('/')) : ''}</div></div>
          <div class="p-amt">${money(p.amount)}</div></div>
        ${statement && !p.blocked ? '' : p.payee && data.mode === 'manual' && !p.blocked ? `<dl>${cp('Account name', p.payee.account_name || p.supplier || '')}${cp('BSB', String(p.payee.bsb).replace('-', ''), p.payee.bsb)}${cp('Account', p.payee.account_number)}
          ${cp('Amount', (p.amount_cents / 100).toFixed(2), money(p.amount))}${cp('Reference', p.reference)}${data.payer.remitter ? cp('From', data.payer.remitter) : ''}</dl>`
          : p.payee ? `<dl><dt>Pay to</dt><dd>${esc(p.payee.account_name || p.supplier)}</dd><dt>BSB / account</dt><dd>${acct(p.payee)}</dd><dt>Reference</dt><dd>${esc(p.reference)}</dd>
          <dt>From</dt><dd>${esc(data.payer.remitter || '')}</dd></dl>` : ''}
        ${(p.payee || p.printed) && !(statement && p.check === 'first' && !p.blocked) ? checkHtml(p) : ''}
        ${p.blocked && !(p.check === 'mismatch') ? `<div class="p-check bad">Not paid: ${esc(p.blocked)}</div>` : ''}
        ${p.bpay && !p.payee ? `<div class="muted" style="margin-top:6px">BPAY biller ${esc(p.bpay.biller)}${p.bpay.ref ? ', ref ' + esc(p.bpay.ref) : ''}</div>` : ''}
        ${needDetails ? `<div class="p-form" data-form="${p.id}"><input name="bsb" placeholder="BSB" inputmode="numeric"><input name="account_number" placeholder="Account number" inputmode="numeric">
          <input class="full" name="account_name" placeholder="Account name" value="${esc(p.supplier || '')}"><button class="full" data-save-payee="${p.id}">Save ${esc(p.supplier || '')}'s bank details</button></div>
          <div class="muted" style="font-size:12px;margin-top:4px">Take them from a statement or a call to the supplier – they're checked against every invoice from them after this.</div>` : ''}
        ${p.warnings.filter((w) => !/couldn.t be checked/.test(w)).map((w) => `<div class="warn" style="margin-top:6px;font-size:13px">⚠ ${esc(w)}</div>`).join('')}
        ${!p.blocked ? folderHtml(p) : ''}
        ${data.mode === 'manual' && !p.blocked && !statement ? `<div style="margin-top:10px;display:flex;justify-content:flex-end"><button class="go" data-paid-one="${p.id}">✓ I've paid it</button></div>` : ''}
      </div>`;
    }
    const EMAIL = { done: (i) => `✓ email moved to ${esc(i.email_note || '')}`, waiting: () => 'filing the email…', not_found: (i) => `⚠ ${esc(i.email_note || 'email not found')}`, needs_reconnect: (i) => `⚠ ${esc(i.email_note)}`,
      no_email: () => 'no email to file', no_mailbox: (i) => esc(i.email_note || 'no mailbox connected'), off: () => 'email left as it is', error: (i) => `⚠ email: ${esc(i.email_note || 'couldn\u2019t file it')}` };
    function paidRowHtml(p, pay) {
      const it = (pay.items || []).find((i) => i.invoice_id === p.id) || {};
      return `<div class="p-row paid"><div class="p-top"><div><b>✓ ${esc(p.supplier || '')}</b><div class="muted">${p.credit ? 'Credit note' : 'Invoice'} ${esc(p.invoice_number || '')} · ${p.credit ? 'taken off – marked used' : 'marked paid in Job Costs'} · ${(EMAIL[it.email_status] || EMAIL.waiting)(it)}</div></div>
        <div class="p-amt">${money(p.amount)}</div></div>
        ${statement && p !== data.plans.find((q) => paidNow.has(q.id)) ? '' : `<div style="margin-top:6px"><button data-undo-one="${pay.id}" data-inv="${p.id}">↶ Undo – not paid${statement ? ' (the whole statement)' : ''}</button></div>`}</div>`;
    }
    // a statement: the one payment that pays every invoice on it
    function statementHtml(open) {
      if (!open.length) return '';
      const payees = new Set(open.filter((p) => !p.credit).map((p) => `${p.payee.bsb} ${p.payee.account_number}`));
      if (payees.size > 1) return '<div class="p-check bad" style="margin-top:10px">These invoices aren\u2019t all paid to the same bank account, so they can\u2019t be paid as one – pay them one by one from 🧾 Bills.</div>';
      const p = open.find((q) => !q.credit) || open[0]; const cents = open.reduce((x, q) => x + q.amount_cents, 0);
      const inv = open.filter((q) => !q.credit); const cr = open.filter((q) => q.credit);
      const crCents = cr.reduce((x, q) => x + q.amount_cents, 0);
      return `<div class="p-row" style="border:2px solid #10b981;background:#f3fbf7"><div class="p-top"><div><b>One payment for ${inv.length} invoice${inv.length === 1 ? '' : 's'}${cr.length ? ` less ${cr.length} credit note${cr.length === 1 ? '' : 's'}` : ''}</b>
        <div class="muted">${esc(p.supplier || '')}${cr.length ? ` · ${money(inv.reduce((x, q) => x + q.amount_cents, 0) / 100)} − ${money(-crCents / 100)} credit` : ''}</div></div><div class="p-amt">${money(cents / 100)}</div></div>
        <dl>${cp('Account name', p.payee.account_name || p.supplier || '')}${cp('BSB', String(p.payee.bsb).replace('-', ''), p.payee.bsb)}${cp('Account', p.payee.account_number)}
        ${cp('Amount', (cents / 100).toFixed(2), money(cents / 100))}${cp('Reference', statement.reference)}${data.payer.remitter ? cp('From', data.payer.remitter) : ''}</dl>
        ${open.some((q) => q.check === 'first') ? checkHtml(open.find((q) => q.check === 'first')) : ''}</div>`;
    }
    function renderManual() {
      const open = data.plans.filter((p) => !p.blocked && !paidNow.has(p.id));
      if (statement) {
        const blocked = data.plans.filter((p) => p.blocked && !/Already paid/.test(p.blocked));
        box.innerHTML = `<h3>💳 Pay statement ${esc(statement.number)}</h3>
          <div class="muted">Pay the amount below in your own banking app (Copy fills each box), then press <b>✓ I've paid statement ${esc(statement.number)}</b>: every invoice on it is marked paid${data.moveEmail ? ' and its email filed' : ''}. Job Costs never connects to your bank.</div>
          ${statementHtml(open)}
          ${blocked.length ? `<div class="p-check warn" style="margin-top:10px">${blocked.length} invoice${blocked.length === 1 ? ' isn\u2019t' : 's aren\u2019t'} in this payment – see below.</div>` : ''}
          ${data.plans.map((p) => (paidNow.has(p.id) ? paidRowHtml(p, paidNow.get(p.id)) : rowHtml(p))).join('')}
          <div class="p-foot"><b>${open.length ? `To pay · ${money(open.reduce((x, p) => x + p.amount_cents, 0) / 100)}` : paidNow.size ? '✓ All done' : 'Nothing can be paid yet'}</b><span class="sp"></span>
            ${open.some((p) => !p.credit) && new Set(open.filter((p) => !p.credit).map((p) => `${p.payee.bsb} ${p.payee.account_number}`)).size === 1 ? `<button class="go" data-paid-all>✓ I've paid statement ${esc(statement.number)}</button>` : ''}<button data-x>${paidNow.size ? 'Done' : 'Close'}</button></div>`;
        const waiting = [...paidNow.values()].some((pay) => (pay.items || []).some((i) => i.email_status === 'waiting'));
        if (waiting) setTimeout(async () => {
          if (!bg.isConnected) return;
          for (const [id, pay] of paidNow) { try { paidNow.set(id, await call('/pay/' + pay.id)); } catch (e) { /* fine */ } }
          renderManual();
        }, 1500);
        return;
      }
      box.innerHTML = `<h3>💳 Pay ${data.plans.length === 1 ? 'this invoice' : data.plans.length + ' invoices'}</h3>
        <div class="muted">Check the details, pay ${data.plans.length === 1 ? 'it' : 'each one'} in your own banking app (Copy fills each box), then press <b>✓ I've paid it</b>.
          Job Costs never connects to your bank.</div>
        ${data.plans.map((p) => (paidNow.has(p.id) ? paidRowHtml(p, paidNow.get(p.id)) : rowHtml(p))).join('')}
        ${data.moveEmail ? `<div style="margin-top:10px;font-size:13px" class="muted">When you press ✓ I've paid it: marked paid in Job Costs, and the invoice email is marked read and moved to <b>${esc(data.folder)} / <i>supplier</i></b>.</div>` : ''}
        <div class="p-foot"><b>${open.length ? `${open.length} to pay · ${money(open.reduce((s, p) => s + p.amount_cents, 0) / 100)}` : paidNow.size ? '✓ All done' : 'Nothing can be paid yet'}</b><span class="sp"></span>
          ${open.length > 1 ? `<button data-paid-all>✓ I've paid all ${open.length}</button>` : ''}<button ${paidNow.size && !open.length ? 'class="go"' : ''} data-x>${paidNow.size ? 'Done' : 'Close'}</button></div>`;
      const waiting = [...paidNow.values()].some((pay) => (pay.items || []).some((i) => i.email_status === 'waiting'));
      if (waiting) setTimeout(async () => {
        if (!bg.isConnected) return;
        for (const [id, pay] of paidNow) { try { paidNow.set(id, await call('/pay/' + pay.id)); } catch (e) { /* fine */ } }
        renderManual();
      }, 1500);
    }
    // Before filing: which folder (asked, unless "don't ask me again"; always asked when there's no folder for the supplier).
    // Resolves { id, path } (file it there), { skip: true } (don't file it), null (nothing to file) or 'cancel'.
    function askFolder(p, m) {
      return new Promise((resolve) => {
        const fbg = document.createElement('div'); fbg.className = 'fb-bg';
        const found = m.status === 'found';
        fbg.innerHTML = `<div class="fb"><h4>📁 ${found ? `File the email from ${esc(p.supplier || '')} in:` : esc(m.note || 'Where should the email go?')}</h4>
          ${found ? `<div style="font-size:15px;font-weight:800;margin:6px 0 10px;word-break:break-word">${esc(m.path)}</div>` : '<div class="crumb">Job Costs doesn\u2019t make folders – choose one of yours.</div>'}
          <div class="fb-foot">${found ? '<button class="go" data-fa="yes">✓ Yes, file it there</button>' : ''}<button ${found ? '' : 'class="go"'} data-fa="choose">📁 ${found ? 'Choose another folder' : 'Choose the folder'}</button>
            <button data-fa="skip">Don't file it</button><span class="sp"></span><button data-fa="cancel">Cancel</button></div>
          <div class="crumb" style="margin-top:10px">Asked once: from then on ${esc(p.supplier || 'this supplier')}\u2019s paid emails go to the folder you pick here (change it any time with 📁 Move it, or in ⚙ Settings).</div></div>`;
        document.body.appendChild(fbg);
        const done = (v) => { fbg.remove(); resolve(v); };
        fbg.addEventListener('click', async (e) => {
          const b = e.target.closest('[data-fa]'); if (!b) { if (e.target === fbg) done('cancel'); return; }
          const a = b.dataset.fa;
          if (a === 'cancel') return done('cancel');
          if (a === 'skip') return done({ skip: true });
          if (a === 'yes') return done({ id: m.id, path: m.path });
          if (a === 'choose') { const f = await browseMailFolders(p.id, p.supplier); if (f) done(f); }
        });
      });
    }
    async function folderFor(p) {
      if (!data.moveEmail) return null;
      if (!mailPlan) await loadMailPlan();
      if (chosenFolder[p.id] && chosenFolder[p.id].skip) return { skip: true };
      const m = chosenFolder[p.id] ? { status: 'found', chosen: true, ...chosenFolder[p.id] } : (mailPlan || {})[p.id];
      if (!m || m.status === 'none') return null; // no email to file (or no mailbox): nothing to ask
      // the supplier's folder was chosen (or confirmed) before: that's it – shown in the box, not asked again
      if (m.status === 'found' && m.id && m.chosen) return { id: m.id, path: m.path };
      return askFolder(p, m.status === 'found' && !m.id ? { ...m, status: 'no_folder' } : m);
    }
    // each invoice on its own, so "Undo" on one leaves the others paid
    async function markPaid(plans) {
      if (statement) {
        const folders = {};
        for (const p of plans) {
          const f = await folderFor(p);
          if (f === 'cancel') return renderManual(); // nothing marked paid
          if (f) { folders[p.id] = f; for (const q of plans) if (q !== p && q.supplier === p.supplier && !chosenFolder[q.id]) chosenFolder[q.id] = f; }
        }
        const confirm = Object.fromEntries(plans.map((p) => [p.id, { amount_cents: p.amount_cents, bsb: p.payee.bsb, account_number: p.payee.account_number }]));
        const r = await call('/pay', { method: 'POST', body: JSON.stringify({ ids: plans.map((p) => p.id), confirm, folders, statement_id: statement.id }) });
        const pay = await call('/pay/' + r.id);
        for (const p of plans) paidNow.set(p.id, pay);
        paid = r.id;
        return renderManual();
      }
      for (const p of plans) {
        const f = await folderFor(p);
        if (f === 'cancel') break; // not marked paid
        // the same supplier's other invoices go to the same folder (asked once, not for each)
        if (f && f !== 'cancel') for (const q of plans) if (q !== p && q.supplier === p.supplier && !chosenFolder[q.id]) chosenFolder[q.id] = f;
        const confirm = { [p.id]: { amount_cents: p.amount_cents, bsb: p.payee.bsb, account_number: p.payee.account_number } };
        const r = await call('/pay', { method: 'POST', body: JSON.stringify({ ids: [p.id], confirm, folders: f ? { [p.id]: f } : {}, ...(statement ? { statement_id: statement.id } : {}) }) });
        paidNow.set(p.id, await call('/pay/' + r.id));
        paid = r.id;
      }
      renderManual();
    }
    function render() {
      if (data.mode === 'manual') return renderManual();
      const payer = data.payer; const ok = data.plans.filter((p) => !p.blocked);
      const missing = payer.missing.length;
      box.innerHTML = `<h3>💳 Pay ${data.plans.length === 1 ? 'this invoice' : data.plans.length + ' invoices'}</h3>
        <div class="muted">Check every line. The amount is the invoice total. Nothing is sent until you upload the file at ${esc(payer.bankName || 'your bank')} and approve it there.</div>
        ${missing ? `<div class="p-check bad" style="margin-top:10px">Fill in ${esc(payer.missing.join(', '))} in <a href="/settings?t=${encodeURIComponent(tok())}" target="_blank" rel="noopener">⚙ Settings → Paying suppliers</a> first.</div>` : ''}
        ${data.plans.map(rowHtml).join('')}
        ${ok.length ? `<div style="margin-top:10px;font-size:13px">From <b>${esc(payer.name || '')}</b> ${esc(payer.bsb || '')} ${esc(payer.account || '')}${data.moveEmail ? ` · each email is marked read and moved to <b>${esc(data.folder)} / <i>supplier</i></b>` : ''} · marked paid in Job Costs</div>` : ''}
        <div class="p-foot"><b>${ok.length ? `${statement ? `Statement ${esc(statement.number)}: one payment for ${ok.length} invoice${ok.length === 1 ? '' : 's'}, reference ${esc(statement.reference)}` : `${ok.length} payment${ok.length === 1 ? '' : 's'}`} · ${money(data.total)}` : 'Nothing can be paid yet'}</b><span class="sp"></span>
          <button data-x>Cancel</button><button class="go" data-go ${!ok.length || missing ? 'disabled' : ''}>✓ Confirm and make the payment file</button></div>`;
    }
    function doneHtml(p) {
      const stat = { done: (i) => `✓ moved to ${esc(i.email_note || '')}`, waiting: () => 'filing…', not_found: (i) => `⚠ ${esc(i.email_note || 'email not found')}`, needs_reconnect: (i) => `⚠ ${esc(i.email_note)}`,
        no_email: () => 'no email to file', no_mailbox: (i) => esc(i.email_note || 'no mailbox connected'), off: () => 'email left as it is', error: (i) => `⚠ ${esc(i.email_note || 'couldn’t file it')}` };
      box.innerHTML = `<h3>✅ Payment file ready – ${money(p.total_cents / 100)}</h3>
        <div class="muted">${p.count} payment${p.count === 1 ? '' : 's'}, marked paid in Job Costs.</div>
        <ol><li><a class="pbtn go" href="/api/pay/${p.id}/file?t=${encodeURIComponent(tok())}" download>⬇ Download the bank file</a></li>
          <li>Open ${esc(data.payer.bankName || 'your bank')}'s business online banking → import a payment file, choose it, check the total is <b>${money(p.total_cents / 100)}</b>, and approve it.</li></ol>
        <div style="margin-top:10px">${p.items.map((i) => `<div style="margin-top:4px;font-size:13px"><b>${esc(i.supplier || '')}</b> ${esc(i.invoice_number || '')} · ${money(i.amount_cents / 100)} · <span class="muted">email: ${(stat[i.email_status] || stat.waiting)(i)}</span></div>`).join('')}</div>
        <div class="p-foot"><button data-undo="${p.id}" title="Didn't use the file: back to unpaid">↶ Didn't use it – undo</button><span class="sp"></span><button class="go" data-x>Done</button></div>`;
      if (p.items.some((i) => i.email_status === 'waiting')) setTimeout(async () => { if (!bg.isConnected) return; try { doneHtml(await call('/pay/' + p.id)); } catch (e) { /* fine */ } }, 1500);
    }
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const d = b.dataset;
      try {
        if (d.x !== undefined) return close();
        if (d.folder) {
          const p = data.plans.find((x) => String(x.id) === d.folder);
          const f = await browseMailFolders(p.id, p.supplier);
          if (f) { chosenFolder[p.id] = f; render(); }
          return;
        }
        if (d.copy !== undefined) { const ok = await copy(d.copy); b.textContent = ok ? '✓ Copied' : 'Select it'; b.classList.toggle('done', ok); setTimeout(() => { b.textContent = 'Copy'; b.classList.remove('done'); }, 1500); return; }
        if (d.paidOne) {
          const p = data.plans.find((x) => String(x.id) === d.paidOne);
          if (!d.sure) { d.sure = '1'; b.textContent = `Sure? ${money(p.amount)} to ${p.payee.bsb} ${p.payee.account_number} is paid`; return; }
          b.disabled = true; return markPaid([p]);
        }
        if (d.paidAll !== undefined) {
          const open = data.plans.filter((p) => !p.blocked && !paidNow.has(p.id));
          if (!d.sure) { d.sure = '1'; b.textContent = statement ? `Sure? ${money(open.reduce((s, p) => s + p.amount_cents, 0) / 100)} paid to ${esc((open.find((p) => !p.credit) || open[0]).payee.bsb)} ${esc((open.find((p) => !p.credit) || open[0]).payee.account_number)}` : `Sure? All ${open.length} paid (${money(open.reduce((s, p) => s + p.amount_cents, 0) / 100)})`; return; }
          b.disabled = true; return markPaid(open);
        }
        if (d.undoOne) {
          if (!d.sure) { d.sure = '1'; b.textContent = 'Sure? Mark it unpaid again'; return; }
          await call(`/pay/${d.undoOne}/cancel`, { method: 'POST' });
          for (const [id, pay] of [...paidNow]) if (String(pay.id) === d.undoOne) paidNow.delete(id);
          return load();
        }
        if (d.savePayee) {
          const f = box.querySelector(`[data-form="${d.savePayee}"]`);
          const v = (n) => f.querySelector(`[name=${n}]`).value;
          await call('/pay/payee', { method: 'PUT', body: JSON.stringify({ invoice_id: Number(d.savePayee), bsb: v('bsb'), account_number: v('account_number'), account_name: v('account_name') }) });
          return load();
        }
        if (d.trust) {
          const p = data.plans.find((x) => String(x.id) === d.trust);
          if (!d.sure) { d.sure = '1'; b.textContent = `Sure? From now on ${p.supplier} is paid to ${p.printed.bsb} ${p.printed.account_number}`; return; }
          await call('/pay/payee', { method: 'PUT', body: JSON.stringify({ invoice_id: p.id, bsb: p.printed.bsb, account_number: p.printed.account_number, account_name: p.printed.account_name || p.supplier, confirm_change: true }) });
          return load();
        }
        if (d.go !== undefined) {
          const ok = data.plans.filter((p) => !p.blocked);
          busy = true; b.disabled = true; b.textContent = 'Making the file…';
          const confirm = Object.fromEntries(ok.map((p) => [p.id, { amount_cents: p.amount_cents, bsb: p.payee.bsb, account_number: p.payee.account_number }]));
          const r = await call('/pay', { method: 'POST', body: JSON.stringify({ ids: ok.map((p) => p.id), confirm, folders: chosenFolder, ...(statement ? { statement_id: statement.id } : {}) }) });
          paid = r.id; busy = false;
          return doneHtml(await call('/pay/' + r.id));
        }
        if (d.undo) {
          if (!d.sure) { d.sure = '1'; b.textContent = 'Sure? Mark them unpaid again'; return; }
          await call(`/pay/${d.undo}/cancel`, { method: 'POST' });
          paid = paid || true; return close();
        }
      } catch (x) {
        busy = false;
        const t = document.createElement('div'); t.className = 'p-check bad'; t.textContent = x.message; box.appendChild(t);
        if (x.body && x.body.changed) load(); else if (d.go !== undefined) { b.disabled = false; b.textContent = '✓ Confirm and make the payment file'; }
      }
    });
    load();
  };
})();
