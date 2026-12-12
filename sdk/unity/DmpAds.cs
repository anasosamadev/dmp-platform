// DMP Ads — Unity (C#)
// منصة «مصمم يبقى مبرمج»
//
// التركيب:
//   1) حط الملف ده في Assets/Scripts/
//   2) DmpAds.Init("dmp_live_xxx");
//   3) DmpAds.ShowBanner("banner");   أو   DmpAds.Show("after_deal", ad => {...});
//
// بيعتمد على UnityEngine.UI (موجود في أي مشروع Unity حديث).

using System;
using System.Collections;
using UnityEngine;
using UnityEngine.Networking;
using UnityEngine.UI;

[Serializable]
public class DmpAd
{
    public string id;
    public string placement;
    public string format;
    public string title;
    public string body;
    public string image_url;
    public string click_url;
    public string cta;
}

[Serializable]
public class DmpPayload
{
    public bool ok;
    public DmpAd ad;
    public string reason;
    public DmpTrack track;
}

[Serializable]
public class DmpTrack
{
    public string impression;
    public string click;
    public string @event;
}

public class DmpAds : MonoBehaviour
{
    private static DmpAds _instance;
    private static string _key;
    private static string _base;

    private Canvas _canvas;
    private GameObject _bannerRoot;
    private Texture2D _tex;
    private static string _session;

    public static void Init(string apiKey, string baseUrl = null)
    {
        _key = apiKey;
        _base = string.IsNullOrEmpty(baseUrl) ? "https://your-domain.com" : baseUrl.TrimEnd('/');
        _session = "u_" + Guid.NewGuid().ToString("N").Substring(0, 12);

        if (_instance == null)
        {
            var go = new GameObject("DmpAds");
            DontDestroyOnLoad(go);
            _instance = go.AddComponent<DmpAds>();
        }
    }

    public static string BaseUrl => _base;

    // ---------------------------------------------------------------- API

    /// <summary>بيحمّل الإعلان النشط لموضع معين.</summary>
    public static void Show(string placement, Action<DmpAd> onLoaded)
    {
        if (_instance == null) { Debug.LogWarning("DmpAds: نادي Init الأول"); return; }
        _instance.StartCoroutine(_instance.Fetch(placement, onLoaded));
    }

    /// <summary>شريط أسفل الشاشة (banner).</summary>
    public static void ShowBanner(string placement = "banner")
    {
        Show(placement, ad => { if (ad != null) _instance.RenderBanner(ad); });
    }

    /// <summary>شاشة كاملة (after_deal / fullscreen) — بيستخدم نفس الشريط بشكل أوضح.</summary>
    public static void ShowInterstitial(string placement = "after_deal", Action<DmpAd> onLoaded = null)
    {
        Show(placement, ad => { if (ad != null) _instance.RenderBanner(ad); if (onLoaded != null) onLoaded(ad); });
    }

    /// <summary>تسجيل الظهور.</summary>
    public static void Impression(DmpAd ad)
    {
        if (ad == null || _instance == null) return;
        _instance.StartCoroutine(_instance.Ping($"{_base}/api/v1/i/{ad.id}.gif?s={_session}"));
    }

    /// <summary>تسجيل النقرة وفتح صفحة الإعلان.</summary>
    public static void Click(DmpAd ad)
    {
        if (ad == null || _instance == null) return;
        _instance.StartCoroutine(_instance.Ping($"{_base}/api/v1/c/{ad.id}?s={_session}"));
        Application.OpenURL(ad.click_url);
    }

    // ------------------------------------------------------------ internal

    private IEnumerator Fetch(string placement, Action<DmpAd> onLoaded)
    {
        string url = $"{_base}/api/v1/ad?key={UnityWebRequest.EscapeURL(_key)}&placement={placement}&session={_session}";
        using (var req = UnityWebRequest.Get(url))
        {
            req.timeout = 10;
            yield return req.SendWebRequest();

            if (req.result != UnityWebRequest.Result.Success)
            {
                Debug.LogWarning("DmpAds: فشل تحميل الإعلان — " + req.error);
                if (onLoaded != null) onLoaded(null);
                yield break;
            }

            DmpPayload p = null;
            try { p = JsonUtility.FromJson<DmpPayload>(req.downloadHandler.text); }
            catch (Exception e) { Debug.LogWarning("DmpAds: JSON غير متوقع — " + e.Message); }

            if (p == null || !p.ok || p.ad == null)
            {
                if (onLoaded != null) onLoaded(null);
                yield break;
            }

            Impression(p.ad);
            if (onLoaded != null) onLoaded(p.ad);
        }
    }

    private IEnumerator Ping(string url)
    {
        using (var req = UnityWebRequest.Get(url))
        {
            req.timeout = 8;
            yield return req.SendWebRequest();
        }
    }

