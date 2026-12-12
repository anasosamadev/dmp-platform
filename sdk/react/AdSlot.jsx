/**
 * DMP Ads — React
 * منصة «مصمم يبقى مبرمج»
 *
 * الاستخدام:
 *   import { AdSlot } from './dmp/AdSlot';
 *   <AdSlot apiKey="dmp_live_xxx" placement="banner" />
 */
import { useEffect, useRef, useState } from 'react';

const DEFAULT_BASE = typeof window !== 'undefined' ? window.location.origin : '';

function sessionId() {
  if (typeof window === 'undefined') return null;
  try {
    const k = 'dmp_session';
    let v = window.sessionStorage.getItem(k);
    if (!v) {
      v = 's_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      window.sessionStorage.setItem(k, v);
    }
    return v;
  } catch {
    return null;
  }
}

/** هوك: بيرجع الإعلان النشط لموضع معين */
export function useAd({ apiKey, placement, baseUrl }) {
  const [ad, setAd] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!apiKey || !placement) return;
    let alive = true;
    const base = (baseUrl || DEFAULT_BASE || '').replace(/\/$/, '');
    const url = `${base}/api/v1/ad?key=${encodeURIComponent(apiKey)}&placement=${encodeURIComponent(placement)}&session=${encodeURIComponent(sessionId() || '')}`;

    fetch(url, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('dmp_http_' + r.status))))
      .then((d) => {
        if (!alive) return;
        setAd(d && d.ad ? d : null);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError(e);
        setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [apiKey, placement, baseUrl]);

  return { ad, loading, error };
}

function recordImpression(ad, baseUrl) {
  if (!ad) return;
  const base = (baseUrl || DEFAULT_BASE || '').replace(/\/$/, '');
  const url = `${base}/api/v1/events`;
  // keepalive عشان الطلب يكمل لو المستخدم قفل الصفحة
  try {
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ad._key, ad_id: ad.id, type: 'impression', session: sessionId() }),
      keepalive: true,
    });
  } catch {
    const img = new Image(1, 1);
    img.src = `${ad.track_impression}${ad.track_impression.includes('?') ? '&' : '?'}_=${Date.now()}`;
  }
}

const styles = {
  banner: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '10px 14px',
    background: '#fff',
    border: '1px solid #e6e8f2',
    borderRadius: 14,
    direction: 'rtl',
    fontFamily: '"Noto Sans Arabic", "Cairo", Tahoma, sans-serif',
  },
  card: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    background: '#fff',
    border: '1px solid #e6e8f2',
    borderRadius: 14,
    direction: 'rtl',
    fontFamily: '"Noto Sans Arabic", "Cairo", Tahoma, sans-serif',
  },
  img: { width: 52, height: 52, borderRadius: 10, objectFit: 'cover', flex: 'none', background: '#eef0f7' },
  txt: { minWidth: 0, flex: 1, textAlign: 'right' },
  title: { fontSize: 14, fontWeight: 800, color: '#0e1120', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  body: { fontSize: 12.5, color: '#6b7185', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  cta: {
    flex: 'none',
    height: 34,
    padding: '0 14px',
    borderRadius: 9,
    background: '#5b4bff',
    color: '#fff',
    fontWeight: 800,
    fontSize: 12.5,
    display: 'inline-flex',
    alignItems: 'center',
    textDecoration: 'none',
  },
  label: { fontSize: 9.5, color: '#a7abbb' },
};

/**
 * كومبوننت الإعلان.
 * placement: banner | native_card | sidebar | after_deal | fullscreen
 */
export function AdSlot({ apiKey, placement = 'banner', baseUrl, closable = true, onLoaded }) {
  const base = (baseUrl || DEFAULT_BASE || '').replace(/\/$/, '');
  const { ad: payload, loading } = useAd({ apiKey, placement, baseUrl });
  const [closed, setClosed] = useState(false);
  const seen = useRef(false);

  useEffect(() => {
    if (!payload || seen.current) return;
    seen.current = true;
    const ad = { ...payload.ad, _key: apiKey, track_impression: payload.track.impression };
    recordImpression(ad, baseUrl);
    if (onLoaded) onLoaded(payload.ad);
  }, [payload, apiKey, baseUrl, onLoaded]);

  if (loading || !payload || closed) return null;

  const ad = payload.ad;
  const open = (e) => {
    e.preventDefault();
    window.open(payload.track.click, '_blank', 'noopener');
  };

  if (placement === 'after_deal' || placement === 'fullscreen') {
    return (
      <div
        style={{
          position: 'fixed', inset: 0, background: 'rgba(11,16,32,.62)', display: 'flex',
          alignItems: 'center', justifyContent: 'center', padding: 20, zIndex: 2147483100,
          direction: 'rtl', fontFamily: '"Noto Sans Arabic", Tahoma, sans-serif',
        }}
      >
        <div style={{ position: 'relative', width: '100%', maxWidth: 360, background: '#fff', borderRadius: 18, padding: 18, textAlign: 'center' }}>
          {closable && (
            <button onClick={() => setClosed(true)} aria-label="إغلاق" style={{ position: 'absolute', top: 10, left: 10, width: 26, height: 26, borderRadius: 8, border: 0, background: '#f4f5fb', cursor: 'pointer' }}>✕</button>
          )}
          {ad.image_url && <img src={ad.image_url} alt="" style={{ width: '100%', maxHeight: 180, objectFit: 'cover', borderRadius: 12, marginBottom: 12 }} />}
          <div style={{ fontSize: 17, fontWeight: 800, color: '#0e1120', marginBottom: 6 }}>{ad.title}</div>
          {ad.body && <div style={{ fontSize: 13.5, color: '#6b7185', lineHeight: 1.7, marginBottom: 14 }}>{ad.body}</div>}
          <a href={payload.track.click} onClick={open} target="_blank" rel="noopener" style={{ ...styles.cta, width: '100%', height: 42, justifyContent: 'center', fontSize: 14 }}>{ad.cta}</a>
        </div>
      </div>
    );
  }

  const box = placement === 'native_card' || placement === 'sidebar' ? styles.card : styles.banner;
  return (
    <div style={box} data-dmp={ad.id}>
      {ad.image_url ? <img src={ad.image_url} alt="" style={styles.img} /> : <div style={{ ...styles.img, background: 'linear-gradient(135deg,#5b4bff,#00b894)' }} />}
      <div style={styles.txt}>
        <div style={styles.title}>{ad.title}</div>
        {ad.body && <div style={styles.body}>{ad.body}</div>}
        <div style={styles.label}>إعلان</div>
      </div>
      <a href={payload.track.click} onClick={open} target="_blank" rel="noopener" style={styles.cta}>{ad.cta}</a>
      {closable && (
        <button onClick={() => setClosed(true)} aria-label="إغلاق" style={{ width: 26, height: 26, borderRadius: 8, border: 0, background: '#f4f5fb', cursor: 'pointer', flex: 'none' }}>✕</button>
      )}
    </div>
  );
}

export default AdSlot;
