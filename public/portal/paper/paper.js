// Shows one job's invoice, receipt or attached quote as a PDF, for the owner and for the client of that job.
//   /portal/paper/?job=<id>&doc=invoice | receipt&n=<payment number> | quote
// The invoice and receipt are drawn here, in the same letterhead form as the paper quote.
(function () {
  var P = Portal, $ = P.$;
  var q = new URLSearchParams(location.search), jobId = q.get('job') || '', kind = q.get('doc') || 'invoice';
  var api = 'jobs/' + encodeURIComponent(jobId) + '/papers';
  var ZONE = 'America/Los_Angeles';

  function day(ms) { return new Date(ms).toLocaleDateString('en-US', { timeZone: ZONE }); }
  function us(s) { var p = s.split('-'); return (+p[1]) + '/' + (+p[2]) + '/' + p[0]; }
  function int(n) { return Math.round(n).toLocaleString('en-US'); }
  function cents(v) { return Math.round((Number(v) || 0) * 100); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function numberFor(d) {
    if (d.info && d.info.number) return d.info.number.replace(/^#/, '');
    var m = /^\s*(\d+)/.exec(d.address), u = /(?:#|\b(?:unit|suite|ste|apt)\b\.?)\s*([A-Za-z0-9]+)/i.exec(d.address);
    return m ? m[1] + (u ? u[1].toUpperCase() : '') : '';
  }

  // n = 0 for the invoice, or the payment number for a receipt.
  function buildPdf(d, n) {
    var doc = new window.jspdf.jsPDF({ unit: 'pt', format: 'letter' });
    var info = d.info || { rows: [] }, pay = n ? d.payments[n - 1] : null;
    var W = 612, H = 792, band = 31, L = band + 34, R = W - 38, navy = [10, 31, 61], grey = [91, 107, 130], red = [238, 17, 17], green = [20, 128, 74];
    for (var i = 0; i < 90; i++) { var t = i / 89; doc.setFillColor(Math.round(142 - 131 * t), Math.round(197 - 70 * t), Math.round(243 - 19 * t)); doc.rect(0, i * H / 90, band, H / 90 + 0.7, 'F'); }
    function txt(s, x, y, o) { doc.text(String(s == null ? '' : s), x, y, o || {}); }
    function font(style, size, color) { doc.setFont('helvetica', style); doc.setFontSize(size); doc.setTextColor.apply(doc, color || navy); }
    var word = pay ? 'RECEIPT' : 'INVOICE', num = numberFor(d) + (pay ? '-R' + n : '');

    font('bold', 36); txt('AS-BUILT', L, 66);
    font('normal', 9); txt('COMPANY', L + 2, 80, { charSpace: 8.6 });
    font('bold', 36, red); txt(word, R, 66, { align: 'right' });
    font('bold', 11); txt('#' + num, R, 82, { align: 'right' });
    var made = info.invoiceDate ? us(info.invoiceDate) : day(d.createdAt);
    font('bold', 9.5); txt('Date', L, 108); font('normal', 9.5); txt(pay ? day(pay.at) : made, L + 34, 108);
    if (!pay) { font('bold', 9.5); txt('Due', L, 121); font('normal', 9.5); txt(info.dueDate && info.dueDate !== info.invoiceDate ? us(info.dueDate) : 'Upon delivery', L + 34, 121); }

    var y = 150, ly, ry;
    font('normal', 8.5, grey); txt(pay ? 'Receipt from' : 'Invoice from', L, y); txt(pay ? 'Received from' : 'Invoice to', R, y, { align: 'right' });
    font('bold', 13); txt('As-Built Company', L, y + 16);
    font('normal', 9.5); ly = y + 30;
    ['Jonathan Chen', 'Lead As-Built Surveyor', '(626) 625-9247', 'jonathan@asbuiltcompany.com', 'www.asbuiltcompany.com'].forEach(function (s) { txt(s, L, ly); ly += 12.5; });
    if (info.type) { ly += 6; font('bold', 9.5); txt('Building:', L, ly); font('normal', 9.5); txt(info.type, L + 48, ly); ly += 12.5; }

    function right(lines, style, size) { font(style, size); lines.forEach(function (s) { doc.splitTextToSize(String(s), 250).forEach(function (p) { txt(p, R, ry, { align: 'right' }); ry += size + 3; }); }); }
    ry = y + 16; right([d.clientName], 'bold', 13); ry -= 2;
    right([info.company !== d.clientName ? info.company : '', d.clientEmail, info.phone].filter(Boolean).concat((info.billing || '').split(/\n/).filter(Boolean)), 'normal', 9.5);
    ry += 8; right(["Project's Address"], 'bold', 11.5); ry -= 1;
    var cut = d.address.indexOf(',');
    right(cut > 0 ? [d.address.slice(0, cut + 1), d.address.slice(cut + 1).trim()] : [d.address], 'normal', 9.5);
    ry += 4;
    [['Lot Sq. Ft.', info.lot], ['Building Sq. Ft.', info.building], ['Garage Sq. Ft.', info.garage]].forEach(function (f) {
      if (!f[1]) return; font('normal', 9.5); txt(int(f[1]) + ' sq.ft.', R, ry, { align: 'right' }); font('bold', 9.5); txt(f[0], R - 78, ry, { align: 'right' }); ry += 12.5; });

    // Line items. Money taken off is never a table line: it prints in the totals box. If the job total was changed
    // after the quote, the difference prints there too, so the numbers always add up to the job total.
    var rows = info.rows.filter(function (r) { return !(r.amount < 0); }), off = info.rows.filter(function (r) { return r.amount < 0; });
    if (!rows.length) rows = [{ desc: 'As-built drawings', base: '', rate: '', qty: '', extra: '', amount: d.totalCents / 100 }];
    var gross = rows.reduce(function (s, r) { return s + cents(r.amount); }, 0);
    var discount = 0, change = 0;
    off.forEach(function (r) { if (/discount/i.test(r.desc)) discount += cents(r.amount); else change += cents(r.amount); });
    change += d.totalCents - gross - discount - change;

    var ty = Math.max(ly, ry) + 14, cols = [L + 6, L + 160, L + 222, L + 372, L + 422];
    doc.setFillColor(85, 172, 238); doc.rect(L, ty, R - L, 22, 'F');
    font('bold', 8.5, [255, 255, 255]);
    ['DESCRIPTION', 'BASE PRICE', '$/ S.F.', 'SQ. FT.', 'Extra'].forEach(function (h, k) { txt(h, cols[k], ty + 14.5); }); txt('AMOUNT', R - 6, ty + 14.5, { align: 'right' });
    ty += 22; doc.setDrawColor(200, 210, 225); doc.setLineWidth(0.6);

    // The bottom block is placed from the foot of the page up; blank ruled rows fill the gap.
    var terms = [];
    if (pay) terms.push({ t: 'This receipt confirms payment received by As-Built Company. Thank you.', b: true });
    else if (d.owedCents) {
      terms.push({ t: 'Final price would be calculated through the completed as-built drawings total sq. ft.', b: true, u: true });
      terms.push({ t: 'Pay by Zelle, Venmo, PayPal, bank transfer, or check made out to ' + d.checkPayee + '.' });
      terms.push({ t: 'Payment codes are in your client account: www.asbuiltcompany.com/portal' });
      (d.payNote || '').split(/\n/).forEach(function (s) { if (s.trim()) doc.splitTextToSize(s.trim(), R - L - 20).forEach(function (p) { terms.push({ t: p }); }); });
    }
    var extra = (discount ? 1 : 0) + (change ? 1 : 0);
    var thanksY = H - 34, termsTop = thanksY - 18 - terms.length * 13, totalsTop = termsTop - 100 - (extra ? 22 * (extra + (pay ? 0 : 1)) : 0);
    // Long lists get tighter rows so everything stays on one page.
    var rowH = Math.max(11, Math.min(23, (totalsTop - 6 - ty) / rows.length)), size = Math.min(9.5, rowH - 2), base = rowH / 2 + size * 0.35;
    rows.forEach(function (r) {
      var free = !r.base && !r.rate && !r.qty && !r.extra;
      function fit(s, x, w, fs) { s = String(s || '').replace(/\s+/g, ' '); font('normal', fs); while (fs > 5 && doc.getTextWidth(s) > w) { fs -= 0.25; font('normal', fs); } txt(s, x, ty + base); }
      fit(r.desc, cols[0], free ? R - L - 90 : 148, size);
      [r.base, r.rate, r.qty, r.extra].forEach(function (c, k) { fit(c, cols[k + 1], cols[k + 2] ? cols[k + 2] - cols[k + 1] - 6 : 38, Math.min(9, size)); });
      font('normal', size); if (r.amount != null) txt(P.money(cents(r.amount)), R - 6, ty + base, { align: 'right' });
      ty += rowH; doc.line(L, ty, R, ty);
    });
    while (ty + 23 <= totalsTop - 6) { ty += 23; doc.line(L, ty, R, ty); }

    var got = pay ? d.payments.slice(0, n).reduce(function (s, p) { return s + p.cents; }, 0) : d.paidCents, bal = Math.max(0, d.totalCents - got);
    font('bold', 11); txt(pay ? 'PAYMENT RECEIVED' : 'INVOICE TOTAL', L, totalsTop + 22);
    font('bold', 27); txt(P.money(pay ? pay.cents : d.totalCents), L, totalsTop + 52);
    if (pay) { font('normal', 9.5); txt((!pay.method || pay.method === 'other' || pay.method === 'manual' ? 'Paid on ' : 'Paid by ' + cap(pay.method) + ' on ') + day(pay.at), L, totalsTop + 68); }
    var kx = R - 190, ky = totalsTop + 20;
    var k = [[pay ? 'INVOICE TOTAL' : extra ? 'SUBTOTAL' : 'TOTAL', P.money(gross)]];
    if (discount) k.push(['DISCOUNT', '-' + P.money(-discount), green]);
    if (change) k.push(['ADJUSTMENT', (change < 0 ? '-' : '+') + P.money(Math.abs(change))]);
    if (extra && !pay) k.push(['TOTAL', P.money(d.totalCents)]);
    k.push([pay ? 'PAID TO DATE' : 'PAID', P.money(got)], ['REMAINING BALANCE', P.money(bal), bal ? red : navy]);
    k.forEach(function (r, i) {
      var last = i === k.length - 1;
      font(last || r[2] ? 'bold' : 'normal', last ? 11 : 10, r[2]); txt(r[0], kx, ky); txt(r[1], R - 6, ky, { align: 'right' });
      ky += 8; doc.line(kx, ky, R, ky); ky += 14; });
    if (!bal && d.totalCents) { font('bold', 13, green); txt('PAID IN FULL', R - 6, ky + 4, { align: 'right' }); }

    var yy = termsTop + 10;
    terms.forEach(function (tm) { font(tm.b ? 'bold' : 'normal', 9.5); txt(tm.t, (L + R) / 2, yy, { align: 'center' });
      if (tm.u) { var w = doc.getTextWidth(tm.t); doc.setDrawColor(10, 31, 61); doc.line((L + R) / 2 - w / 2, yy + 1.8, (L + R) / 2 + w / 2, yy + 1.8); }
      yy += 13; });
    font('italic', 10); txt(d.clientName + ', we thank you so much for your business. We look forward to working with you again.', (L + R) / 2, thanksY, { align: 'center', maxWidth: R - L });
    return doc.output('arraybuffer');
  }

  function show(buf, title, filename) {
    document.title = title + ' | As-Built Company';
    $('title').textContent = title;
    $('save').href = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
    $('save').setAttribute('download', filename);
    $('save').classList.remove('hide');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    // pdf.js takes over the buffer it is given, so it gets a copy.
    return pdfjsLib.getDocument({ data: buf.slice(0) }).promise.then(function (pdf) {
      var chain = Promise.resolve();
      for (var i = 1; i <= Math.min(pdf.numPages, 30); i++) (function (n) {
        chain = chain.then(function () { return pdf.getPage(n); }).then(function (page) {
          var c = document.createElement('canvas'), v = page.getViewport({ scale: 2.5 });
          c.width = v.width; c.height = v.height;
          c.setAttribute('role', 'img'); c.setAttribute('aria-label', title + ', page ' + n);
          return page.render({ canvasContext: c.getContext('2d'), viewport: v, intent: 'print' }).promise.then(function () { $('sheet').appendChild(c); });
        });
      })(i);
      return chain;
    }).then(function () { P.say($('msg'), ''); $('print').classList.remove('hide'); });
  }

  $('print').addEventListener('click', function () { window.print(); });
  P.api('GET', api).then(function (d) {
    if (d.owner) { $('back').href = '/portal/admin/'; $('back').textContent = 'Back to the owner page'; }
    var safe = d.address.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (kind === 'quote') {
      return fetch('/api/' + api + '/quote', { credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) throw new Error('There is no quote for this project here.');
        return r.arrayBuffer();
      }).then(function (buf) { return show(buf, 'Quote', d.quoteName || 'Quote - ' + safe + ' - As-Built Company.pdf'); });
    }
    if (!window.jspdf) throw new Error('This page did not load fully. Please reload it.');
    var n = kind === 'receipt' ? Math.floor(Number(q.get('n')) || 1) : 0;
    if (n && !d.payments[n - 1]) throw new Error('There is no payment for this receipt.');
    var word = n ? 'Receipt' : 'Invoice';
    return show(buildPdf(d, n), word, word + (n && d.payments.length > 1 ? ' ' + n : '') + ' - ' + safe + ' - As-Built Company.pdf');
  }).catch(function (e) {
    P.say($('msg'), e.status === 401 ? 'Please sign in first, then open this again from your project.' : e.message || 'This could not be opened. Please try again.', 'err');
    if (e.status === 401) $('back').textContent = 'Sign in';
  });
})();
