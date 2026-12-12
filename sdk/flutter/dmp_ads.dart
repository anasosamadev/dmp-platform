// DMP Ads — Flutter / Dart
// منصة «مصمم يبقى مبرمج»
//
// ضيف الملف في lib/dmp/dmp_ads.dart
// مفيش حزم خارجية: dart:io + dart:convert بس.
//
// الاستخدام:
//   DmpAds.init(apiKey: 'dmp_live_xxx', baseUrl: 'https://your-domain.com');
//   DmpBanner(placement: 'banner')

import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/material.dart';

class DmpAd {
  final String id;
  final String placement;
  final String format;
  final String title;
  final String body;
  final String? imageUrl;
  final String clickUrl;
  final String cta;
  final String impressionUrl;
  final String clickTrackUrl;

  DmpAd({
    required this.id,
    required this.placement,
    required this.format,
    required this.title,
    required this.body,
    required this.imageUrl,
    required this.clickUrl,
    required this.cta,
    required this.impressionUrl,
    required this.clickTrackUrl,
  });

  factory DmpAd.fromJson(Map<String, dynamic> ad, Map<String, dynamic> track) {
    return DmpAd(
      id: ad['id'] as String,
      placement: (ad['placement'] ?? '') as String,
      format: (ad['format'] ?? 'banner') as String,
      title: (ad['title'] ?? '') as String,
      body: (ad['body'] ?? '') as String,
      imageUrl: ad['image_url'] as String?,
      clickUrl: (ad['click_url'] ?? '') as String,
      cta: (ad['cta'] ?? 'اعرف أكتر') as String,
      impressionUrl: (track['impression'] ?? '') as String,
      clickTrackUrl: (track['click'] ?? '') as String,
    );
  }
}

class DmpAds {
  static String _key = '';
  static String _base = '';
  static String _session =
      'f_${DateTime.now().millisecondsSinceEpoch}_${Random().nextInt(99999)}';

  static void init({required String apiKey, required String baseUrl}) {
    _key = apiKey;
    _base = baseUrl.endsWith('/')
        ? baseUrl.substring(0, baseUrl.length - 1)
        : baseUrl;
  }

  static Future<Map<String, dynamic>?> _getJson(String url) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 8);
    try {
      final req = await client.getUrl(Uri.parse(url));
      req.headers.set('User-Agent', 'DMP-Flutter/1.0');
      final res = await req.close();
      if (res.statusCode < 200 || res.statusCode >= 300) return null;
      final body = await res.transform(utf8.decoder).join();
      return jsonDecode(body) as Map<String, dynamic>;
    } catch (_) {
      return null;
    } finally {
      client.close(force: true);
    }
  }

  /// بيرجع الإعلان النشط للموضع أو null.
  static Future<DmpAd?> load(String placement) async {
    if (_key.isEmpty) return null;
    final url = '$_base/api/v1/ad?key=${Uri.encodeComponent(_key)}'
        '&placement=${Uri.encodeComponent(placement)}&session=$_session';
    final json = await _getJson(url);
    if (json == null || json['ok'] != true || json['ad'] == null) return null;
    final ad = DmpAd.fromJson(
      Map<String, dynamic>.from(json['ad'] as Map),
      Map<String, dynamic>.from((json['track'] ?? {}) as Map),
    );
    impression(ad);
    return ad;
  }

  static Future<void> impression(DmpAd ad) async {
    if (ad.impressionUrl.isEmpty) return;
    await _getJson(ad.impressionUrl);
  }

  /// بيسجل النقرة ويرجع لينك الإعلان — افتحه بـurl_launcher عندك.
  static Future<String> click(DmpAd ad) async {
    if (ad.clickTrackUrl.isNotEmpty) await _getJson(ad.clickTrackUrl);
    return ad.clickUrl;
  }
}

/// ويدجت شريط إعلاني جاهز.
class DmpBanner extends StatefulWidget {
  final String placement;
  final void Function(DmpAd ad)? onLoaded;
  final void Function(String url)? onTap;
  final bool closable;

  const DmpBanner({
    super.key,
    this.placement = 'banner',
    this.onLoaded,
    this.onTap,
    this.closable = true,
  });

  @override
  State<DmpBanner> createState() => _DmpBannerState();
}

class _DmpBannerState extends State<DmpBanner> {
  DmpAd? _ad;
  bool _closed = false;

  @override
  void initState() {
    super.initState();
    DmpAds.load(widget.placement).then((ad) {
      if (!mounted || ad == null) return;
      setState(() => _ad = ad);
      widget.onLoaded?.call(ad);
    });
  }

  @override
  Widget build(BuildContext context) {
    final ad = _ad;
    if (ad == null || _closed) return const SizedBox.shrink();
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Container(
        margin: const EdgeInsets.all(10),
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: const Color(0xFFE6E8F2)),
        ),
        child: Row(
          children: [
            if (ad.imageUrl != null)
              ClipRRect(
                borderRadius: BorderRadius.circular(10),
                child: Image.network(
                  ad.imageUrl!,
                  width: 52,
                  height: 52,
                  fit: BoxFit.cover,
                  errorBuilder: (_, __, ___) => const SizedBox(width: 52, height: 52),
                ),
              ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    ad.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w800,
                      color: Color(0xFF0E1120),
                    ),
                  ),
                  if (ad.body.isNotEmpty)
                    Text(
                      ad.body,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, color: Color(0xFF6B7185)),
                    ),
                  const Text('إعلان', style: TextStyle(fontSize: 9.5, color: Color(0xFFA7ABBB))),
                ],
              ),
            ),
            TextButton(
              onPressed: () async {
                final url = await DmpAds.click(ad);
                if (widget.onTap != null) {
                  widget.onTap!(url);
                }
              },
              style: TextButton.styleFrom(
                backgroundColor: const Color(0xFF5B4BFF),
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
                padding: const EdgeInsets.symmetric(horizontal: 12),
              ),
              child: Text(ad.cta, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800)),
            ),
            if (widget.closable)
              IconButton(
                icon: const Icon(Icons.close, size: 16),
                onPressed: () => setState(() => _closed = true),
              ),
          ],
        ),
      ),
    );
  }
}
