#!/usr/bin/env python3
"""Build same-origin lightning.json from NOAA GOES-19 GLM flashes.

GitHub Pages can list and download the public noaa-goes19 S3 objects (CORS is
open), but 15–60 minutes of full-disk NetCDF is tens of megabytes. This script
keeps only flashes near Great South Bay so the map stays fast on phones.
Never invents strikes: an empty flashes list means none were detected.
"""
from __future__ import annotations

import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "lightning.json"
BUCKET = "https://noaa-goes19.s3.amazonaws.com"
PREFIX = "GLM-L2-LCFA"
UA = "GSBBay/1.0 (crscott2@users.noreply.github.com)"
# Mouth of Browns River (USGS Brown Creek Mouth at Sayville).
CENTER_LAT = 40.7194
CENTER_LON = -73.0683
RADIUS_MI = 120.0
WINDOW_MIN = 60
RETRIES = 3
TIMEOUT = 45


def fetch(url: str) -> bytes:
    last = None
    for i in range(RETRIES):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return resp.read()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last = exc
            time.sleep(1.5 * (i + 1))
    raise RuntimeError(f"fetch failed {url}: {last}")


def list_keys(prefix: str) -> list[str]:
    keys: list[str] = []
    token = None
    while True:
        url = f"{BUCKET}/?list-type=2&prefix={prefix}&max-keys=1000"
        if token:
            url += "&continuation-token=" + urllib.parse.quote(token)
        root = ET.fromstring(fetch(url))
        ns = root.tag.split("}")[0].strip("{") if root.tag.startswith("{") else ""

        def tag(name: str) -> str:
            return f"{{{ns}}}{name}" if ns else name

        for node in root.findall(tag("Contents")):
            key = node.find(tag("Key"))
            if key is not None and key.text:
                keys.append(key.text)
        trunc = node_text(root, tag("IsTruncated"))
        token = node_text(root, tag("NextContinuationToken")) if trunc == "true" else None
        if not token:
            break
    return keys


def node_text(root: ET.Element, tag: str) -> str | None:
    el = root.find(tag)
    return el.text if el is not None else None


def miles(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 3958.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def key_start_utc(key: str) -> datetime | None:
    # OR_GLM-L2-LCFA_G19_sYYYYJJJHHMMSSt_e...
    marker = "_s"
    i = key.find(marker)
    if i < 0:
        return None
    stamp = key[i + 2 : i + 16]
    if len(stamp) < 13 or not stamp[:13].isdigit():
        return None
    year = int(stamp[0:4])
    doy = int(stamp[4:7])
    hour = int(stamp[7:9])
    minute = int(stamp[9:11])
    second = int(stamp[11:13])
    return datetime(year, 1, 1, tzinfo=timezone.utc) + timedelta(
        days=doy - 1, hours=hour, minutes=minute, seconds=second
    )


def parse_flashes(raw: bytes, cutoff: datetime) -> list[dict]:
    import netCDF4
    import numpy as np

    tmp = Path("/tmp/gsb-glm.nc")
    tmp.write_bytes(raw)
    ds = netCDF4.Dataset(tmp)
    try:
        lats = np.array(ds.variables["flash_lat"][:], dtype=float)
        lons = np.array(ds.variables["flash_lon"][:], dtype=float)
        if lats.size == 0:
            return []
        quality = np.array(ds.variables["flash_quality_flag"][:], dtype=float)
        energy = np.array(ds.variables["flash_energy"][:], dtype=float)
        offset = ds.variables["flash_time_offset_of_first_event"]
        # netCDF4 applies scale/offset; values are seconds from the units epoch.
        times = offset[:]
        units = getattr(offset, "units", "")
        epoch = datetime(2000, 1, 1, 12, tzinfo=timezone.utc)
        if "seconds since" in units:
            stamp = units.split("seconds since", 1)[1].strip()
            try:
                epoch = datetime.fromisoformat(stamp.replace(" ", "T")).replace(tzinfo=timezone.utc)
            except ValueError:
                pass
        out = []
        for i in range(lats.size):
            if quality[i] not in (0, 0.0):
                continue
            lat = float(lats[i])
            lon = float(lons[i])
            if not math.isfinite(lat) or not math.isfinite(lon):
                continue
            dist = miles(CENTER_LAT, CENTER_LON, lat, lon)
            if dist > RADIUS_MI:
                continue
            t = epoch + timedelta(seconds=float(times[i]))
            if t < cutoff:
                continue
            out.append(
                {
                    "lat": round(lat, 4),
                    "lon": round(lon, 4),
                    "t": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "mi": round(dist, 1),
                    "e": float(energy[i]) if math.isfinite(float(energy[i])) else None,
                }
            )
        return out
    finally:
        ds.close()


def main() -> int:
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(minutes=WINDOW_MIN)
    hours = {now.replace(minute=0, second=0, microsecond=0)}
    hours.add((now - timedelta(hours=1)).replace(minute=0, second=0, microsecond=0))
    hours.add((cutoff).replace(minute=0, second=0, microsecond=0))

    keys: list[str] = []
    errors: list[str] = []
    for hour in sorted(hours):
        prefix = f"{PREFIX}/{hour.year}/{hour.timetuple().tm_yday:03d}/{hour.hour:02d}/"
        try:
            keys.extend(list_keys(prefix))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"list {prefix}: {exc}")

    selected = []
    for key in sorted(set(keys)):
        start = key_start_utc(key)
        if start is None:
            continue
        if start >= cutoff - timedelta(seconds=20) and start <= now + timedelta(minutes=2):
            selected.append(key)

    flashes: list[dict] = []
    parsed = 0
    for key in selected:
        try:
            flashes.extend(parse_flashes(fetch(f"{BUCKET}/{key}"), cutoff))
            parsed += 1
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{key}: {exc}")

    flashes.sort(key=lambda f: f["t"])
    payload = {
        "ok": parsed > 0 or not selected,
        "source": "NOAA GOES-19 GLM-L2-LCFA",
        "satellite": "GOES-19",
        "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "windowMin": WINDOW_MIN,
        "center": {"lat": CENTER_LAT, "lon": CENTER_LON},
        "radiusMi": RADIUS_MI,
        "filesListed": len(selected),
        "filesParsed": parsed,
        "count": len(flashes),
        "flashes": flashes,
    }
    if errors:
        payload["errors"] = errors[:12]
        if parsed == 0 and selected:
            payload["ok"] = False
    OUT.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    print(
        f"wrote {OUT.name}: {len(flashes)} flashes from {parsed}/{len(selected)} files"
        + (f" ({len(errors)} errors)" if errors else "")
    )
    return 0 if payload["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
