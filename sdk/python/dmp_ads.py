"""DMP Ads — Python
منصة «مصمم يبقى مبرمج»

لألعاب Pygame وتطبيقات سطح المكتب.
من غير أي اعتماديات: urllib من المكتبة القياسية.

الاستخدام:
    from dmp_ads import DmpAds
    ads = DmpAds("dmp_live_xxx", base_url="https://your-domain.com")
    ad = ads.load("banner")
    if ad:
        print(ad["title"], ad["image_url"])
        ads.impression(ad)
"""
from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request

__version__ = "1.0.0"


class DmpAds:
    def __init__(self, api_key: str, base_url: str, session: str | None = None, timeout: int = 8):
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.session = session or f"p_{int(time.time())}_{random.randint(1000, 9999)}"

    # ------------------------------------------------------------------ core
    def _get(self, url: str) -> dict | None:
        req = urllib.request.Request(url, headers={"User-Agent": "DMP-Python/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                raw = res.read().decode("utf-8", "replace")
            return json.loads(raw) if raw.strip() else None
        except (urllib.error.URLError, ValueError, OSError):
            return None

    def load(self, placement: str = "banner") -> dict | None:
        """بيرجع dict فيه id/title/body/image_url/click_url/cta أو None."""
        query = urllib.parse.urlencode(
            {"key": self.api_key, "placement": placement, "session": self.session}
        )
        data = self._get(f"{self.base_url}/api/v1/ad?{query}")
        if not data or not data.get("ok") or not data.get("ad"):
            return None

        ad = dict(data["ad"])
        track = data.get("track") or {}
        ad["_impression_url"] = track.get("impression", "")
        ad["_click_url"] = track.get("click", "")
        self.impression(ad)
        return ad

    def impression(self, ad: dict) -> None:
        url = ad.get("_impression_url")
        if url:
            self._get(url)

    def click(self, ad: dict) -> str:
        """بيسجل النقرة ويرجع لينك الإعلان عشان تفتحه."""
        url = ad.get("_click_url")
        if url:
            self._get(url)
        return ad.get("click_url", "")

    def download_image(self, ad: dict, path: str) -> str | None:
        """بينزّل صورة الإعلان على الديسك (مفيد في Pygame)."""
        if not ad.get("image_url"):
            return None
        try:
            urllib.request.urlretrieve(ad["image_url"], path)
            return path
        except (urllib.error.URLError, OSError):
            return None
