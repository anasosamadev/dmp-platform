# DMP Ads — Godot (GDScript)
# منصة «مصمم يبقى مبرمج»
#
# ضيف الملف في المشروع، واعمله Autoload باسم DmpAds.
#
#   DmpAds.init("dmp_live_xxx", "https://your-domain.com")
#   var ad = await DmpAds.load_ad("banner")
#   if ad: DmpAds.click(ad)
#
# Godot 4.x

extends Node

var api_key: String = ""
var base_url: String = ""
var session: String = ""

func _ready() -> void:
	session = "g_%d_%d" % [Time.get_unix_time_from_system(), randi() % 100000]

func init(key: String, base: String) -> void:
	api_key = key
	base_url = base.trim_suffix("/")

func _get_json(url: String) -> Dictionary:
	var http := HTTPRequest.new()
	add_child(http)
	http.timeout = 8.0
	var err := http.request(url, ["User-Agent: DMP-Godot/1.0"])
	if err != OK:
		http.queue_free()
		return {}
	var res: Array = await http.request_completed
	http.queue_free()
	var body: PackedByteArray = res[3]
	if res[0] != HTTPRequest.RESULT_SUCCESS or res[1] < 200 or res[1] >= 300:
		return {}
	var parsed = JSON.parse_string(body.get_string_from_utf8())
	return parsed if parsed is Dictionary else {}

func load_ad(placement: String = "banner") -> Variant:
	if api_key.is_empty():
		return null
	var url := "%s/api/v1/ad?key=%s&placement=%s&session=%s" % [
		base_url, api_key.uri_encode(), placement.uri_encode(), session
	]
	var data := await _get_json(url)
	if data.is_empty() or not data.get("ok", false) or data.get("ad") == null:
		return null
	var ad: Dictionary = data["ad"]
	ad["_impression_url"] = data.get("track", {}).get("impression", "")
	ad["_click_url"] = data.get("track", {}).get("click", "")
	impression(ad)
	return ad

func impression(ad: Dictionary) -> void:
	var url: String = ad.get("_impression_url", "")
	if not url.is_empty():
		_get_json(url)

func click(ad: Dictionary) -> void:
	var track: String = ad.get("_click_url", "")
	if not track.is_empty():
		_get_json(track)
	OS.shell_open(ad.get("click_url", ""))
