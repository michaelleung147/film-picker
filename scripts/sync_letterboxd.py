"""Fetch a Letterboxd diary RSS feed and merge it into data/diary.json.

The feed only holds the latest entries, so we keep every entry we've ever seen,
keyed by its guid. Only public diary data is stored: film, TMDB id, date, rating.
"""
import json, os, sys, urllib.request
import xml.etree.ElementTree as ET

USER = os.environ.get("LETTERBOXD_USER", "hybr1d191")
OUT = "data/diary.json"
NS = {"lb": "https://letterboxd.com", "tmdb": "https://themoviedb.org"}

req = urllib.request.Request(f"https://letterboxd.com/{USER}/rss/", headers={"User-Agent": "Mozilla/5.0 (compatible; film-picker-sync/1.0)"})
with urllib.request.urlopen(req, timeout=30) as r:
    root = ET.fromstring(r.read())

try:
    with open(OUT) as f:
        data = json.load(f)
except FileNotFoundError:
    data = {"user": USER, "entries": {}}

added = 0
for item in root.iter("item"):
    tmdb = item.findtext("tmdb:movieId", namespaces=NS)
    title = item.findtext("lb:filmTitle", namespaces=NS)
    if not tmdb or not title:
        continue  # lists and other non-diary items
    guid = item.findtext("guid") or f"{tmdb}-{item.findtext('lb:watchedDate', namespaces=NS)}"
    rating = item.findtext("lb:memberRating", namespaces=NS)
    entry = {
        "id": int(tmdb),
        "t": title,
        "y": int(item.findtext("lb:filmYear", namespaces=NS) or 0) or None,
        "d": item.findtext("lb:watchedDate", namespaces=NS),
        "r": float(rating) if rating else None,
        "rw": item.findtext("lb:rewatch", namespaces=NS) == "Yes",
        "lk": item.findtext("lb:memberLike", namespaces=NS) == "Yes",
    }
    if data["entries"].get(guid) != entry:
        data["entries"][guid] = entry
        added += 1

if added:
    os.makedirs("data", exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(data, f, indent=0, sort_keys=True)
print(f"{added} new or changed diary entries")
