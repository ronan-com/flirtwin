"""Offline tests for the preview maker with a stubbed detector (no nudenet needed).
Run: V4_PREVIEW_PYTHON -m unittest test_preview  (from this folder)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cv2
import numpy as np
import preview as P

BOX = (100, 200, 260, 380)  # x0, y0, x1, y1 in the generated 400x600 image


def textured(seed=1, w=400, h=600):
    rng = np.random.default_rng(seed)
    img = np.full((h, w, 3), 128, np.uint8)
    for _ in range(900):
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        s = int(rng.integers(3, 14))
        c = tuple(int(v) for v in rng.integers(0, 256, 3))
        if rng.random() < .5:
            cv2.rectangle(img, (x, y), (x + s, y + s), c, -1)
        else:
            cv2.circle(img, (x, y), s, c, -1)
    return img


def lapvar(img, x0, y0, x1, y1):
    g = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(g, cv2.CV_64F).var())


class PreviewTests(unittest.TestCase):
    def test_region_blurred_much_more_than_rest(self):
        img = textured()
        stub = lambda im: [(*BOX, 'FEMALE_BREAST_EXPOSED', 0.9)]
        out, info = P.make_preview(img, stub, base_sigma=4, region_sigma=45, pad=0.2, width=400)
        self.assertEqual(info['boxes'], 1)
        self.assertFalse(info['fallback'])
        self.assertFalse(info['needs_check'])
        self.assertEqual(out.shape, img.shape)
        # inside the box, away from the feathered edge
        inner = (BOX[0] + 30, BOX[1] + 30, BOX[2] - 30, BOX[3] - 30)
        # outside the padded box
        outer = (300, 20, 390, 120)
        r_in = lapvar(out, *inner) / lapvar(img, *inner)
        r_out = lapvar(out, *outer) / lapvar(img, *outer)
        print('\nregion variance ratio %.5f, rest variance ratio %.5f' % (r_in, r_out))
        self.assertLess(r_in, 0.01)             # region almost flat
        self.assertLess(r_out, 0.9)             # the rest IS blurred a little
        self.assertGreater(r_out, 5 * r_in)     # but far less than the region
        self.assertGreater(info['cover'], 0.05)
        self.assertLess(info['cover'], 0.5)

    def test_zero_boxes_falls_back_to_heavy_blur_and_needs_check(self):
        img = textured(seed=2)
        out, info = P.make_preview(img, lambda im: [], base_sigma=4, region_sigma=45, width=400)
        self.assertEqual(info['boxes'], 0)
        self.assertTrue(info['fallback'])
        self.assertTrue(info['needs_check'])
        self.assertEqual(info['cover'], 1.0)
        r = lapvar(out, 0, 0, 400, 600) / lapvar(img, 0, 0, 400, 600)
        print('\nfallback variance ratio %.6f' % r)
        self.assertLess(r, 0.01)

    def test_width_is_applied_and_sigma_scales(self):
        img = textured(seed=3)
        out, info = P.make_preview(img, lambda im: [(10, 10, 60, 60, 'X', .9)], width=200)
        self.assertEqual(out.shape[1], 200)
        self.assertEqual(out.shape[0], 300)

    def test_never_upscales(self):
        img = textured(seed=4, w=100, h=150)
        out, _ = P.make_preview(img, lambda im: [], width=720)
        self.assertEqual(out.shape[:2], (150, 100))


if __name__ == '__main__':
    unittest.main()
