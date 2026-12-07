import os
import shutil
import tempfile
import unittest

import cv2
import numpy as np

import bundle as U


class Bundle(unittest.TestCase):
    def test_pieces_fill_the_card_exactly_with_even_sides(self):
        for n in range(2, 11):
            places = U.cells(n)
            self.assertEqual(len(places), n)
            self.assertEqual(sum(w * h for _, _, w, h in places), 1024 * 1280)
            self.assertTrue(all(v % 2 == 0 for p in places for v in p))

    def test_still_and_moving_cards(self):
        d = tempfile.mkdtemp()
        try:
            files = []
            for k, colour in enumerate((40, 120, 200)):
                files.append(os.path.join(d, f'{k}.jpg'))
                cv2.imwrite(files[-1], np.full((1280, 1024, 3), colour, np.uint8))
            out = os.path.join(d, 'card.jpg')
            self.assertEqual(U.main([out, *files]), 0)
            self.assertEqual(cv2.imread(out).shape, (1280, 1024, 3))
            if shutil.which('ffmpeg'):
                clip = os.path.join(d, 'card.mp4')
                self.assertEqual(U.main([clip, *files]), 0)
                cap = cv2.VideoCapture(clip)
                self.assertEqual((cap.get(cv2.CAP_PROP_FRAME_WIDTH), cap.get(cv2.CAP_PROP_FRAME_HEIGHT)), (1024, 1280))
                cap.release()
            self.assertEqual(U.main([os.path.join(d, 'x.jpg'), files[0]]), 2)
            self.assertEqual([f for f in os.listdir(d) if '.part' in f], [])
        finally:
            shutil.rmtree(d)


if __name__ == '__main__':
    unittest.main()
