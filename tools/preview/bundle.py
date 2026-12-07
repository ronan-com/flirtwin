#!/usr/bin/env python3
"""One 4:5 card picture, or 3 second clip, for a bundle, made from the items' approved previews.

Usage: bundle.py OUTPUT INPUT INPUT [...]      (2 to 10 inputs: preview stills .jpg and preview clips .mp4)
OUTPUT ends in .jpg (stills only) or .mp4 (moving). The inputs are already blurred; pieces touch, no lines.
"""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cv2
import numpy as np
import preview as P

ROWS = {2: (1, 1), 3: (1, 2), 4: (2, 2), 5: (2, 3), 6: (3, 3), 7: (2, 2, 3), 8: (2, 3, 3), 9: (3, 3, 3), 10: (3, 3, 4)}


def even(v):
    return int(round(v / 2)) * 2


def cells(n):
    """(x, y, w, h) of every piece, filling the card exactly. All sides even, as video needs."""
    rows, out = ROWS[n], []
    ys = [even(P.CARD_H * r / len(rows)) for r in range(len(rows) + 1)]
    for r, count in enumerate(rows):
        xs = [even(P.CARD_W * c / count) for c in range(count + 1)]
        out += [(xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r]) for c in range(count)]
    return out


def still(inputs, dest):
    card = np.zeros((P.CARD_H, P.CARD_W, 3), np.uint8)
    for path, (x, y, w, h) in zip(inputs, cells(len(inputs))):
        img = cv2.imread(path)
        if img is None:
            return False
        card[y:y + h, x:x + w] = P.fill(img, w, h)
    return bool(cv2.imwrite(dest, card, [cv2.IMWRITE_JPEG_QUALITY, 90]))


def moving(inputs, dest):
    args, graph, places = [], [], cells(len(inputs))
    for k, (path, (x, y, w, h)) in enumerate(zip(inputs, places)):
        loop = ['-stream_loop', '-1'] if path.endswith('.mp4') else ['-loop', '1']
        args += loop + ['-t', '3', '-i', path]
        graph.append(f'[{k}:v]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-ow)/2:(ih-oh)*0.35,'
                     f'setsar=1,fps=24,format=yuv420p,trim=duration=3,setpts=PTS-STARTPTS[c{k}]')
    layout = '|'.join(f'{x}_{y}' for x, y, _, _ in places)
    graph.append(''.join(f'[c{k}]' for k in range(len(inputs))) + f'xstack=inputs={len(inputs)}:layout={layout}[out]')
    code = subprocess.call([os.environ.get('V4_FFMPEG', 'ffmpeg'), '-v', 'error', '-y', *args,
                            '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-filter_complex', ';'.join(graph),
                            '-map', '[out]', '-map', f'{len(inputs)}:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23',
                            '-c:a', 'aac', '-b:a', '32k', '-t', '3', '-movflags', '+faststart', dest],
                           stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    return code == 0


def main(argv):
    output, inputs = argv[0], argv[1:]
    if len(inputs) not in ROWS:
        print(json.dumps({'error': 'bad_count'}))
        return 2
    stem, ext = os.path.splitext(output)
    tmp = f'{stem}.part{os.getpid()}{ext}'  # written aside, so a half made file is never used
    ok = (moving if ext == '.mp4' else still)(inputs, tmp)
    if not ok or not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
        if os.path.exists(tmp):
            os.remove(tmp)
        print(json.dumps({'error': 'bundle_failed'}))
        return 2
    os.replace(tmp, output)
    print(json.dumps({'width': P.CARD_W, 'height': P.CARD_H, 'pieces': len(inputs)}))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
