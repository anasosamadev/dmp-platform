// DMP Ads — Android (Java)
// منصة «مصمم يبقى مبرمج»
//
// ضيف الملف في app/src/main/java/<package>/dmp/DmpAds.java
// مفيش أي مكتبات خارجية: HttpURLConnection + JSONObject بس.

package com.example.dmp;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class DmpAds {

    public interface Callback {
        void onLoaded(Ad ad);
    }

    public static class Ad {
        public String id;
        public String placement;
        public String format;
        public String title;
        public String body;
        public String imageUrl;
        public String clickUrl;
        public String cta;
        public String impressionUrl;
        public String clickTrackUrl;
    }

    private static String apiKey = "";
    private static String baseUrl = "";
    private static String session = "a_" + UUID.randomUUID().toString().substring(0, 12);

    private static final ExecutorService pool = Executors.newFixedThreadPool(2);
    private static final Handler main = new Handler(Looper.getMainLooper());

    public static void init(Context context, String key, String base) {
        apiKey = key;
        baseUrl = base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
        SharedPreferences prefs = context.getSharedPreferences("dmp_ads", Context.MODE_PRIVATE);
        String saved = prefs.getString("session", null);
        if (saved == null) {
            prefs.edit().putString("session", session).apply();
        } else {
            session = saved;
        }
    }

    public static void load(final String placement, final Callback callback) {
        if (apiKey.isEmpty()) {
            callback.onLoaded(null);
            return;
        }
        pool.execute(new Runnable() {
            @Override
            public void run() {
                Ad ad = null;
                try {
                    String url = baseUrl + "/api/v1/ad?key=" + Uri.encode(apiKey)
                            + "&placement=" + Uri.encode(placement) + "&session=" + session;
                    String body = get(url);
                    if (!body.isEmpty()) {
                        JSONObject json = new JSONObject(body);
                        if (json.optBoolean("ok") && !json.isNull("ad")) {
                            JSONObject a = json.getJSONObject("ad");
                            JSONObject track = json.optJSONObject("track");
                            ad = new Ad();
                            ad.id = a.getString("id");
                            ad.placement = a.optString("placement", placement);
                            ad.format = a.optString("format", "banner");
                            ad.title = a.optString("title", "");
                            ad.body = a.optString("body", "");
                            ad.imageUrl = a.optString("image_url", "");
                            ad.clickUrl = a.optString("click_url", "");
                            ad.cta = a.optString("cta", "اعرف أكتر");
                            ad.impressionUrl = track != null ? track.optString("impression", "") : "";
                            ad.clickTrackUrl = track != null ? track.optString("click", "") : "";
                            impression(ad);
                        }
                    }
                } catch (Exception ignored) {
                }
                final Ad result = ad;
                main.post(new Runnable() {
                    @Override
                    public void run() {
                        callback.onLoaded(result);
                    }
                });
            }
        });
    }

    public static void impression(final Ad ad) {
        if (ad == null || ad.impressionUrl == null || ad.impressionUrl.isEmpty()) return;
        pool.execute(new Runnable() {
            @Override
            public void run() {
                try { get(ad.impressionUrl); } catch (Exception ignored) { }
            }
        });
    }

    public static void click(final Context context, final Ad ad) {
        if (ad == null) return;
        pool.execute(new Runnable() {
            @Override
            public void run() {
                try { get(ad.clickTrackUrl); } catch (Exception ignored) { }
            }
        });
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(ad.clickUrl));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(i);
        } catch (Exception ignored) { }
    }

    private static String get(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(8000);
        conn.setRequestMethod("GET");
        conn.setRequestProperty("User-Agent", "DMP-Android/1.0");
        try {
            if (conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) return "";
            BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            return sb.toString();
        } finally {
            conn.disconnect();
        }
    }
}
