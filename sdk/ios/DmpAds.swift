// DMP Ads — iOS (Swift)
// منصة «مصمم يبقى مبرمج»
//
// ضيف الملف في مشروع Xcode، وبعدها:
//
//   DmpAds.shared.configure(apiKey: "dmp_live_xxx", baseURL: "https://your-domain.com")
//   DmpAds.shared.load(placement: "banner") { ad in
//       guard let ad else { return }
//       titleLabel.text = ad.title
//   }
//
// Swift 5+ · URLSession بس، من غير أي مكتبات.

import Foundation
import UIKit

public struct DmpAd: Decodable {
    public let id: String
    public let placement: String
    public let format: String
    public let title: String
    public let body: String?
    public let imageUrl: String?
    public let clickUrl: String
    public let cta: String

    enum CodingKeys: String, CodingKey {
        case id, placement, format, title, body, cta
        case imageUrl = "image_url"
        case clickUrl = "click_url"
    }
}

private struct DmpPayload: Decodable {
    let ok: Bool
    let ad: DmpAd?
    let reason: String?
    let track: DmpTrack?
}

private struct DmpTrack: Decodable {
    let impression: String
    let click: String
}

public final class DmpAds {
    public static let shared = DmpAds()

    private var apiKey = ""
    private var baseURL = ""
    private let sessionId = "i_\(UUID().uuidString.prefix(12))"
    private let session = URLSession.shared

    public func configure(apiKey: String, baseURL: String) {
        self.apiKey = apiKey
        self.baseURL = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
    }

    /// بيرجع الإعلان النشط للموضع أو nil.
    public func load(placement: String, completion: @escaping (DmpAd?) -> Void) {
        guard !apiKey.isEmpty,
              var comps = URLComponents(string: "\(baseURL)/api/v1/ad") else {
            completion(nil); return
        }
        comps.queryItems = [
            URLQueryItem(name: "key", value: apiKey),
            URLQueryItem(name: "placement", value: placement),
            URLQueryItem(name: "session", value: sessionId),
        ]
        guard let url = comps.url else { completion(nil); return }

        session.dataTask(with: url) { [weak self] data, _, _ in
            guard let data,
                  let payload = try? JSONDecoder().decode(DmpPayload.self, from: data),
                  payload.ok, let ad = payload.ad else {
                DispatchQueue.main.async { completion(nil) }
                return
            }
            if let track = payload.track { self?.ping(track.impression) }
            DispatchQueue.main.async { completion(ad) }
        }.resume()
    }

    /// بيسجل النقرة ويفتح لينك الإعلان.
    public func click(_ ad: DmpAd, track: String) {
        ping(track)
        if let url = URL(string: ad.clickUrl) {
            UIApplication.shared.open(url)
        }
    }

    private func ping(_ urlString: String) {
        guard let url = URL(string: urlString) else { return }
        session.dataTask(with: url).resume()
    }
}
