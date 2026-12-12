/* «مصمم يبقى مبرمج» — أدوات الواجهة المشتركة */
(function (global) {
  'use strict';

  const state = { csrf: null, user: null, scope: 'client' };

  const HOME = {
    admin: '/admin/dashboard.html',
    advertiser: '/client/advertiser.html',
    publisher: '/client/dashboard.html',
  };

  function homeFor(role) {
    return HOME[role] || '/client/login.html';
  }

  /** المسار بيحدد التطبيق: بوابة الإدارة ولا تطبيق العملاء */
  function isAdminApp() {
    return location.pathname.startsWith('/admin');
  }

  function loginPath() {
    return isAdminApp() ? '/admin/login.html' : '/client/login.html';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(path, opts) {
    opts = opts || {};
    const headers = {};
    let body;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    if (state.csrf) headers['x-csrf'] = state.csrf;
    const res = await fetch(path, {
      method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body,
      credentials: 'same-origin',
    });
    let data = null;
    const text = await res.text();
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error)) || 'خطأ في الاتصال بالسيرفر');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    if (data && data.csrf) state.csrf = data.csrf;
    return data;
  }

  async function loadMe() {
    try {
      const d = await api('/api/me');
      state.csrf = d.csrf;
      state.user = d.user;
      state.scope = d.scope || 'client';
      return d.user;
    } catch {
      state.user = null;
      return null;
    }
  }

  async function requireUser(role) {
    const u = await loadMe();
    if (!u) {
      location.replace(loginPath() + '?next=' + encodeURIComponent(location.pathname + location.search));
      return null;
    }
    if (role === 'admin' && (u.role !== 'admin' || state.scope !== 'admin')) {
      location.replace(state.scope === 'admin' ? '/admin/login.html' : '/client/login.html');
      return null;
    }
    if (role && role !== 'admin' && u.role !== role) {
      location.replace(homeFor(u.role));
      return null;
    }
    return u;
  }

  function toast(msg, type) {
    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    const t = document.createElement('div');
    t.className = 'toast ' + (type || '');
    t.textContent = msg;
    wrap.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity .3s, transform .3s';
      t.style.opacity = '0';
      t.style.transform = 'translateY(6px)';
      setTimeout(() => t.remove(), 320);
    }, 3400);
  }

  function fmt(n) {
    n = Number(n || 0);
    return n.toLocaleString('en-US');
  }

  /** فلوس: الرقم جاي بالجنيه (مش قروش) */
  function egp(n) {
    const v = Number(n || 0);
    return v.toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' ج.م';
  }

  async function copy(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      toast(label ? label + ' اتنسخ' : 'اتنسخ', 'ok');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('اتنسخ', 'ok');
    }
  }

  function modal(html) {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = '<div class="modal ' + (html.size === 'lg' ? 'modal-lg' : '') + '">' + html.body + '</div>';
    document.body.appendChild(back);
    back.addEventListener('mousedown', (e) => { if (e.target === back) back.remove(); });
    back.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => back.remove()));
    return back;
  }

  function tabify(root) {
    const tabs = root.querySelectorAll('.tab');
    tabs.forEach((t) => {
      t.addEventListener('click', () => {
        tabs.forEach((x) => x.classList.toggle('active', x === t));
        root.querySelectorAll('[data-pane]').forEach((p) => {
          p.classList.toggle('hidden', p.dataset.pane !== t.dataset.tab);
        });
      });
    });
  }

  async function logout() {
    const target = loginPath();
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    location.replace(target);
  }

  function bars(series) {
    if (!series || !series.length) return '';
    const max = Math.max(1, ...series.map((d) => Number(d.impressions || 0)));
    return series
      .map((d) => {
        const h = Math.round((Number(d.impressions || 0) / max) * 100);
        const c = Math.round((Number(d.clicks || 0) / max) * 100);
        return `<div class="b" data-tip="${esc(d.day)}: ${fmt(d.impressions)} ظهور · ${fmt(d.clicks)} نقرة"><i style="height:${Math.max(3, h)}%"></i><i class="clk" style="height:${Math.max(2, c)}%"></i></div>`;
      })
      .join('');
  }

  function initials(name) {
    return String(name || '؟').trim().charAt(0);
  }

  global.DMP = { state, api, esc, loadMe, requireUser, homeFor, loginPath, isAdminApp, toast, fmt, egp, copy, modal, tabify, logout, bars, initials };
})(window);
