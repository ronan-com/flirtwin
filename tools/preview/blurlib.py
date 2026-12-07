"""Region detection and mask helpers for the style 2 preview maker.

Based on the NudeNet detector. Differences from the stock usage: the NudeNet
detector is created lazily (so this file imports without nudenet), and the
tiled detection is a function that takes the threshold as an argument.
"""
import cv2
import numpy as np

CLS = {
    'FEMALE_BREAST_EXPOSED', 'FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED',
    'ANUS_EXPOSED', 'BUTTOCKS_EXPOSED',
}
_detector = None


def _get_detector():
    global _detector
    if _detector is None:
        from nudenet import NudeDetector
        _detector = NudeDetector()
    return _detector


def _det(img, thr):
    out = []
    for r in _get_detector().detect(img):
        if r['class'] in CLS and r['score'] >= thr:
            x, y, w, h = r['box']
            out.append((x, y, x + w, y + h, r['class'], r['score']))
    return out


def nudenet_detect(img, thr=0.25, passes=True):
    """img BGR ndarray. Returns list of (x0, y0, x1, y1, cls, score) in img coordinates."""
    H, W = img.shape[:2]
    res = _det(img, thr)
    if passes:
        # overlapping 2x2 tiles (62%) plus 3 horizontal bands, same as the v3 tool
        tiles = []
        tw, th = int(W * .62), int(H * .62)
        for ox in (0, W - tw):
            for oy in (0, H - th):
                tiles.append((ox, oy, tw, th))
        bh = int(H * .45)
        for oy in (0, (H - bh) // 2, H - bh):
            tiles.append((0, oy, W, bh))
        for ox, oy, tw_, th_ in tiles:
            for (x0, y0, x1, y1, c, s) in _det(np.ascontiguousarray(img[oy:oy + th_, ox:ox + tw_]), thr):
                res.append((x0 + ox, y0 + oy, x1 + ox, y1 + oy, c, s))
    return res


def pad(b, W, H, p=0.20):
    x0, y0, x1, y1 = b[:4]
    w, h = x1 - x0, y1 - y0
    m = max(w, h)
    px, py = max(w * p, m * 0.15), max(h * p, m * 0.15)
    return (max(0, x0 - px), max(0, y0 - py), min(W, x1 + px), min(H, y1 + py))


def make_mask(boxes, W, H, feather):
    m = np.zeros((H, W), np.float32)
    for b in boxes:
        x0, y0, x1, y1 = [int(round(v)) for v in b]
        # soft oval, a little bigger than the box, so there is no visible square
        cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
        cv2.ellipse(m, (cx, cy), (int((x1 - x0) * 0.68), int((y1 - y0) * 0.68)), 0, 0, 360, 1.0, -1)
    if m.any():
        k = int(feather) * 2 + 1
        m = cv2.GaussianBlur(m, (k, k), feather / 2.0)
    return m


def merge(boxes, iou_t=0.25):
    boxes = [list(b) for b in boxes]
    changed = True

    def area(b):
        return max(0, b[2] - b[0]) * max(0, b[3] - b[1])

    while changed:
        changed = False
        out = []
        for b in sorted(boxes, key=lambda b: -b[5]):
            for o in out:
                ix = max(0, min(b[2], o[2]) - max(b[0], o[0]))
                iy = max(0, min(b[3], o[3]) - max(b[1], o[1]))
                inter = ix * iy
                if inter and (inter / (area(b) + area(o) - inter) > iou_t or inter / min(area(b), area(o)) > 0.6):
                    o[0] = min(o[0], b[0]); o[1] = min(o[1], b[1])
                    o[2] = max(o[2], b[2]); o[3] = max(o[3], b[3])
                    o[5] = max(o[5], b[5])
                    changed = True
                    break
            else:
                out.append(b)
        boxes = out
    return boxes
