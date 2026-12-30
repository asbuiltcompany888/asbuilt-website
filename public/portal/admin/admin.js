// Owner page: add jobs, upload files, make watermarked previews, mark paid.
(function () {
  var P = Portal, $ = P.$, el = P.el;
  var PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  var PREVIEW_LONG_SIDE = 2200;   // pixels; enough to read, not enough to trace back into CAD
  var PREVIEW_QUALITY = 0.6;
  var MAX_FILE = 95 * 1024 * 1024;
  var busy = false;

  function load() {
    return P.api('GET', 'jobs').then(render).catch(function (e) {
      if (e.status === 401) signIn();
      else alert(e.message);
    });
  }

  // ---- owner password (the emailed code stays as the way back in) ----

  // The password never leaves this page: only this key made from it is sent.
  function passKey(email, password) {
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']).then(function (k) {
      return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: enc.encode('asbuiltcompany.com owner:' + email.trim().toLowerCase()) }, k, 256);
    }).then(function (b) {
      return Array.prototype.map.call(new Uint8Array(b), function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    });
  }

  function signIn() {
    P.signIn(load);
    function swap(code) {
      $('f-pass').classList.toggle('hide', code);
      $('f-email').classList.toggle('hide', !code);
      if (code && $('p-email').value) $('email').value = $('p-email').value;
    }
    $('use-code').addEventListener('click', function () { swap(true); });
    $('use-pass').addEventListener('click', function () { swap(false); });
    $('f-pass').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var btn = $('b-pass'), email = $('p-email').value.trim();
      btn.disabled = true;
      P.say($('m-pass'), 'Checking…');
      passKey(email, $('p-pass').value).then(function (key) {
        return P.api('POST', 'auth/password', { email: email, key: key });
      }).then(function () {
        $('p-pass').value = '';
        $('signin').classList.add('hide');
        return load();
      }).catch(function (e) { P.say($('m-pass'), e.message, 'err'); btn.disabled = false; });
    });
  }

  var ownerEmail = '', passState = '';
  function renderPassword(d) {
    ownerEmail = d.email;
    passState = d.password;
    $('pw-title').textContent = d.password === 'none' ? 'Choose a password' : 'Change your password';
    $('pw-old-row').classList.toggle('hide', d.password !== 'ask');
    $('pw-old').required = d.password === 'ask';
    $('pw-user').value = d.email;
  }

  $('pw-show').addEventListener('change', function () {
    ['pw-old', 'pw-new', 'pw-again'].forEach(function (id) { $(id).type = $('pw-show').checked ? 'text' : 'password'; });
  });
  $('f-pw').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var pw = $('pw-new').value, btn = $('b-pw');
    var distinct = pw.split('').filter(function (c, i, a) { return a.indexOf(c) === i; }).length;
    if (pw.length < 10) return P.say($('m-pw'), 'Please use at least 10 characters.', 'err');
    if (distinct < 5 || /^(1234567890|password|qwerty|asbuilt)/i.test(pw) || pw.toLowerCase() === ownerEmail) return P.say($('m-pw'), 'That one is too easy to guess. Please choose another.', 'err');
    if (pw !== $('pw-again').value) return P.say($('m-pw'), 'The two passwords do not match.', 'err');
    btn.disabled = true;
    P.say($('m-pw'), 'Saving…');
    Promise.all([passKey(ownerEmail, pw), passState === 'ask' ? passKey(ownerEmail, $('pw-old').value) : '']).then(function (k) {
      return P.api('PUT', 'settings/password', { key: k[0], current: k[1] });
    }).then(function () {
      $('f-pw').reset();
      $('pw-show').dispatchEvent(new Event('change'));
      P.say($('m-pw'), 'Password saved. Use it with ' + ownerEmail + ' next time you sign in.', 'ok');
      return load();
    }).catch(function (e) { P.say($('m-pw'), e.message, 'err'); }).then(function () { btn.disabled = false; });
  });

  function render(d) {
    $('who').classList.remove('hide');
    $('who-email').textContent = d.email;
    if (!d.owner) { $('notowner').classList.remove('hide'); return; }
    $('app').classList.remove('hide');
    if (document.activeElement !== $('paynote')) $('paynote').value = d.payNote;
    $('stripe-state').textContent = d.cardPayments
      ? 'Card payments (Stripe, credit and debit cards only) are switched on. The client pays a ' + (d.cardFeePercent || 0) + '% card fee on top. They unlock the files automatically.'
      : 'Card payments (Stripe) are not set up yet. Clients see only the other ways to pay, and you release files with Mark paid.';
    var box = $('jobs');
    box.replaceChildren.apply(box, d.jobs.map(jobCard));
    var ask = releaseAsk(d.jobs);
    if (ask) { box.insertBefore(ask, box.firstChild); showTab('jobs'); }
    renderLedger(d);
    renderQuotes(d);
    renderTodo(d);
    renderPassword(d);
    renderQr(d);
  }

  // Payment QR codes: one slot each for Zelle, PayPal and Venmo.
  function renderQr(d) {
    var have = {};
    (d.payQr || []).forEach(function (q) { have[q.kind] = q; });
    var box = $('qr-slots');
    box.replaceChildren.apply(box, [['zelle', 'Zelle'], ['paypal', 'PayPal'], ['venmo', 'Venmo']].map(function (k) {
      var q = have[k[0]];
      var pick = el('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'hide', 'aria-label': k[1] + ' QR code picture', onchange: function () {
        var f = pick.files[0];
        if (!f) return;
        P.say($('m-qr'), 'Uploading the ' + k[1] + ' code…');
        P.api('PUT', 'settings/qr/' + k[0], f).then(function () { P.say($('m-qr'), k[1] + ' code saved.', 'ok'); return load(); })
          .catch(function (e) { P.say($('m-qr'), e.message, 'err'); });
      } });
      return el('figure', { class: 'qr' }, [
        q ? el('img', { src: '/api/pay/qr/' + k[0] + '?v=' + encodeURIComponent(q.v), alt: k[1] + ' QR code' })
          : el('div', { class: 'qr-empty', text: 'No ' + k[1] + ' code yet' }),
        el('figcaption', { text: k[1] }),
        pick,
        el('button', { class: 'btn ghost small', type: 'button', text: q ? 'Replace' : 'Upload', onclick: function () { pick.click(); } }),
        q ? el('button', { class: 'btn danger small', type: 'button', style: 'margin-left:6px', text: 'Remove', onclick: function () {
          if (!confirm('Remove the ' + k[1] + ' QR code? Clients will no longer see it.')) return;
          P.api('DELETE', 'settings/qr/' + k[0]).then(load).catch(function (e) { P.say($('m-qr'), e.message, 'err'); });
        } }) : null,
      ]);
    }));
  }

  // Things that need the owner's attention, in plain words, above the tabs.
  function renderTodo(d) {
    var box = $('todo'), items = [];
    var waiting = (d.signedQuotes || []).filter(function (s) { return !s.jobId; });
    if (d.password === 'none') items.push(el('p', { class: 'msg' }, [
      el('strong', { text: 'You can sign in with a password instead of a code. ' }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Choose a password', onclick: function () { $('pw-box').open = true; $('pw-new').focus(); } })]));
    if (!d.payNote && !(d.payQr || []).length) items.push(el('p', { class: 'msg err' }, [
      el('strong', { text: 'Your payment instructions are empty. ' }),
      document.createTextNode('Clients are only told about paying by check. Add your QR codes or payment details. '),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Fill them in', onclick: function () { showTab('jobs'); $('paynote').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('paynote').focus(); } })]));
    if (waiting.length) items.push(el('p', { class: 'msg' }, [
      el('strong', { text: waiting.length === 1 ? '1 accepted quote is waiting. ' : waiting.length + ' accepted quotes are waiting. ' }),
      document.createTextNode('Add ' + (waiting.length === 1 ? 'it' : 'them') + ' as a job so you can upload files and track payment. '),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Open accepted quotes', onclick: function () { showTab('quotes'); } })]));
    var ready = d.jobs.filter(function (j) { return !j.paid && j.files.length && !j.notifiedAt; });
    ready.forEach(function (j) { items.push(el('p', { class: 'msg' }, [
      el('strong', { text: j.address + ': ' }), document.createTextNode('files are uploaded but the client has not been told. Tap "Email client" on the job. ')])); });
    box.replaceChildren.apply(box, items);
    if (!d.jobs.length && !(d.signedQuotes || []).length) $('howto').open = true;
  }

  // ---- accepted quotes from the website quote page ----

  var wantSigned = (new URLSearchParams(location.hash.replace(/^#/, ''))).get('signed') || '';
  function renderQuotes(d) {
    var list = $('q-list'), quotes = d.signedQuotes || [];
    $('t-quotes').textContent = 'Accepted quotes' + (quotes.length ? ' (' + quotes.length + ')' : '');
    if (!quotes.length) { list.replaceChildren(el('p', { class: 'lead', text: 'No accepted quotes yet.' })); return; }
    list.replaceChildren.apply(list, quotes.map(function (s) {
      var msg = el('p', { class: 'msg', role: 'status' });
      var job = d.jobs.filter(function (j) { return j.id === s.jobId; })[0];
      var kids = [
        el('div', { class: 'lhead' }, [el('div', { class: 'laddr', text: s.address }),
          job ? el('span', { class: 'badge paid', text: 'Job added' }) : el('span', { class: 'badge wait', text: 'Not a job yet' })]),
        el('div', { class: 'sub', text: s.name + ' · ' + s.email + (s.number ? ' · #' + s.number : '') }),
        el('div', { class: 'sub', text: (s.terms ? 'Accepted ' : 'Signed ') + new Date(s.signedAt).toLocaleString() + (s.terms ? ' · Agreed to terms ' + s.terms : '') + (s.ip ? ' · IP ' + s.ip : '') }),
        el('div', { class: 'lnums' }, [
          el('div', {}, [el('span', { text: 'Quote total' }), el('b', { text: P.money(s.totalCents) })]),
          el('div', {}, [el('span', { text: 'Deposit (20%)' }), el('b', { text: P.money(s.depositCents) })]),
          el('div', {}, [el('span', { text: 'After deposit' }), el('b', { text: P.money(s.totalCents - s.depositCents) })]),
        ]),
        el('div', { class: 'row', style: 'margin-top:12px' }, [
          el('a', { class: 'btn', href: s.sheet, target: '_blank', rel: 'noopener', text: 'Open accepted quote' }),
          job ? el('span', { class: 'sub', text: 'In the ledger as ' + job.address }) :
            el('button', { class: 'btn ghost', type: 'button', text: 'Add as job', onclick: function (ev) {
              var paid = confirm('Has the ' + P.money(s.depositCents) + ' deposit been received?\n\nOK = yes, the client still owes ' +
                P.money(s.totalCents - s.depositCents) + '.\nCancel = no, the client owes the full ' + P.money(s.totalCents) + '.');
              var b = ev.currentTarget;
              b.disabled = true;
              P.say(msg, 'Adding…');
              P.api('POST', 'jobs', { clientName: s.name, clientEmail: s.email, address: s.address, signedQuote: s.id,
                amount: ((paid ? s.totalCents - s.depositCents : s.totalCents) / 100).toFixed(2),
                deposit: paid && s.depositCents ? (s.depositCents / 100).toFixed(2) : undefined })
                .then(function () { showTab('jobs'); return load(); })
                .catch(function (e) { P.say(msg, e.message, 'err'); b.disabled = false; });
            } }),
          el('button', { class: 'btn danger small', type: 'button', text: 'Delete', onclick: function (ev) {
            // The client's login comes from a job or a signed quote under their email: say so when this is the last one.
            var mail = String(s.email || '').toLowerCase();
            var keeps = d.jobs.some(function (j) { return String(j.clientEmail || '').toLowerCase() === mail; }) ||
              quotes.some(function (o) { return o.id !== s.id && String(o.email || '').toLowerCase() === mail; });
            if (!confirm('Delete the accepted quote from ' + s.name + ' for ' + s.address + ', with the record that they agreed to the terms? This cannot be undone.\n\n' +
              'The link in the accepted-quote emails will stop working.\n\n' + (keeps
                ? s.email + ' keeps their client login, because they have another job or accepted quote.'
                : 'WARNING: ' + s.email + ' will LOSE their client login. They will get no sign-in code until they accept a new quote or you add a job for them. To keep their login, tap Cancel and use "Add as job" first.'))) return;
            var b = ev.currentTarget;
            b.disabled = true;
            P.api('DELETE', 'quotes/signed/' + encodeURIComponent(s.id)).then(load).catch(function (e) { P.say(msg, e.message, 'err'); b.disabled = false; });
          } }),
        ]),
        msg,
      ];
      return el('section', { class: 'card', style: s.id === wantSigned ? 'border:2px solid var(--blue)' : '' }, kids);
    }));
    // Opened from the link in the "QUOTE ACCEPTED" email: go straight to it, once.
    if (wantSigned) { showTab('quotes'); history.replaceState(null, '', location.pathname); wantSigned = ''; }
  }

  // ---- ledger: every job with its total, what is paid and what is owed ----

  var PAY_METHODS = ['Zelle', 'Venmo', 'PayPal', 'Bank transfer', 'Check', 'Cash', 'Other'];
  var filter = 'all', openRows = {};
  function methodSelect() {
    return el('select', { 'aria-label': 'How they paid', style: 'width:auto' },
      PAY_METHODS.map(function (m) { return el('option', { value: m.toLowerCase(), text: m }); }));
  }
  function showTab(name) {
    try { sessionStorage.setItem('abpTab', name); } catch (e) {}
    ['ledger', 'jobs', 'quotes'].forEach(function (n) {
      $('tab-' + n).classList.toggle('hide', n !== name);
      $('t-' + n).classList.toggle('on', n === name);
      $('t-' + n).setAttribute('aria-selected', n === name ? 'true' : 'false');
    });
  }
  function day(ms) { return new Date(ms).toLocaleDateString(); }

  function renderLedger(d) {
    var now = new Date(), owed = 0, month = 0, year = 0;
    d.jobs.forEach(function (j) {
      owed += j.owedCents;
      j.payments.forEach(function (p) {
        var t = new Date(p.at);
        if (t.getFullYear() === now.getFullYear()) { year += p.cents; if (t.getMonth() === now.getMonth()) month += p.cents; }
      });
    });
    function stat(label, cents, cls) { return el('div', { class: 'stat' + (cls ? ' ' + cls : '') }, [el('b', { text: P.money(cents) }), el('span', { text: label })]); }
    $('l-stats').replaceChildren(stat('Owed to you', owed, 'owed'), stat('Paid this month', month), stat('Paid this year', year));

    var counts = { all: d.jobs.length, unpaid: d.jobs.filter(function (j) { return !j.paid; }).length };
    counts.paid = counts.all - counts.unpaid;
    $('l-filters').replaceChildren.apply($('l-filters'), [['all', 'All'], ['unpaid', 'Unpaid'], ['paid', 'Paid']].map(function (f) {
      return el('button', { type: 'button', class: 'chip' + (filter === f[0] ? ' on' : ''), text: f[1] + ' (' + counts[f[0]] + ')',
        onclick: function () { filter = f[0]; renderLedger(d); } });
    }));

    var rows = d.jobs.filter(function (j) { return filter === 'all' || (filter === 'paid') === j.paid; }).map(function (j) { return ledgerRow(j); });
    var list = $('l-list');
    if (!rows.length) list.replaceChildren(el('p', { class: 'lead', style: 'margin-top:14px', text: d.jobs.length ? 'No jobs in this view.' : 'No jobs yet. A job starts from an accepted quote (Accepted quotes tab, "Add as job") or from "Add a job" under "Jobs and files". Open "How this works" at the top for every step.' }));
    else list.replaceChildren.apply(list, rows);
  }

  function ledgerRow(j) {
    var id = encodeURIComponent(j.id);
    var msg = el('p', { class: 'msg', role: 'status' });
    function run(label, fn, btn) {
      btn.disabled = true;
      P.say(msg, label);
      fn().then(load).catch(function (e) { P.say(msg, e.message, 'err'); btn.disabled = false; });
    }
    var status = j.paid ? el('span', { class: 'badge paid', text: 'Paid, released' })
      : j.files.length ? el('span', { class: 'badge due', text: 'Files locked' })
      : el('span', { class: 'badge wait', text: 'No files yet' });

    var pays = el('ul', { class: 'pays' });
    j.payments.forEach(function (p) {
      pays.appendChild(el('li', {}, [
        el('div', {}, [el('div', { text: P.money(p.cents) + ' · ' + p.method }),
          el('div', { class: 'sub', text: day(p.at) + (p.note ? ' · ' + p.note : '') + (p.final ? ' · released the files' : '') })]),
        p.final ? el('span', {}) : el('button', { class: 'btn danger small', type: 'button', text: 'Remove', onclick: function (ev) {
          if (!confirm('Remove this ' + P.money(p.cents) + ' payment? The balance goes back up.')) return;
          run('Removing…', function () { return P.api('DELETE', 'payments/' + encodeURIComponent(p.id)); }, ev.currentTarget);
        } }),
      ]));
    });

    var body = [el('div', { class: 'sub', text: j.clientName + ' · ' + j.clientEmail + ' · added ' + day(j.createdAt) }),
      P.paperwork(j),
      el('h3', { text: 'Payments' }),
      j.payments.length ? pays : el('p', { class: 'lead', text: 'No payments recorded yet.' })];
    if (!j.paid) {
      var how = methodSelect();
      var part = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Amount', 'aria-label': 'Payment amount', style: 'width:120px' });
      body.push(el('div', { class: 'row' }, [how,
        el('button', { class: 'btn', type: 'button', text: 'Paid in full: release files', onclick: function (ev) {
          if (!confirm('Record ' + P.money(j.owedCents) + ' paid by ' + how.value + ' for ' + j.address + ' and release the files?')) return;
          run('Releasing…', function () { return P.api('POST', 'jobs/' + id + '/paid', { paid: true, method: how.value }); }, ev.currentTarget);
        } })]));
      body.push(el('div', { class: 'row', style: 'margin-top:10px' }, [part,
        el('button', { class: 'btn ghost', type: 'button', text: 'Add part payment', onclick: function (ev) {
          var amt = dollars(part.value);
          if (!amt) { P.say(msg, 'Type the amount first.', 'err'); return; }
          run('Saving…', function () { return P.api('POST', 'jobs/' + id + '/payments', { amount: amt, method: how.value }); }, ev.currentTarget);
        } })]));
      body.push(el('p', { class: 'sub', style: 'margin-top:8px', text: 'A part payment lowers the balance. The files stay locked until the whole balance is paid.' }));
    } else {
      body.push(el('p', { class: 'sub', text: 'Paid in full' + (j.paidAt ? ' on ' + day(j.paidAt) : '') + (j.paidMethod ? ' by ' + j.paidMethod : '') + '. Files are released.' }));
    }
    body.push(el('p', { style: 'margin:10px 0 0' }, [el('button', { class: 'btn ghost small', type: 'button', text: 'Open files for this job', onclick: function () {
      showTab('jobs');
      var c = document.getElementById('job-' + j.id);
      if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } })]));
    body.push(msg);

    var row = el('details', { class: 'lrow' }, [
      el('summary', {}, [
        el('div', { class: 'lhead' }, [el('div', { class: 'laddr', text: j.address }), status]),
        el('div', { class: 'sub', text: j.clientName }),
        el('div', { class: 'lnums' }, [
          el('div', {}, [el('span', { text: 'Total' }), el('b', { text: P.money(j.totalCents) })]),
          el('div', {}, [el('span', { text: 'Paid' }), el('b', { text: P.money(j.paidCents) })]),
          el('div', {}, [el('span', { text: 'Owed' }), el('b', { class: j.owedCents ? 'owe' : '', text: P.money(j.owedCents) })]),
        ]),
      ]),
      el('div', { class: 'lbody' }, body),
    ]);
    if (openRows[j.id]) row.open = true;
    row.addEventListener('toggle', function () { openRows[j.id] = row.open; });
    return row;
  }

  // A link such as /portal/admin/#release=123+Main+St&method=check (from the job ledger's Paid button)
  // opens this page with one question: release the files for that job? Nothing unlocks without the tap,
  // and the tap only works for a signed-in owner.
  var METHODS = ['zelle', 'venmo', 'paypal', 'bank transfer', 'check', 'cash', 'other'];
  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function releaseAsk(jobs) {
    var q = new URLSearchParams(location.hash.replace(/^#/, ''));
    var want = norm(q.get('release'));
    if (want.length < 4) return null;
    var how = METHODS.indexOf(norm(q.get('method'))) >= 0 ? norm(q.get('method')) : 'other';
    function done() { history.replaceState(null, '', location.pathname); }
    var hits = jobs.filter(function (j) { var a = norm(j.address); return a === want || a.indexOf(want + ' ') === 0 || want.indexOf(a + ' ') === 0; });
    var open = hits.filter(function (j) { return !j.paid; });
    var msg = el('p', { class: 'msg', role: 'status' });
    var kids = [el('h2', { text: 'Release files' })];
    if (!hits.length) kids.push(el('p', { text: 'No job here matches "' + q.get('release') + '". Use Mark paid on the job below.' }));
    else if (!open.length) kids.push(el('p', { text: hits[0].address + ' is already paid and unlocked.' }));
    else if (open.length > 1) kids.push(el('p', { text: 'More than one locked job matches "' + q.get('release') + '". Use Mark paid on the right job below.' }));
    else {
      var j = open[0];
      kids.push(el('p', { text: j.address + ' · ' + j.clientName + ' · balance ' + P.money(j.amountCents) + ' · paid by ' + how }));
      kids.push(el('div', { class: 'row' }, [
        el('button', { class: 'btn', type: 'button', text: 'Release files', onclick: function (ev) {
          ev.currentTarget.disabled = true;
          P.say(msg, 'Unlocking…');
          P.api('POST', 'jobs/' + encodeURIComponent(j.id) + '/paid', { paid: true, method: how })
            .then(function () { done(); return load(); })
            .catch(function (e) { P.say(msg, e.message, 'err'); });
        } }),
        el('button', { class: 'btn ghost', type: 'button', text: 'Not now', onclick: function () { done(); load(); } }),
      ]));
    }
    if (!open.length || open.length > 1) done();
    kids.push(msg);
    return el('section', { class: 'card', id: 'release-ask', style: 'border:2px solid var(--blue)' }, kids);
  }

  function jobCard(j) {
    var msg = el('p', { class: 'msg', role: 'status' });
    var id = encodeURIComponent(j.id);
    function act(label, fn) {
      return function (ev) {
        var b = ev.currentTarget;
        b.disabled = true;
        P.say(msg, label);
        fn().then(function (text) { return load().then(function () { if (typeof text === 'string' && text) alert(text); }); })
          .catch(function (e) { P.say(msg, e.message, 'err'); b.disabled = false; });
      };
    }

    var method = el('select', { 'aria-label': 'How they paid', style: 'width:auto' },
      ['Zelle', 'Venmo', 'PayPal', 'Bank transfer', 'Check', 'Cash', 'Other'].map(function (m) { return el('option', { value: m.toLowerCase(), text: m }); }));
    var picker = el('input', { type: 'file', multiple: true, class: 'hide', accept: '.pdf,.dwg,.dxf,.zip,.rvt,.skp,.e57,.rcp,.rcs,.3dm,.obj,.jpg,.png' });
    picker.addEventListener('change', function () { upload(j, [].slice.call(picker.files), msg); picker.value = ''; });

    var quotePick = el('input', { type: 'file', class: 'hide', accept: '.pdf,application/pdf', 'aria-label': 'Quote PDF', onchange: function () {
      var f = quotePick.files[0];
      quotePick.value = '';
      if (!f) return;
      P.say(msg, 'Uploading the quote…');
      P.api('PUT', 'jobs/' + id + '/papers/quote?name=' + encodeURIComponent(f.name), f).then(load).catch(function (e) { P.say(msg, e.message, 'err'); });
    } });

    var list = el('ul', { class: 'files' });
    j.files.forEach(function (f) {
      list.appendChild(el('li', {}, [
        el('div', {}, [el('div', { class: 'fname', text: f.name }),
          el('div', { class: 'sub', text: P.size(f.size) + (f.kind === 'pdf' ? (f.pages ? ' · preview: ' + f.pages + ' page' + (f.pages === 1 ? '' : 's') : ' · NO PREVIEW YET') : '') + (!j.paid && !f.locked ? ' · unlocked for client' : '') })]),
        el('div', { class: 'row' }, [
          el('button', { class: 'btn ghost small', type: 'button', text: 'Download', onclick: function () {
            P.api('POST', 'files/' + encodeURIComponent(f.id) + '/link', {}).then(function (r) { location.href = r.url; }).catch(function (e) { alert(e.message); });
          } }),
          j.paid ? null : el('button', { class: 'btn ghost small', type: 'button', text: f.locked ? 'Unlock' : 'Lock', onclick: function (ev) {
            if (f.locked && !confirm('Unlock ' + f.name + '?\n\n' + j.clientName + ' can download this file before paying the balance.')) return;
            act(f.locked ? 'Unlocking…' : 'Locking…', function () { return P.api('POST', 'files/' + encodeURIComponent(f.id) + '/unlock', { unlocked: f.locked }); })(ev);
          } }),
          el('button', { class: 'btn danger small', type: 'button', text: 'Remove', onclick: function (ev) {
            if (!confirm('Remove ' + f.name + ' from this job?')) return;
            act('Removing…', function () { return P.api('DELETE', 'files/' + encodeURIComponent(f.id)); })(ev);
          } }),
        ]),
      ]));
    });

    return el('section', { class: 'card', id: 'job-' + j.id }, [
      el('div', { class: 'jobhead' }, [
        el('div', {}, [el('h2', { text: j.address }),
          el('div', { class: 'sub', text: j.clientName + ' · ' + j.clientEmail }),
          el('div', { class: 'sub', text: (j.paid ? 'Balance paid: ' : 'Balance due: ') + P.money(j.amountCents) +
            (j.notifiedAt ? ' · client emailed ' + new Date(j.notifiedAt).toLocaleDateString() : ' · client not emailed yet') })]),
        j.paid ? el('span', { class: 'badge paid', text: 'Paid' + (j.paidMethod ? ' (' + j.paidMethod + ')' : '') })
          : j.pending ? el('span', { class: 'badge wait', text: 'Bank payment processing' })
          : el('span', { class: 'badge due', text: 'Locked' }),
      ]),
      el('h3', { text: 'Files' }),
      j.files.length ? list : el('p', { class: 'lead', text: 'No files yet. Upload the finished PDFs and DWGs. The client sees only watermarked previews of the PDFs until the balance is paid.' }),
      picker,
      el('div', { class: 'row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn', type: 'button', text: 'Upload PDFs and DWGs', onclick: function () { if (!busy) picker.click(); } }),
        el('button', { class: 'btn ghost', type: 'button', text: j.notifiedAt ? 'Email client again' : 'Email client', onclick: function (ev) {
          if (!confirm('Email ' + j.clientEmail + ' that the drawings for ' + j.address + ' are ready?')) return;
          act('Sending…', function () { return P.api('POST', 'jobs/' + id + '/notify', {}).then(function () { return 'Email sent to ' + j.clientEmail + '.'; }); })(ev);
        } }),
      ]),
      el('h3', { text: 'Payment' }),
      j.paid
        ? el('div', { class: 'row' }, [
            el('span', { class: 'sub', text: 'Unlocked' + (j.paidAt ? ' on ' + new Date(j.paidAt).toLocaleDateString() : '') + '.' }),
            el('button', { class: 'btn ghost small', type: 'button', text: 'Lock again', onclick: function (ev) {
              if (!confirm('Lock the files for ' + j.address + ' again?')) return;
              act('Locking…', function () { return P.api('POST', 'jobs/' + id + '/paid', { paid: false }); })(ev);
            } }),
          ])
        : el('div', { class: 'row' }, [
            method,
            el('button', { class: 'btn', type: 'button', text: 'Mark paid', onclick: function (ev) {
              if (!confirm('Mark ' + j.address + ' as paid (' + P.money(j.amountCents) + ') and unlock the files?')) return;
              act('Unlocking…', function () { return P.api('POST', 'jobs/' + id + '/paid', { paid: true, method: method.value }); })(ev);
            } }),
          ]),
      P.paperwork(j),
      // A job made from a website quote already has its quote. For the others, the owner can attach the quote PDF.
      j.papers.quote && !j.papers.attached ? null : el('div', { class: 'row', style: 'margin-top:10px' }, [quotePick,
        el('button', { class: 'btn ghost small', type: 'button', text: j.papers.attached ? 'Replace quote PDF' : 'Attach quote PDF', onclick: function () { quotePick.click(); } }),
        j.papers.attached ? el('button', { class: 'btn danger small', type: 'button', text: 'Remove quote PDF', onclick: function (ev) {
          if (!confirm('Remove the quote PDF from ' + j.address + '?')) return;
          act('Removing…', function () { return P.api('DELETE', 'jobs/' + id + '/papers/quote'); })(ev);
        } }) : null,
      ]),
      el('h3', { text: 'Download record' }),
      downloadRecord(j),
      el('div', { class: 'row', style: 'margin-top:14px' }, [
        el('button', { class: 'btn ghost small', type: 'button', text: 'Edit details', onclick: function (ev) {
          var name = prompt('Client name', j.clientName); if (name === null) return;
          var email = prompt('Client email', j.clientEmail); if (email === null) return;
          var address = prompt('Job address', j.address); if (address === null) return;
          var amount = prompt('Balance due to unlock ($)', (j.amountCents / 100).toFixed(2)); if (amount === null) return;
          act('Saving…', function () {
            return P.api('PATCH', 'jobs/' + id, { clientName: name, clientEmail: email, address: address, amount: dollars(amount) });
          })(ev);
        } }),
        el('button', { class: 'btn danger small', type: 'button', text: 'Delete job', onclick: function (ev) {
          if (!confirm('Delete the job for ' + j.address + ' and ALL its files? This cannot be undone.')) return;
          act('Deleting…', function () { return P.api('DELETE', 'jobs/' + id); })(ev);
        } }),
      ]),
      msg,
    ]);
  }

  function dollars(v) { return String(v).replace(/[$,\s]/g, ''); }

  // Proof that the client received the files: who, which file, when, from which internet address.
  function recordLines(j) {
    return (j.downloads || []).map(function (d) {
      return new Date(d.at).toLocaleString() + ' | ' + d.email + ' | ' + d.fileName + ' (' + P.size(d.fileSize || 0) + ')' +
        ' | IP ' + (d.ip || 'not recorded') + (d.times > 1 ? ' | downloaded ' + d.times + ' times' : '') + (d.device ? ' | ' + d.device : '');
    });
  }

  function downloadRecord(j) {
    var rows = j.downloads || [];
    if (!rows.length) return el('p', { class: 'sub', text: 'The client has not downloaded any files yet.' });
    var list = el('ul', { class: 'files' });
    rows.forEach(function (d) {
      list.appendChild(el('li', {}, [el('div', {}, [
        el('div', { class: 'fname', text: d.fileName }),
        el('div', { class: 'sub', text: new Date(d.at).toLocaleString() + ' · ' + d.email + ' · IP ' + (d.ip || 'not recorded') + (d.times > 1 ? ' · ' + d.times + ' times' : '') }),
      ])]));
    });
    return el('div', {}, [list, el('p', { style: 'margin-top:8px' }, [
      el('button', { class: 'btn ghost small', type: 'button', text: 'Copy record', onclick: function (ev) {
        var b = ev.currentTarget;
        var text = 'Download record: ' + j.address + '\nClient: ' + j.clientName + ' <' + j.clientEmail + '>\n' +
          (j.paidAt ? 'Paid: ' + new Date(j.paidAt).toLocaleString() + ' (' + (j.paidMethod || '') + (j.stripeRef ? ', Stripe ' + j.stripeRef : '') + ')\n' : '') +
          '\n' + recordLines(j).join('\n');
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { b.textContent = 'Copied'; })
          .catch(function () { prompt('Copy this record:', text); });
      } }),
    ])]);
  }

  // ---- uploads ----

  function upload(j, files, msg) {
    if (!files.length || busy) return;
    var tooBig = files.filter(function (f) { return f.size > MAX_FILE; });
    if (tooBig.length) { P.say(msg, tooBig[0].name + ' is over 95 MB. Zip or split it and try again.', 'err'); return; }
    busy = true;
    window.onbeforeunload = function () { return 'Uploads are still running.'; };
    var i = 0, failed = [];
    function next() {
      if (i >= files.length) return Promise.resolve();
      var file = files[i++];
      var tag = '(' + i + ' of ' + files.length + ') ' + file.name;
      P.say(msg, 'Uploading ' + tag + '…');
      return P.api('POST', 'jobs/' + encodeURIComponent(j.id) + '/files?name=' + encodeURIComponent(file.name), file).then(function (r) {
        if (r.kind !== 'pdf') return;
        return makePreview(file, r.id, function (n, total) { P.say(msg, 'Making preview ' + tag + ': page ' + n + ' of ' + total + '…'); });
      }).catch(function (e) { failed.push(file.name + ': ' + e.message); }).then(next);
    }
    next().then(function () {
      busy = false;
      window.onbeforeunload = null;
      return load();
    }).then(function () {
      if (failed.length) alert('Some files had a problem:\n\n' + failed.join('\n'));
    });
  }

  // Turns each PDF page into a watermarked picture. The client sees only these pictures until the job is paid,
  // so the line work in the real PDF cannot be pulled back into CAD.
  function makePreview(file, fileId, progress) {
    if (!window.pdfjsLib) return Promise.reject(new Error('uploaded, but the preview tool did not load. Remove the file and upload it again.'));
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
    return file.arrayBuffer().then(function (buf) { return pdfjsLib.getDocument({ data: buf }).promise; }).then(function (pdf) {
      var n = 0, total = Math.min(pdf.numPages, 300);
      function step() {
        if (n >= total) return;
        n++;
        progress(n, total);
        return pdf.getPage(n).then(function (page) {
          var base = page.getViewport({ scale: 1 });
          var vp = page.getViewport({ scale: PREVIEW_LONG_SIDE / Math.max(base.width, base.height) });
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(vp.width);
          canvas.height = Math.round(vp.height);
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          // intent 'print' makes pdf.js draw without waiting for screen frames, so previews still finish when this
          // page is in the background (owner switched tab or app). With the default they would stall until they came back.
          return page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise.then(function () {
            watermark(ctx, canvas.width, canvas.height);
            return new Promise(function (res) { canvas.toBlob(res, 'image/jpeg', PREVIEW_QUALITY); });
          }).then(function (blob) {
            canvas.width = canvas.height = 0;
            if (!blob) throw new Error('uploaded, but the preview of page ' + n + ' could not be made.');
            return P.api('PUT', 'files/' + encodeURIComponent(fileId) + '/preview/' + n, blob);
          });
        }).then(step);
      }
      return Promise.resolve(step()).then(function () { return pdf.destroy(); });
    }, function () { throw new Error('uploaded, but no preview could be made (the PDF could not be read).'); });
  }

  function watermark(ctx, w, h) {
    var text = 'PREVIEW - NOT FOR CONSTRUCTION';
    var size = Math.round(Math.max(w, h) / 34);
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-Math.PI / 7);
    ctx.font = '800 ' + size + 'px Arial, Helvetica, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(208, 38, 43, 0.20)';
    var reach = Math.sqrt(w * w + h * h) / 2;
    var stepX = ctx.measureText(text).width + size * 3, stepY = size * 6, row = 0;
    for (var y = -reach; y <= reach; y += stepY, row++) {
      for (var x = -reach - (row % 2 ? stepX / 2 : 0); x <= reach + stepX; x += stepX) ctx.fillText(text, x, y);
    }
    ctx.restore();
    var band = Math.round(size * 1.5);
    ctx.fillStyle = 'rgba(10, 31, 61, 0.88)';
    ctx.fillRect(0, h - band, w, band);
    ctx.fillStyle = '#fff';
    ctx.font = '700 ' + Math.round(size * 0.62) + 'px Arial, Helvetica, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text + '  |  AS-BUILT COMPANY  |  asbuiltcompany.com', w / 2, h - band / 2);
  }

  // ---- forms ----

  $('f-job').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var b = $('b-job');
    b.disabled = true;
    P.say($('m-job'), 'Adding…');
    P.api('POST', 'jobs', { clientName: $('j-name').value, clientEmail: $('j-email').value, address: $('j-address').value, amount: dollars($('j-amount').value),
      deposit: dollars($('j-deposit').value) || undefined })
      .then(function () { $('f-job').reset(); P.say($('m-job'), 'Job added. Upload its files below.', 'ok'); return load(); })
      .catch(function (e) { P.say($('m-job'), e.message, 'err'); })
      .then(function () { b.disabled = false; });
  });

  $('b-note').addEventListener('click', function () {
    P.say($('m-note'), 'Saving…');
    P.api('PUT', 'settings', { payNote: $('paynote').value })
      .then(function () { P.say($('m-note'), 'Saved.', 'ok'); })
      .catch(function (e) { P.say($('m-note'), e.message, 'err'); });
  });

  $('t-ledger').addEventListener('click', function () { showTab('ledger'); });
  $('t-jobs').addEventListener('click', function () { showTab('jobs'); });
  $('t-quotes').addEventListener('click', function () { showTab('quotes'); });
  var startTab = 'ledger';
  try { startTab = sessionStorage.getItem('abpTab') || 'ledger'; } catch (e) {}
  showTab(startTab === 'jobs' || startTab === 'quotes' ? startTab : 'ledger');
  $('signout').addEventListener('click', P.signOut);
  load();
})();
