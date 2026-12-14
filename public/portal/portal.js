// Client page: sign in, look at preview drawings, pay, download.
(function () {
  var P = Portal, $ = P.$, el = P.el;
  var justPaid = /[?&]paid=1/.test(location.search);
  var polls = 0;

  function load() {
    P.api('GET', 'jobs').then(render).catch(function (e) {
      if (e.status === 401) P.signIn(load);
      else $('jobs').replaceChildren(el('p', { class: 'msg err', text: e.message }));
    });
  }

  function render(d) {
    $('who').classList.remove('hide');
    $('who-email').textContent = d.email;
    var notice = $('notice'), box = $('jobs');
    notice.replaceChildren();
    if (justPaid) {
      var waiting = d.jobs.some(function (j) { return !j.paid; });
      notice.appendChild(el('div', { class: 'banner' + (waiting ? ' wait' : ''), text: waiting
        ? 'Thank you. Your payment is being confirmed. Your files unlock here by themselves, usually within a minute.'
        : 'Thank you! Payment received. Your files are ready to download.' }));
      if (waiting && polls++ < 12) setTimeout(load, 4000);
    }
    var quotes = (d.myQuotes || []).map(function (s) { return quoteCard(s, d); });
    if (!d.jobs.length && !quotes.length) {
      box.replaceChildren(el('div', { class: 'card' }, [el('p', { text: 'No drawings are posted for ' + d.email + ' yet. They will appear here as soon as your project is finished.' }),
        el('p', { class: 'lead', text: 'If you were expecting some, please check that this is the email address you gave us, or call us.' })]));
      return;
    }
    box.replaceChildren.apply(box, d.jobs.map(function (j) { return jobCard(j, d); }).concat(quotes));
  }

  // A quote the client signed, before any drawings exist: where the project stands and what to do next.
  function quoteCard(s, d) {
    function step(text, sub) { return el('li', {}, [el('div', { text: text })].concat(sub ? [sub] : [])); }
    return el('section', { class: 'card' }, [
      el('div', { class: 'jobhead' }, [
        el('div', {}, [el('h2', { text: s.address }), el('div', { class: 'sub', text: 'Quote signed ' + new Date(s.signedAt).toLocaleDateString() + (s.number ? ' · #' + s.number : '') })]),
        el('span', { class: 'badge wait', text: 'In progress' }),
      ]),
      el('p', {}, [el('a', { class: 'btn ghost small', href: s.sheet, target: '_blank', rel: 'noopener', text: 'View your signed quote' })]),
      el('h3', { text: 'What happens next' }),
      el('ol', { class: 'steps' }, [
        step('Pay the 20% deposit of ' + P.money(s.depositCents) + '. It is due before the project starts.',
          d.payNote ? el('p', { class: 'paynote', text: d.payNote }) : el('p', { class: 'sub', text: 'We will send you the payment details. You can also call or email us for them.' })),
        step('We contact you to schedule the site visit, then measure the building.'),
        step('Your drawings are posted on this page and we email you.'),
        step('You preview them, pay the balance, and download the PDF and DWG files here.'),
      ]),
      el('p', { class: 'sub', text: 'Quote total ' + P.money(s.totalCents) + '. If you already paid the deposit, thank you: there is nothing more to do until we contact you.' }),
    ]);
  }

  function jobCard(j, d) {
    var pdfs = j.files.filter(function (f) { return f.pages > 0; });
    var card = el('section', { class: 'card' }, [
      el('div', { class: 'jobhead' }, [
        el('div', {}, [el('h2', { text: j.address }), el('div', { class: 'sub', text: 'Prepared for ' + j.clientName })]),
        j.paid ? el('span', { class: 'badge paid', text: 'Paid' })
          : j.pending ? el('span', { class: 'badge wait', text: 'Payment processing' })
          : el('span', { class: 'badge due', text: 'Balance due' }),
      ]),
    ]);

    if (pdfs.length) {
      card.appendChild(el('h3', { text: 'Preview drawings' }));
      if (!j.paid) card.appendChild(el('p', { class: 'sub', text: 'Tap a drawing to look through it. Previews are watermarked pictures of the finished sheets. The clean PDF and the DWG (CAD) files unlock after payment.' }));
      pdfs.forEach(function (f) { card.appendChild(previewBlock(f)); });
    }

    card.appendChild(el('h3', { text: j.paid ? 'Your files' : 'Final files (unlock after payment)' }));
    if (!j.files.length) card.appendChild(el('p', { class: 'lead', text: 'Files are being prepared.' }));
    var list = el('ul', { class: 'files' });
    j.files.forEach(function (f) {
      list.appendChild(el('li', {}, [
        el('div', {}, [el('div', { class: 'fname', text: f.name }), el('div', { class: 'sub', text: P.size(f.size) })]),
        f.locked ? el('span', { class: 'lock', text: '🔒 Locked' })
          : el('button', { class: 'btn small', type: 'button', text: 'Download', onclick: function (ev) { download(f, ev.currentTarget); } }),
      ]));
    });
    card.appendChild(list);

    if (!j.paid) card.appendChild(payBox(j, d));
    return card;
  }

  function previewBlock(f) {
    var pages = el('div', { class: 'pages hide' });
    var btn = el('button', { class: 'btn ghost wide', type: 'button', 'aria-expanded': 'false',
      text: 'View ' + f.name + ' (' + f.pages + (f.pages === 1 ? ' page)' : ' pages)') });
    btn.addEventListener('click', function () {
      if (!pages.childNodes.length) {
        for (var n = 1; n <= f.pages; n++) {
          pages.appendChild(el('p', { class: 'pagecap', text: 'Page ' + n + ' of ' + f.pages }));
          pages.appendChild(el('img', { src: '/api/files/' + encodeURIComponent(f.id) + '/preview/' + n, loading: 'lazy', draggable: 'false',
            alt: f.name + ', preview page ' + n, oncontextmenu: function (ev) { ev.preventDefault(); } }));
        }
      }
      var open = pages.classList.toggle('hide') === false;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    return el('div', { style: 'margin-bottom:10px' }, [btn, pages]);
  }

  function payBox(j, d) {
    var msg = el('p', { class: 'msg', role: 'status' });
    var box = el('div', { class: 'paybox' }, [
      el('div', { class: 'sub', text: 'Balance due to unlock the final PDF and DWG files' }),
      el('div', { class: 'amount', text: P.money(j.amountCents) }),
    ]);
    var card = d.cardPayments && j.amountCents >= 50;
    var pct = d.cardFeePercent || 0;
    var fee = Math.ceil(j.amountCents * pct / 100);
    box.appendChild(el('div', { class: 'free' }, [
      el('div', { class: 'freehead', text: 'Recommended: pay us directly, no fee' }),
      el('p', { text: 'Zelle, Venmo, PayPal, check or bank transfer (ACH) cost you nothing extra. Your files are released once we confirm your payment has arrived.' }),
      d.payNote ? el('p', { class: 'paynote', text: d.payNote })
        : el('p', { class: 'sub', text: 'Call or email us for the payment details.' }),
      el('p', { class: 'sub', text: 'After you pay, there is nothing else to do. We confirm the payment, unlock your files, and email you. If you do not hear from us within one business day, call or email us.' }),
    ]));
    if (j.pending) {
      box.appendChild(el('p', { text: 'Your payment is being processed. The files unlock here by themselves when it arrives.' }));
    } else if (card) {
      box.appendChild(el('div', { class: 'sub', style: 'margin-top:14px', text: 'Or pay by credit or debit card. A ' + pct + '% card processing fee is added, paid by you: ' +
        P.money(j.amountCents) + ' + ' + P.money(fee) + ' fee = ' + P.money(j.amountCents + fee) + '.' }));
      box.appendChild(el('p', { style: 'margin-top:8px' }, [el('button', { class: 'btn ghost wide', type: 'button', text: 'Pay ' + P.money(j.amountCents + fee) + ' by card', onclick: function (ev) {
        var b = ev.currentTarget;
        b.disabled = true;
        P.say(msg, 'Opening the secure payment page…');
        P.api('POST', 'jobs/' + encodeURIComponent(j.id) + '/checkout', {}).then(function (r) { location.href = r.url; })
          .catch(function (e) { P.say(msg, e.message, 'err'); b.disabled = false; });
      } })]));
      box.appendChild(el('div', { class: 'sub', text: 'Card payments are handled by Stripe. Your files unlock right away.' }));
    }
    box.appendChild(msg);
    return box;
  }

  function download(f, btn) {
    btn.disabled = true;
    P.api('POST', 'files/' + encodeURIComponent(f.id) + '/link', {}).then(function (r) {
      location.href = r.url;
    }).catch(function (e) { alert(e.message); }).then(function () { setTimeout(function () { btn.disabled = false; }, 1500); });
  }

  $('signout').addEventListener('click', P.signOut);
  load();
})();
