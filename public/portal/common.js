// Shared by the client page (/portal/) and the owner page (/portal/admin/).
var Portal = (function () {
  function api(method, path, data) {
    var opt = { method: method, credentials: 'same-origin', headers: {} };
    if (data instanceof Blob) opt.body = data;
    else if (data !== undefined) { opt.body = JSON.stringify(data); opt.headers['Content-Type'] = 'application/json'; }
    return fetch('/api/' + path, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'Something went wrong. Please try again.'); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  function $(id) { return document.getElementById(id); }

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }

  function money(cents) {
    return '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function size(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }

  function say(node, text, kind) {
    node.textContent = text || '';
    node.className = 'msg' + (kind ? ' ' + kind : '');
  }

  // Two-step sign-in: email, then the 6-digit code from the email. Calls done() once signed in.
  function signIn(done) {
    var email = '';
    $('signin').classList.remove('hide');
    $('f-email').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var btn = $('b-email');
      email = $('email').value.trim();
      btn.disabled = true;
      say($('m-email'), 'Sending…');
      api('POST', 'auth/request', { email: email }).then(function () {
        $('f-email').classList.add('hide');
        $('f-code').classList.remove('hide');
        $('sent-to').textContent = email;
        $('code').focus();
      }).catch(function (e) { say($('m-email'), e.message, 'err'); }).then(function () { btn.disabled = false; });
    });
    $('f-code').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var btn = $('b-code');
      btn.disabled = true;
      say($('m-code'), 'Checking…');
      api('POST', 'auth/verify', { email: email, code: $('code').value }).then(function () {
        $('signin').classList.add('hide');
        done();
      }).catch(function (e) { say($('m-code'), e.message, 'err'); btn.disabled = false; });
    });
    $('again').addEventListener('click', function () {
      $('f-code').classList.add('hide');
      $('f-email').classList.remove('hide');
      $('code').value = '';
      say($('m-email'), '');
      say($('m-code'), '');
    });
  }

  // The paperwork buttons for one job, the same for the owner and the client: quote, invoice, one receipt per payment.
  function paperwork(j) {
    var p = j.papers || { quote: '', receipts: [] }, base = '/portal/paper/?job=' + encodeURIComponent(j.id) + '&doc=';
    function link(text, href) { return el('a', { class: 'btn ghost small', href: href, target: '_blank', rel: 'noopener', text: text }); }
    var row = [p.quote ? link('Quote', p.quote) : null, link('Invoice', base + 'invoice')];
    p.receipts.forEach(function (r, i) {
      row.push(link((p.receipts.length > 1 ? 'Receipt ' + (i + 1) : 'Receipt') + ' · ' + money(r.cents), base + 'receipt&n=' + (i + 1)));
    });
    return el('div', {}, [el('h3', { text: 'Paperwork' }), el('div', { class: 'row' }, row),
      p.receipts.length ? null : el('p', { class: 'sub', style: 'margin:8px 0 0', text: 'A receipt appears here after the first payment.' })]);
  }

  function signOut() {
    api('POST', 'auth/logout', {}).catch(function () {}).then(function () { location.reload(); });
  }

  return { api: api, $: $, el: el, money: money, size: size, say: say, signIn: signIn, signOut: signOut, paperwork: paperwork };
})();
