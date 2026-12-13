/*!
 * DMP Ads — مكتبة الويب (JavaScript)
 * منصة «مصمم يبقى مبرمج»
 * نسخة 1.0 — من غير أي اعتماديات.
 *
 * التركيب:
 *   <script src="https://<domain>/sdk/web/dmp-ads.js"
 *           data-key="dmp_live_xxx" data-placement="banner"></script>
 *
 * أو يدويًا:
 *   DMPAds.mount({ key: 'dmp_live_xxx', placement: 'banner', container: '#slot' });
 */
(function (global) {
  'use strict';

  var SCRIPT = document.currentScript;
  var BASE = (SCRIPT && SCRIPT.src ? new URL(SCRIPT.src, location.href).origin : location.origin);

  var STATE = {
    key: null,
    base: BASE,
    session: null,
    mounted: {},
  };

  function sessionId() {
    if (STATE.session) return STATE.session;
    try {
      var k = 'dmp_session';
      var v = sessionStorage.getItem(k);
      if (!v) {
        v = 's_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
        sessionStorage.setItem(k, v);
      }
      STATE.session = v;
    } catch (e) {
      STATE.session = 's_' + Math.random().toString(36).slice(2);
    }
    return STATE.session;
  }

  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  function css() {
    if (document.getElementById('dmp-ads-css')) return;
    var s = document.createElement('style');
    s.id = 'dmp-ads-css';
    s.textContent = [
      '.dmp-ad{font-family:"Noto Sans Arabic","Cairo","Segoe UI",Tahoma,sans-serif;direction:rtl;text-align:right;box-sizing:border-box;color:#0e1120}',
      '.dmp-ad *{box-sizing:border-box;margin:0;padding:0}',
      '.dmp-banner{position:fixed;inset-inline:0;bottom:0;z-index:2147483000;display:flex;align-items:center;gap:12px;padding:10px 14px;background:#fff;border-top:1px solid #e6e8f2;box-shadow:0 -8px 24px -14px rgba(16,20,40,.35);min-height:64px}',
      '.dmp-banner.dmp-inline{position:relative;inset:auto;border:1px solid #e6e8f2;border-radius:14px;box-shadow:none}',
      '.dmp-banner img{width:132px;height:64px;border-radius:10px;object-fit:cover;flex:none;background:#eef0f7}',
      '.dmp-banner.dmp-inline img{width:120px;height:60px}',
      '.dmp-card img{width:52px;height:52px;border-radius:10px;object-fit:cover;flex:none;background:#eef0f7}',
      '@media (max-width:480px){.dmp-banner img{width:96px;height:56px}}',
      '.dmp-banner .dmp-txt,.dmp-card .dmp-txt{min-width:0;flex:1;overflow:hidden}',
      '.dmp-banner .dmp-title,.dmp-card .dmp-title{font-size:14px;font-weight:800;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dmp-banner .dmp-body,.dmp-card .dmp-body{font-size:12.5px;color:#6b7185;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dmp-cta{flex:none;height:34px;padding:0 14px;border:0;border-radius:9px;background:#5b4bff;color:#fff;font-weight:800;font-size:12.5px;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;text-decoration:none}',
      '.dmp-cta:hover{background:#4436d6}',
      '.dmp-x{flex:none;width:26px;height:26px;border-radius:8px;border:0;background:#f4f5fb;color:#6b7185;cursor:pointer;font-size:13px;line-height:1;font-family:inherit}',
      '.dmp-x:hover{background:#e6e8f2;color:#0e1120}',
      '.dmp-label{position:absolute;top:6px;inset-inline-end:8px;font-size:9.5px;color:#a7abbb;letter-spacing:.4px}',
      '.dmp-card{position:relative;display:flex;gap:12px;align-items:center;padding:14px;background:#fff;border:1px solid #e6e8f2;border-radius:14px}',
      '.dmp-side{position:relative;display:flex;flex-direction:column;gap:10px;padding:16px;background:#fff;border:1px solid #e6e8f2;border-radius:14px;text-align:center;align-items:center}',
      '.dmp-side img{width:100%;height:110px;border-radius:10px}',
      '.dmp-side .dmp-title{font-size:15px;font-weight:800}',
      '.dmp-side .dmp-body{font-size:12.5px;color:#6b7185;line-height:1.6}',
      '.dmp-overlay{position:fixed;inset:0;z-index:2147483100;background:rgba(11,16,32,.62);display:flex;align-items:center;justify-content:center;padding:20px;animation:dmpfade .2s ease}',
      '@keyframes dmpfade{from{opacity:0}}',
      '.dmp-modal{position:relative;width:100%;max-width:360px;background:#fff;border-radius:18px;padding:18px;text-align:center;box-shadow:0 30px 60px -20px rgba(0,0,0,.5)}',
      '.dmp-modal img{width:100%;max-height:180px;object-fit:cover;border-radius:12px;margin-bottom:12px}',
      '.dmp-modal .dmp-title{font-size:17px;font-weight:800;margin-bottom:6px}',
      '.dmp-modal .dmp-body{font-size:13.5px;color:#6b7185;line-height:1.7;margin-bottom:14px}',
      '.dmp-modal .dmp-cta{width:100%;height:42px;font-size:14px;justify-content:center}',
      '.dmp-modal .dmp-x{position:absolute;top:10px;inset-inline-start:10px}',
    ].join('\n');
    document.head.appendChild(s);
  }

  function fetchJSON(url) {
    return fetch(url, { credentials: 'omit', cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('dmp_http_' + r.status);
      return r.json();
    });
  }

  /** تحميل الإعلان النشط لموضع معين */
  function load(placement, key) {
    key = key || STATE.key;
    if (!key) return Promise.reject(new Error('DMPAds: مفيش مفتاح API'));
    var url =
      STATE.base + '/api/v1/ad?key=' + encodeURIComponent(key) +
      '&placement=' + encodeURIComponent(placement || '') +
      '&session=' + encodeURIComponent(sessionId());
    return fetchJSON(url).then(function (d) { return d && d.ad ? d : null; });
  }

  function impression(payload) {
    if (!payload || !payload.track) return;
    var img = new Image(1, 1);
    img.src = payload.track.impression + '&_=' + Date.now();
  }

  function openAd(payload) {
    if (!payload || !payload.ad) return;
    var w = window.open(payload.track.click, '_blank', 'noopener');
    if (!w) location.href = payload.track.click;
  }

  function renderBanner(payload, container, opts) {
    var ad = payload.ad;
    var box = el('div', 'dmp-ad dmp-banner' + (container ? ' dmp-inline' : ''));
    box.setAttribute('data-dmp', ad.id);
    if (!container) document.body.style.paddingBottom = '76px';

    var img = ad.image_url ? el('img') : el('div');
    if (ad.image_url) { img.src = ad.image_url; img.alt = ''; }
    else { img.style.cssText = 'width:52px;height:52px;border-radius:10px;background:linear-gradient(135deg,#5b4bff,#00b894);flex:none'; }

    var txt = el('div', 'dmp-txt');
    txt.appendChild(el('div', 'dmp-title', escapeHtml(ad.title)));
    if (ad.body) txt.appendChild(el('div', 'dmp-body', escapeHtml(ad.body)));

    var cta = el('a', 'dmp-cta', escapeHtml(ad.cta || 'اعرف أكتر'));
    cta.href = payload.track.click;
    cta.target = '_blank';
    cta.rel = 'noopener';
    cta.addEventListener('click', function () { openAd(payload); });
    cta.addEventListener('click', function (e) { e.preventDefault(); });

    box.appendChild(img);
    box.appendChild(txt);
    box.appendChild(cta);

    if (!opts || opts.closable !== false) {
      var x = el('button', 'dmp-x', '✕');
      x.setAttribute('aria-label', 'إغلاق الإعلان');
      x.addEventListener('click', function () {
        box.remove();
        if (!container) document.body.style.paddingBottom = '';
      });
      box.appendChild(x);
    }

    (container ? container : document.body).appendChild(box);
    impression(payload);
    return box;
  }

  function renderCard(payload, container, opts) {
    var ad = payload.ad;
    var box = el('div', 'dmp-ad dmp-card');
    box.setAttribute('data-dmp', ad.id);
    var img = ad.image_url ? el('img') : el('div');
    if (ad.image_url) { img.src = ad.image_url; img.alt = ''; }
    else { img.style.cssText = 'width:52px;height:52px;border-radius:10px;background:linear-gradient(135deg,#5b4bff,#00b894);flex:none'; }
    var txt = el('div', 'dmp-txt');
    txt.appendChild(el('div', 'dmp-title', escapeHtml(ad.title)));
    if (ad.body) txt.appendChild(el('div', 'dmp-body', escapeHtml(ad.body)));
    var cta = el('a', 'dmp-cta', escapeHtml(ad.cta || 'اعرف أكتر'));
    cta.href = payload.track.click;
    cta.target = '_blank';
    cta.rel = 'noopener';
    cta.addEventListener('click', function (e) { e.preventDefault(); openAd(payload); });
    box.appendChild(img); box.appendChild(txt); box.appendChild(cta);
    box.appendChild(el('span', 'dmp-label', 'إعلان'));
    if (container) container.appendChild(box);
    else document.body.appendChild(box);
    impression(payload);
    return box;
  }

  function renderSidebar(payload, container) {
    var ad = payload.ad;
    var box = el('div', 'dmp-ad dmp-side');
    box.setAttribute('data-dmp', ad.id);
    if (ad.image_url) { var i = el('img'); i.src = ad.image_url; i.alt = ''; box.appendChild(i); }
    box.appendChild(el('div', 'dmp-title', escapeHtml(ad.title)));
    if (ad.body) box.appendChild(el('div', 'dmp-body', escapeHtml(ad.body)));
    var cta = el('a', 'dmp-cta', escapeHtml(ad.cta || 'اعرف أكتر'));
    cta.href = payload.track.click;
    cta.target = '_blank';
    cta.rel = 'noopener';
    cta.addEventListener('click', function (e) { e.preventDefault(); openAd(payload); });
    box.appendChild(cta);
    box.appendChild(el('span', 'dmp-label', 'إعلان'));
    if (container) container.appendChild(box);
    else document.body.appendChild(box);
    impression(payload);
    return box;
  }

  function renderOverlay(payload, opts) {
    var ad = payload.ad;
    var wrap = el('div', 'dmp-ad dmp-overlay');
    var modal = el('div', 'dmp-modal');
    if (ad.image_url) { var i = el('img'); i.src = ad.image_url; i.alt = ''; modal.appendChild(i); }
    modal.appendChild(el('div', 'dmp-title', escapeHtml(ad.title)));
    if (ad.body) modal.appendChild(el('div', 'dmp-body', escapeHtml(ad.body)));
    var cta = el('a', 'dmp-cta', escapeHtml(ad.cta || 'اعرف أكتر'));
    cta.href = payload.track.click;
    cta.target = '_blank';
    cta.rel = 'noopener';
    cta.addEventListener('click', function (e) { e.preventDefault(); openAd(payload); });
    modal.appendChild(cta);
    if (!opts || opts.closable !== false) {
      var x = el('button', 'dmp-x', '✕');
      x.setAttribute('aria-label', 'إغلاق');
      x.addEventListener('click', function () { wrap.remove(); if (opts && opts.onClose) opts.onClose(); });
      modal.appendChild(x);
    }
    wrap.appendChild(modal);
    document.body.appendChild(wrap);
    impression(payload);
    return wrap;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function render(payload, placement, container, opts) {
    if (!payload || !payload.ad) return null;
    css();
    var format = payload.ad.format;
    if (placement === 'banner' || format === 'banner') return renderBanner(payload, container, opts);
    if (placement === 'sidebar' || format === 'sidebar') return renderSidebar(payload, container);
    if (placement === 'native_card' || format === 'card') return renderCard(payload, container, opts);
    if (format === 'interstitial' || format === 'fullscreen') return renderOverlay(payload, opts);
    return renderCard(payload, container, opts);
  }

  var API = {
    init: function (opts) {
      STATE.key = opts.key;
      if (opts.baseUrl) STATE.base = String(opts.baseUrl).replace(/\/$/, '');
      return API;
    },
    load: load,
    impression: impression,
    click: openAd,
    render: render,
    sessionId: sessionId,
    /** يركّب إعلان في عنصر (أو يضيفه للصفحة) ويرجع العنصر */
    mount: function (opts) {
      opts = opts || {};
      var key = opts.key || STATE.key;
      if (key) STATE.key = key;
      var placement = opts.placement || 'banner';
      var container = opts.container
        ? typeof opts.container === 'string'
          ? document.querySelector(opts.container)
          : opts.container
        : null;
      return load(placement, key)
        .then(function (payload) {
          if (!payload) {
            if (opts.onEmpty) opts.onEmpty();
            return null;
          }
          var node = render(payload, placement, container, opts);
          if (opts.onLoaded) opts.onLoaded(payload.ad);
          return node;
        })
        .catch(function (err) {
          if (opts.onError) opts.onError(err);
          return null;
        });
    },
    /** إعلان بعد صفقة / شاشة كاملة: ناديه في اللحظة اللي تحب */
    show: function (placement, opts) {
      return API.mount(Object.assign({}, opts, { placement: placement || 'after_deal' }));
    },
  };

  global.DMPAds = API;

  // التركيب التلقائي من تاج الـscript
  if (SCRIPT && SCRIPT.getAttribute && SCRIPT.getAttribute('data-key')) {
    var autoPlacement = SCRIPT.getAttribute('data-placement') || 'banner';
    var autoContainer = SCRIPT.getAttribute('data-container');
    API.init({ key: SCRIPT.getAttribute('data-key'), baseUrl: SCRIPT.getAttribute('data-base') || undefined });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        API.mount({ placement: autoPlacement, container: autoContainer });
      });
    } else {
      API.mount({ placement: autoPlacement, container: autoContainer });
    }
  }
})(window);
