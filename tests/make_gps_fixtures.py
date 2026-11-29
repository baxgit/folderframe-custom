"""Create the tiny GPS test photos in tests/fixtures (needs Pillow and pillow-heif): python3 tests/make_gps_fixtures.py tests/fixtures"""
import sys
from fractions import Fraction
from PIL import Image
import pillow_heif
pillow_heif.register_heif_opener()

def rat(x):
    return Fraction(x).limit_denominator(10000)

def dms(value):
    value = abs(value)
    d = int(value); m = int((value - d) * 60); s = (value - d - m / 60) * 3600
    return (rat(d), rat(m), rat(s))

def exif_with_gps(lat, lon, pad=0):
    im = Image.new('RGB', (64, 48), (200, 120, 40))
    ex = Image.Exif()
    ex[0x010F] = 'Test'  # Make
    if pad: ex[0x010E] = 'x' * pad  # ImageDescription, pushes the GPS block further into the file
    gps = ex.get_ifd(0x8825)
    gps[1] = 'N' if lat >= 0 else 'S'; gps[2] = dms(lat)
    gps[3] = 'E' if lon >= 0 else 'W'; gps[4] = dms(lon)
    return im, ex

out = sys.argv[1]
# Keswick, Cumbria (54.6013 N, 3.1347 W)
im, ex = exif_with_gps(54.6013, -3.1347); im.save(f'{out}/keswick.jpg', exif=ex)
# Paris (48.8566 N, 2.3522 E) with a big padded EXIF
im, ex = exif_with_gps(48.8566, 2.3522, pad=3000); im.save(f'{out}/paris.heic', exif=ex)
im, ex = exif_with_gps(-33.8688, 151.2093); im.save(f'{out}/sydney.heic', exif=ex)
# no GPS
Image.new('RGB', (64, 48)).save(f'{out}/nogps.jpg')
im = Image.new('RGB', (64, 48)); ex = Image.Exif(); ex[0x010F] = 'Test'; im.save(f'{out}/nogps.heic', exif=ex)
# null island
im, ex = exif_with_gps(0.0, 0.0); im.save(f'{out}/null.jpg', exif=ex)
print('ok')
