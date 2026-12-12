<?php
/**
 * DMP Ads — PHP
 * منصة «مصمم يبقى مبرمج»
 *
 * ضيف الملف في مشروعك، وبعدها:
 *
 *   require 'dmp/DmpAds.php';
 *   $ads = new DmpAds('dmp_live_xxx', 'https://your-domain.com');
 *   $ad  = $ads->getAd('banner');
 *   if ($ad) { echo $ads->render($ad); }
 *
 * الكاش 60 ثانية افتراضيًا عشان السرعة وتقليل الطلبات.
 */

class DmpAds
{
    private string $apiKey;
    private string $baseUrl;
    private string $session;
    private int $cacheSeconds;

    public function __construct(string $apiKey, string $baseUrl, int $cacheSeconds = 60)
    {
        $this->apiKey = $apiKey;
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->cacheSeconds = $cacheSeconds;

        if (session_status() === PHP_SESSION_NONE) {
            @session_start();
        }
        if (empty($_SESSION['dmp_session'])) {
            $_SESSION['dmp_session'] = 'w_' . bin2hex(random_bytes(6));
        }
        $this->session = $_SESSION['dmp_session'];
    }

    /** بيرجع الإعلان النشط أو null */
    public function getAd(string $placement = 'banner'): ?array
    {
        $cacheKey = 'dmp_' . md5($this->apiKey . '|' . $placement);
        $cached = $this->cacheGet($cacheKey);
        if ($cached !== null) {
            return $cached ?: null;
        }

        $url = $this->baseUrl . '/api/v1/ad?' . http_build_query([
            'key' => $this->apiKey,
            'placement' => $placement,
            'session' => $this->session,
        ]);

        $json = $this->httpGet($url);
        $data = $json ? json_decode($json, true) : null;
        $ad = ($data && !empty($data['ok']) && !empty($data['ad'])) ? $data['ad'] : null;

        if ($ad) {
            $ad['_impression_url'] = $data['track']['impression'] ?? '';
            $ad['_click_url'] = $data['track']['click'] ?? '';
        }

        $this->cacheSet($cacheKey, $ad ?: false);
        return $ad;
    }

    /** HTML جاهز للإعلان */
    public function render(?array $ad): string
    {
        if (!$ad) {
            return '';
        }
        $title = htmlspecialchars($ad['title'] ?? '', ENT_QUOTES, 'UTF-8');
        $body = htmlspecialchars($ad['body'] ?? '', ENT_QUOTES, 'UTF-8');
        $cta = htmlspecialchars($ad['cta'] ?? 'اعرف أكتر', ENT_QUOTES, 'UTF-8');
        $img = htmlspecialchars($ad['image_url'] ?? '', ENT_QUOTES, 'UTF-8');
        $href = htmlspecialchars($ad['_click_url'] ?: ($ad['click_url'] ?? '#'), ENT_QUOTES, 'UTF-8');

        return '<a class="dmp-ad" dir="rtl" href="' . $href . '" target="_blank" rel="noopener" '
            . 'style="display:flex;gap:12px;align-items:center;padding:12px;background:#fff;'
            . 'border:1px solid #e6e8f2;border-radius:14px;text-decoration:none;font-family:sans-serif">'
            . ($img ? '<img src="' . $img . '" alt="" style="width:52px;height:52px;border-radius:10px;object-fit:cover">' : '')
            . '<span style="flex:1"><b style="display:block;color:#0e1120;font-size:14px">' . $title . '</b>'
            . '<span style="color:#6b7185;font-size:12.5px">' . $body . '</span></span>'
            . '<span style="background:#5b4bff;color:#fff;padding:8px 14px;border-radius:9px;font-weight:700;font-size:12.5px">' . $cta . '</span>'
            . '</a>';
    }

    // ------------------------------------------------------------- helpers
    private function httpGet(string $url): ?string
    {
        if (function_exists('curl_init')) {
            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT => 5,
                CURLOPT_USERAGENT => 'DMP-PHP/1.0',
            ]);
            $out = curl_exec($ch);
            curl_close($ch);
            return $out === false ? null : (string) $out;
        }
        $ctx = stream_context_create(['http' => ['timeout' => 5, 'header' => "User-Agent: DMP-PHP/1.0\r\n"]]);
        $out = @file_get_contents($url, false, $ctx);
        return $out === false ? null : $out;
    }

    private function cacheGet(string $key)
    {
        $file = sys_get_temp_dir() . '/' . $key . '.json';
        if (!is_file($file) || (time() - filemtime($file)) > $this->cacheSeconds) {
            return null;
        }
        $raw = @file_get_contents($file);
        return $raw === false ? null : json_decode($raw, true);
    }

    private function cacheSet(string $key, $value): void
    {
        @file_put_contents(sys_get_temp_dir() . '/' . $key . '.json', json_encode($value));
    }
}
