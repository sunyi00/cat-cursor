"""Generate app / tray icons (black cat head with amber eyes and white sticker rim). Pure stdlib."""
import math
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'build')
os.makedirs(OUT_DIR, exist_ok=True)


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def ear_sd(px, py, tip_x, side):
    # Rounded triangle vertices in 256x256 icon space, centered on x=128.
    pts = [(128 + side * 24, 106), (tip_x, 42), (128 + side * 86, 134)]
    d = min(
        seg_dist(px, py, *pts[0], *pts[1]),
        seg_dist(px, py, *pts[1], *pts[2]),
        seg_dist(px, py, *pts[2], *pts[0]),
    )
    # Point-in-triangle via half planes
    cross = lambda ax, ay, bx, by: (bx - ax) * (py - ay) - (by - ay) * (px - ax)
    a = cross(*pts[0], *pts[1])
    b = cross(*pts[1], *pts[2])
    c = cross(*pts[2], *pts[0])
    inside = (a >= 0 and b >= 0 and c >= 0) or (a <= 0 and b <= 0 and c <= 0)
    signed = -d if inside else d
    return signed - 7.0  # round the corners by 7px


def smooth_min(a, b, k):
    h = max(k - abs(a - b), 0.0) / k
    return min(a, b) - h * h * k * 0.25


def sdf(px, py):
    # Head ellipse centered (128, 150) radii (80, 70)
    dx, dy = (px - 128) / 80.0, (py - 150) / 70.0
    head_d = (math.hypot(dx, dy) - 1.0) * 72.0
    d = head_d
    d = smooth_min(d, ear_sd(px, py, 58, -1), 10)
    d = smooth_min(d, ear_sd(px, py, 198, 1), 10)
    return d


def render_png(size):
    ss = 2
    w = size * ss
    scale = 256.0 / size
    rows = []
    for y in range(w):
        row = bytearray([0])
        py = (y + 0.5) * scale / ss
        for x in range(w):
            px = (x + 0.5) * scale / ss
            d = sdf(px, py)
            fur = (25, 26, 31)
            sticker = (246, 246, 243)
            eye = (239, 190, 74)
            pupil = (32, 23, 8)
            r, g, b, a = 0, 0, 0, 0.0
            # Outer sticker rim
            if d < 9.0:
                cov = max(0.0, min(1.0, (9.0 - d) / 1.2))
                r, g, b, a = sticker[0], sticker[1], sticker[2], cov
            if d < 0.0:
                cov = max(0.0, min(1.0, -d / 1.2))
                r, g, b, a = fur[0], fur[1], fur[2], cov
            # Golden eyes
            for ex in (96, 160):
                edx, edy = (px - ex) / 17.0, (py - 152.0) / 19.0
                ed = math.hypot(edx, edy)
                if ed <= 1.0:
                    cov = max(0.0, min(1.0, (1.0 - ed) * 17.0))
                    r = r * (1 - cov) + eye[0] * cov
                    g = g * (1 - cov) + eye[1] * cov
                    b = b * (1 - cov) + eye[2] * cov
                    a = max(a, cov)
                pdx = abs(px - ex) / 4.5
                if pdx <= 1.0 and abs(py - 152.0) < 13.0:
                    pcov = max(0.0, min(1.0, (1.0 - pdx) * 4.0))
                    r = r * (1 - pcov) + pupil[0] * pcov
                    g = g * (1 - pcov) + pupil[1] * pcov
                    b = b * (1 - pcov) + pupil[2] * pcov
            row.extend([int(r), int(g), int(b), int(a * 255)])
        rows.append(bytes(row))
    # Downsample ss
    if ss != 1:
        stride = 1 + size * ss * 4
        out_rows = []
        raw = b''.join(rows)
        for oy in range(size):
            buf = bytearray([0])
            for ox in range(size):
                acc = [0, 0, 0, 0]
                for sy in range(ss):
                    base = (oy * ss + sy) * stride + 1 + (ox * ss) * 4
                    for sx in range(ss):
                        off = base + sx * 4
                        for c in range(4):
                            acc[c] += raw[off + c]
                buf.extend(v // (ss * ss) for v in acc)
            out_rows.append(bytes(buf))
        rows = out_rows

    raw_data = b''.join(rows)

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw_data, 9)) + chunk(b'IEND', b'')


png256 = render_png(256)
png32 = render_png(32)
with open(os.path.join(OUT_DIR, 'icon.png'), 'wb') as f:
    f.write(png256)

# ICO containing PNG-compressed 256x256 image (supported on Windows Vista+)
ico_header = struct.pack('<HHH', 0, 1, 1)
entry = struct.pack('<BBBBHHII', 0, 0, 0, 0, 1, 32, len(png256), 6 + 16)
with open(os.path.join(OUT_DIR, 'icon.ico'), 'wb') as f:
    f.write(ico_header + entry + png256)
print('Generated build/icon.png and build/icon.ico')