    private IEnumerator LoadTexture(string url, Action<Texture2D> done)
    {
        using (var req = UnityWebRequestTexture.GetTexture(url))
        {
            req.timeout = 10;
            yield return req.SendWebRequest();
            if (req.result != UnityWebRequest.Result.Success) { done(null); yield break; }
            done(DownloadHandlerTexture.GetContent(req));
        }
    }

    private void RenderBanner(DmpAd ad)
    {
        if (_canvas == null) BuildCanvas();
        if (_bannerRoot != null) Destroy(_bannerRoot);

        _bannerRoot = new GameObject("DmpBanner", typeof(RectTransform));
        _bannerRoot.transform.SetParent(_canvas.transform, false);

        var rt = (RectTransform)_bannerRoot.transform;
        rt.anchorMin = new Vector2(0, 0);
        rt.anchorMax = new Vector2(1, 0);
        rt.pivot = new Vector2(0.5f, 0);
        rt.anchoredPosition = new Vector2(0, 8);
        rt.sizeDelta = new Vector2(-24, 84);

        var bg = _bannerRoot.AddComponent<Image>();
        bg.color = Color.white;

        var title = NewText(_bannerRoot.transform, ad.title, 18, FontStyle.Bold, new Vector2(150, 40));
        title.alignment = TextAnchor.MiddleRight;

        if (!string.IsNullOrEmpty(ad.body))
        {
            var body = NewText(_bannerRoot.transform, ad.body, 14, FontStyle.Normal, new Vector2(150, 28));
            body.alignment = TextAnchor.MiddleRight;
            body.color = new Color(0.42f, 0.44f, 0.52f);
        }

        var cta = NewText(_bannerRoot.transform, ad.cta ?? "اعرف أكتر", 15, FontStyle.Bold, new Vector2(120, 40));
        cta.alignment = TextAnchor.MiddleCenter;
        cta.color = Color.white;
        var ctaBg = cta.gameObject.AddComponent<Image>();
        ctaBg.color = new Color(0.357f, 0.294f, 1f);

        var btn = cta.gameObject.AddComponent<Button>();
        btn.onClick.AddListener(() => Click(ad));

        if (!string.IsNullOrEmpty(ad.image_url))
        {
            StartCoroutine(LoadTexture(ad.image_url, tex =>
            {
                if (tex == null || _bannerRoot == null) return;
                _tex = tex;
                var imgGo = new GameObject("img", typeof(RectTransform));
                imgGo.transform.SetParent(_bannerRoot.transform, false);
                var img = imgGo.AddComponent<Image>();
                img.sprite = Sprite.Create(tex, new Rect(0, 0, tex.width, tex.height), new Vector2(0.5f, 0.5f));
                var irt = (RectTransform)imgGo.transform;
                irt.sizeDelta = new Vector2(64, 64);
                irt.anchorMin = irt.anchorMax = new Vector2(1, 0.5f);
                irt.anchoredPosition = new Vector2(-40, 0);
            }));
        }

        var close = NewText(_bannerRoot.transform, "✕", 16, FontStyle.Bold, new Vector2(30, 30));
        close.alignment = TextAnchor.MiddleCenter;
        var cbtn = close.gameObject.AddComponent<Button>();
        cbtn.onClick.AddListener(() => { if (_bannerRoot != null) Destroy(_bannerRoot); });
    }

    private Text NewText(Transform parent, string value, int size, FontStyle style, Vector2 dim)
    {
        var go = new GameObject("txt", typeof(RectTransform));
        go.transform.SetParent(parent, false);
        var t = go.AddComponent<Text>();
        t.text = value;
        t.fontSize = size;
        t.fontStyle = style;
        t.color = new Color(0.055f, 0.067f, 0.125f);
        t.font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
        if (t.font == null) t.font = Resources.GetBuiltinResource<Font>("Arial.ttf");
        t.horizontalOverflow = HorizontalWrapMode.Wrap;
        t.verticalOverflow = VerticalWrapMode.Truncate;
        var rt = (RectTransform)go.transform;
        rt.sizeDelta = dim;
        rt.anchorMin = rt.anchorMax = new Vector2(0, 0.5f);
        rt.anchoredPosition = new Vector2(80, 0);
        return t;
    }

    private void BuildCanvas()
    {
        var go = new GameObject("DmpCanvas", typeof(RectTransform));
        go.transform.SetParent(transform, false);
        _canvas = go.AddComponent<Canvas>();
        _canvas.renderMode = RenderMode.ScreenSpaceOverlay;
        _canvas.sortingOrder = 32000;
        var scaler = go.AddComponent<CanvasScaler>();
        scaler.uiScaleMode = CanvasScaler.ScaleMode.ScaleWithScreenSize;
        scaler.referenceResolution = new Vector2(1080, 1920);
        go.AddComponent<GraphicRaycaster>();

        if (FindObjectOfType<UnityEngine.EventSystems.EventSystem>() == null)
        {
            var es = new GameObject("EventSystem");
            es.AddComponent<UnityEngine.EventSystems.EventSystem>();
            es.AddComponent<UnityEngine.EventSystems.StandaloneInputModule>();
        }
    }
}
