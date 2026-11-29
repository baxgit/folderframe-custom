#!/usr/bin/env python3
"""Build vendor/places.json, the offline place-name list used by ?caption=location.

Source: GeoNames "cities1000" (places with 1,000+ people), taken from the CSV shipped inside the
`reverse_geocoder` Python package (rg_cities1000.csv). GeoNames data is licensed CC BY 4.0
(https://www.geonames.org/). Usage:

    pip download reverse_geocoder --no-deps -d /tmp/rg && tar -xzf /tmp/rg/reverse_geocoder-*.tar.gz -C /tmp/rg
    python3 custom/tools/build_places.py /tmp/rg/reverse_geocoder-1.5.1/reverse_geocoder/rg_cities1000.csv vendor/places.json

Output (JSON): numbers are stored as base64 little-endian typed arrays to keep the file small.
  lat / lon : Int16 arrays, degrees x 100 (about 1 km precision)
  ci        : Uint8 array, index into `cc` (country codes)
  ai        : Uint16 array, index into `admin` (first-level region names, for example "England")
  names     : place names, same order as the arrays
"""
import base64, csv, json, struct, sys


def pack(fmt, values):
    return base64.b64encode(struct.pack('<%d%s' % (len(values), fmt), *values)).decode('ascii')


def main(src, dest):
    rows = []
    with open(src, newline='', encoding='utf-8') as handle:
        for row in csv.DictReader(handle):
            try:
                lat, lon = float(row['lat']), float(row['lon'])
            except ValueError:
                continue
            name = (row['name'] or '').strip()
            if not name or not (-90 <= lat <= 90 and -180 <= lon <= 180):
                continue
            rows.append((round(lat * 100), round(lon * 100), name, (row['admin1'] or '').strip(), row['cc'].strip()))
    # Stable order keeps the output reproducible.
    rows.sort(key=lambda r: (r[4], r[0], r[1], r[2]))
    ccs = sorted({r[4] for r in rows})
    admins = sorted({r[3] for r in rows})
    cc_index = {cc: i for i, cc in enumerate(ccs)}
    admin_index = {a: i for i, a in enumerate(admins)}
    assert len(ccs) < 256 and len(admins) < 65536
    out = {
        'v': 1,
        'source': 'GeoNames cities1000 (CC BY 4.0, https://www.geonames.org/)',
        'count': len(rows),
        'cc': ccs,
        'admin': admins,
        'lat': pack('h', [r[0] for r in rows]),
        'lon': pack('h', [r[1] for r in rows]),
        'ci': pack('B', [cc_index[r[4]] for r in rows]),
        'ai': pack('H', [admin_index[r[3]] for r in rows]),
        'names': [r[2] for r in rows],
    }
    with open(dest, 'w', encoding='utf-8') as handle:
        json.dump(out, handle, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(rows)} places, {len(ccs)} countries, {len(admins)} regions')


if __name__ == '__main__':
    main(*sys.argv[1:3])
