#!/usr/bin/env python3
"""Style 2 preview maker.

The WHOLE picture is lightly blurred (base sigma) and the detected private
regions are blurred much harder on top (region sigma). If no region is found
the result is NOT trusted: the whole image gets the heavy blur and the JSON
says needs_check = true.

Usage:
  preview.py INPUT OUTPUT [--type photo|video] [--base-sigma 4] [--region-sigma 45]
             [--pad 0.2] [--thr 0.25] [--width 720] [--quality 85]
Videos: one frame is taken with ffmpeg (env V4_FFMPEG, default "ffmpeg") and run
through the same photo pipeline. If ffmpeg is missing the script prints
{"error": "ffmpeg_missing", "status": "not_done"} and exits 3.
Prints one JSON object on stdout.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cv2
import numpy as np
import blurlib as B

PHOTO_EXT = {'.jpg', '.jpeg', '.png', '.webp', '.bmp'}


def make_preview(img, detect, base_sigma=4.0, region_sigma=45.0, pad=0.20, width=720):
    """img BGR ndarray, detect(img) -> list of (x0, y0, x1, y1, cls, score).
    Returns (output image, info dict). Sigmas are given for a 720 px wide image
    and scale with the output width."""
    H, W = img.shape[:2]
    if width and W > width:
        img = cv2.resize(img, (width, int(round(H * width / W))), interpolation=cv2.INTER_AREA)
        H, W = img.shape[:2]
    scale = W / 720.0
    strong_sigma = max(0.1, region_sigma * scale)
    base_s = base_sigma * scale
    boxes = B.merge(detect(img))
    info = {'boxes': len(boxes), 'width': W, 'height': H,
            'base_sigma': base_sigma, 'region_sigma': region_sigma, 'pad': pad}
    strong = cv2.GaussianBlur(img, (0, 0), strong_sigma)
    if not boxes:
        info.update(cover=1.0, fallback=True, needs_check=True)
        return strong, info
    base = cv2.GaussianBlur(img, (0, 0), base_s) if base_s > 0 else img
    mask = B.make_mask([B.pad(b, W, H, pad) for b in boxes], W, H, feather=max(20, W // 12))
    a = mask[..., None]
    out = (base.astype(np.float32) * (1 - a) + strong.astype(np.float32) * a).astype(np.uint8)
    info.update(cover=round(float((mask > .5).mean()), 3), fallback=False, needs_check=False)
    return out, info


CARD_W, CARD_H = 1024, 1280   # every locked card preview has this shape


def fill(img, w, h):
    """Cover crop to exactly w x h, keeping a little more of the top."""
    H, W = img.shape[:2]
    s = max(w / W, h / H)
    img = cv2.resize(img, (max(w, int(round(W * s))), max(h, int(round(H * s)))),
                     interpolation=cv2.INTER_LINEAR if s > 1 else cv2.INTER_AREA)
    y = int((img.shape[0] - h) * 0.35)
    x = (img.shape[1] - w) // 2
    return img[y:y + h, x:x + w]


def card_finish(img, soft=11.0, veil=18.0):
    """Turns a picture whose private regions are already blurred into the card preview."""
    img = cv2.GaussianBlur(img, (0, 0), soft)
    return cv2.GaussianBlur(fill(img, CARD_W, CARD_H), (0, 0), veil)


def clip_start(path):
    cap = cv2.VideoCapture(path)
    fps, frames = cap.get(cv2.CAP_PROP_FPS), cap.get(cv2.CAP_PROP_FRAME_COUNT)
    cap.release()
    length = frames / fps if fps > 0 and frames > 0 else 0.0
    return max(0.0, min(length * 0.35, length - 3.5))


def make_clip(path, dest, sigma, start):
    """Blurred moving preview, 3 seconds at most. The silent track stops Telegram turning it into a GIF."""
    vf = (f'scale={CARD_W}:{CARD_H}:force_original_aspect_ratio=increase,crop={CARD_W}:{CARD_H},setsar=1,fps=24,'
          f'gblur=sigma={sigma}:steps=3,format=yuv420p')
    code = subprocess.call([os.environ.get('V4_FFMPEG', 'ffmpeg'), '-v', 'error', '-y', '-ss', str(start), '-t', '3', '-i', path,
                            '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-map', '0:v:0', '-map', '1:a', '-vf', vf,
                            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-c:a', 'aac', '-b:a', '32k',
                            '-shortest', '-t', '3', '-movflags', '+faststart', dest],
                           stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    return code == 0 and os.path.exists(dest) and os.path.getsize(dest) > 0


def extract_frame(path, dest, start='1'):
    """One frame near the start through ffmpeg. Returns None on success or an error code."""
    ffmpeg = os.environ.get('V4_FFMPEG', 'ffmpeg')
    if shutil.which(ffmpeg) is None:
        return 'ffmpeg_missing'
    for ss in (str(start), '0'):
        subprocess.call([ffmpeg, '-v', 'error', '-y', '-ss', ss, '-i', path, '-frames:v', '1', dest],
                        stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        if os.path.exists(dest) and os.path.getsize(dest) > 0:
            return None
    return 'frame_failed'


def main():
    p = argparse.ArgumentParser()
    p.add_argument('input')
    p.add_argument('output')
    p.add_argument('--type', choices=['photo', 'video'])
    p.add_argument('--base-sigma', type=float, default=4.0)
    p.add_argument('--region-sigma', type=float, default=45.0)
    p.add_argument('--pad', type=float, default=0.20)
    p.add_argument('--thr', type=float, default=0.25)
    p.add_argument('--width', type=int, default=720)
    p.add_argument('--quality', type=int, default=85)
    p.add_argument('--soft', type=float, default=11.0)
    p.add_argument('--veil', type=float, default=18.0)
    p.add_argument('--clip-sigma', type=float, default=40.0)
    a = p.parse_args()
    t0 = time.time()
    kind = a.type or ('photo' if os.path.splitext(a.input)[1].lower() in PHOTO_EXT else 'video')
    tmp = None
    src = a.input
    start = 0.0
    try:
        if kind == 'video':
            tmp = tempfile.mkdtemp(prefix='v4prev_')
            src = os.path.join(tmp, 'frame.png')
            start = clip_start(a.input)
            err = extract_frame(a.input, src, start)
            if err:
                print(json.dumps({'error': err, 'status': 'not_done'}))
                return 3
        img = cv2.imread(src)
        if img is None:
            print(json.dumps({'error': 'cannot_read', 'status': 'not_done'}))
            return 2
        out, info = make_preview(img, lambda im: B.nudenet_detect(im, a.thr), a.base_sigma, a.region_sigma, a.pad, a.width)
        out = card_finish(out, a.soft, a.veil)
        info.update(width=CARD_W, height=CARD_H)
        cv2.imwrite(a.output, out, [cv2.IMWRITE_JPEG_QUALITY, a.quality])
        if kind == 'video':
            if not make_clip(a.input, os.path.splitext(a.output)[0] + '.mp4', a.clip_sigma, start):
                print(json.dumps({'error': 'clip_failed', 'status': 'not_done'}))
                return 2
            info['clip'] = True
        info.update(thr=a.thr, source='video_frame' if kind == 'video' else 'photo',
                    bytes=os.path.getsize(a.output), seconds=round(time.time() - t0, 2))
        print(json.dumps(info))
        return 0
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
