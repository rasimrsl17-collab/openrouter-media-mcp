"""Turn one cartoon character (on a plain background) into skeleton-animated RGBA frames.

Pipeline: key the background -> mask + texture -> skeleton (heuristic from the silhouette, or
AnimatedDrawings' own pose model through TorchServe when TORCHSERVE_URL is set) -> AnimatedDrawings
renders the BVH motion headless (OSMesa) into transparent frames.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
import requests
import yaml

AD_ROOT = Path(os.environ.get('AD_ROOT', '/opt/AnimatedDrawings'))
TORCHSERVE_URL = os.environ.get('TORCHSERVE_URL', '').rstrip('/')

# name -> (motion yaml, retarget yaml); all shipped with AnimatedDrawings
MOTIONS = {
    'walk': ('zombie.yaml', 'fair1_ppf.yaml'),
    'wave': ('wave_hello.yaml', 'fair1_ppf.yaml'),
    'jump': ('jumping.yaml', 'fair1_ppf.yaml'),
    'dab': ('dab.yaml', 'fair1_ppf.yaml'),
    'jumping_jacks': ('jumping_jacks.yaml', 'cmu1_pfp.yaml'),
    'dance': ('jesse_dance.yaml', 'mixamo_fff.yaml'),
}


class RigError(Exception):
    pass


def key_background(img_bgr):
    """Mask of the character: pixels far from the median border colour, largest blob, holes filled."""
    h, w = img_bgr.shape[:2]
    border = np.concatenate([img_bgr[0], img_bgr[-1], img_bgr[:, 0], img_bgr[:, -1]]).astype(np.float32)
    bg = np.median(border, axis=0)
    dist = np.sqrt(((img_bgr.astype(np.float32) - bg) ** 2).sum(axis=2))
    mask = (dist > 60).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    if n < 2:
        raise RigError('no character found on the background')
    big = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    mask = (labels == big).astype(np.uint8) * 255
    # fill only small holes (eyes, buttons); keep real gaps such as between the legs or arms
    inv = cv2.bitwise_not(mask)
    n2, lab2, st2, _ = cv2.connectedComponentsWithStats((inv > 0).astype(np.uint8), 4)
    for i in range(1, n2):
        x, y, ww, hh, area = st2[i]
        touches = x == 0 or y == 0 or x + ww >= w or y + hh >= h
        if not touches and area < 0.004 * h * w:
            mask[lab2 == i] = 255
    if mask.sum() / 255 < 0.02 * h * w:
        raise RigError('the character is too small or the background is not plain')
    return mask


def runs(row):
    """Contiguous [x0, x1] segments of True in a 1-D bool array."""
    d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
    starts = np.where(d == 1)[0]
    ends = np.where(d == -1)[0] - 1
    return [(int(a), int(b)) for a, b in zip(starts, ends) if b - a >= 1]


def heuristic_skeleton(mask):
    """Joint positions (crop coordinates) for a full-body standing figure, front or 3/4 view."""
    m = mask > 0
    ys = np.where(m.any(axis=1))[0]
    top, bottom = int(ys[0]), int(ys[-1])
    H = bottom - top
    cx = lambda r: (r[0] + r[1]) / 2
    widest = lambda rs, k: sorted(rs, key=lambda r: r[1] - r[0], reverse=True)[:k]

    # legs: walk up from the feet while two leg runs exist
    foot_y = bottom - int(0.04 * H)
    feet = sorted(widest(runs(m[foot_y]), 2), key=lambda r: r[0])
    crotch_y = None
    if len(feet) == 2:
        for y in range(foot_y, top + int(0.35 * H), -1):
            if len(runs(m[y])) < 2:
                crotch_y = y
                break
    if crotch_y is None:
        crotch_y = top + int(0.6 * H)
        row = runs(m[foot_y]) or [(0, m.shape[1] - 1)]
        x0, x1 = min(r[0] for r in row), max(r[1] for r in row)
        q = (x1 - x0) / 4
        feet = [(int(x0), int(x0 + 2 * q)), (int(x1 - 2 * q), int(x1))]
    knee_y = (crotch_y + foot_y) // 2
    knee_runs = sorted(widest(runs(m[knee_y]), 2), key=lambda r: r[0])
    knees = [cx(r) for r in knee_runs] if len(knee_runs) == 2 else [cx(feet[0]) * 0.6 + cx(feet[1]) * 0.4, cx(feet[0]) * 0.4 + cx(feet[1]) * 0.6]
    hip_y = crotch_y - int(0.02 * H)
    below = sorted(widest(runs(m[min(foot_y, crotch_y + int(0.05 * H))]), 2), key=lambda r: r[0])
    hips = [cx(below[0]), cx(below[1])] if len(below) == 2 else [knees[0] * 0.7 + knees[1] * 0.3, knees[0] * 0.3 + knees[1] * 0.7]

    # neck = narrowest row in the upper part (cartoon heads sit on thin necks)
    widths = [(sum(r[1] - r[0] for r in runs(m[y])) or 9e9, y) for y in range(top + int(0.12 * H), top + int(0.45 * H))]
    neck_y = min(widths)[1] if widths else top + int(0.3 * H)
    head_y = (top + neck_y) // 2
    head_x = cx(widest(runs(m[head_y]), 1)[0])
    shoulder_y = neck_y + int(0.08 * (hip_y - neck_y))

    # torso edges: measured just above the hips, where arms are usually not attached
    rx = (hips[0] + hips[1]) / 2
    ty = hip_y - int(0.06 * H)
    trs = runs(m[ty]) or [(int(rx - 0.1 * H), int(rx + 0.1 * H))]
    torso = min(trs, key=lambda r: 0 if r[0] <= rx <= r[1] else min(abs(r[0] - rx), abs(r[1] - rx)))
    # if a hanging arm is glued to the torso there, fall back to the leg span
    if torso[1] - torso[0] > 1.6 * (hips[1] - hips[0]) + 0.1 * H:
        half = 0.8 * (hips[1] - hips[0]) + 0.05 * H
        torso = (int(rx - half), int(rx + half))
    tw = torso[1] - torso[0]
    r_sh = (torso[0] + 0.12 * tw, shoulder_y)  # image-left = character's right (facing the viewer)
    l_sh = (torso[1] - 0.12 * tw, shoulder_y)

    # hands = the outermost points of the upper body (arms out, raised or hanging)
    band = m[neck_y:hip_y + int(0.1 * H)]
    cols = np.where(band.any(axis=0))[0]
    def extreme(x):
        yy = np.where(band[:, x])[0]
        return (float(x), float(neck_y + yy.mean()))
    r_hand = extreme(int(cols[0])) if len(cols) else (torso[0], hip_y)
    l_hand = extreme(int(cols[-1])) if len(cols) else (torso[1], hip_y)
    # an arm hanging inside the torso outline: hand near the hip
    if r_hand[0] > torso[0] - 0.03 * H:
        r_hand = (torso[0], hip_y - 0.03 * H)
    if l_hand[0] < torso[1] + 0.03 * H:
        l_hand = (torso[1], hip_y - 0.03 * H)
    r_el = ((r_sh[0] + r_hand[0]) / 2, (r_sh[1] + r_hand[1]) / 2 + 0.02 * H)
    l_el = ((l_sh[0] + l_hand[0]) / 2, (l_sh[1] + l_hand[1]) / 2 + 0.02 * H)

    P = lambda p: [int(round(p[0])), int(round(p[1]))]
    root = ((hips[0] + hips[1]) / 2, hip_y)
    return [
        {'loc': P(root), 'name': 'root', 'parent': None},
        {'loc': P(root), 'name': 'hip', 'parent': 'root'},
        {'loc': P(((r_sh[0] + l_sh[0]) / 2, shoulder_y)), 'name': 'torso', 'parent': 'hip'},
        {'loc': P((head_x, head_y)), 'name': 'neck', 'parent': 'torso'},
        {'loc': P(r_sh), 'name': 'right_shoulder', 'parent': 'torso'},
        {'loc': P(r_el), 'name': 'right_elbow', 'parent': 'right_shoulder'},
        {'loc': P(r_hand), 'name': 'right_hand', 'parent': 'right_elbow'},
        {'loc': P(l_sh), 'name': 'left_shoulder', 'parent': 'torso'},
        {'loc': P(l_el), 'name': 'left_elbow', 'parent': 'left_shoulder'},
        {'loc': P(l_hand), 'name': 'left_hand', 'parent': 'left_elbow'},
        {'loc': P((hips[0], hip_y)), 'name': 'right_hip', 'parent': 'root'},
        {'loc': P((knees[0], knee_y)), 'name': 'right_knee', 'parent': 'right_hip'},
        {'loc': P((cx(feet[0]), foot_y)), 'name': 'right_foot', 'parent': 'right_knee'},
        {'loc': P((hips[1], hip_y)), 'name': 'left_hip', 'parent': 'root'},
        {'loc': P((knees[1], knee_y)), 'name': 'left_knee', 'parent': 'left_hip'},
        {'loc': P((cx(feet[1]), foot_y)), 'name': 'left_foot', 'parent': 'left_knee'},
    ]


def torchserve_skeleton(crop_bgr):
    """AnimatedDrawings' own drawn-humanoid pose model (same mapping as examples/image_to_annotations.py)."""
    resp = requests.post(f'{TORCHSERVE_URL}/predictions/drawn_humanoid_pose_estimator',
                         files={'data': cv2.imencode('.png', crop_bgr)[1].tobytes()}, timeout=60)
    resp.raise_for_status()
    res = json.loads(resp.content)
    if not isinstance(res, list) or len(res) != 1:
        raise RigError('pose model did not find exactly one skeleton')
    k = np.array(res[0]['keypoints'])[:, :2]
    P = lambda p: [int(round(p[0])), int(round(p[1]))]
    mid = lambda a, b: (k[a] + k[b]) / 2
    return [
        {'loc': P(mid(11, 12)), 'name': 'root', 'parent': None},
        {'loc': P(mid(11, 12)), 'name': 'hip', 'parent': 'root'},
        {'loc': P(mid(5, 6)), 'name': 'torso', 'parent': 'hip'},
        {'loc': P(k[0]), 'name': 'neck', 'parent': 'torso'},
        {'loc': P(k[6]), 'name': 'right_shoulder', 'parent': 'torso'},
        {'loc': P(k[8]), 'name': 'right_elbow', 'parent': 'right_shoulder'},
        {'loc': P(k[10]), 'name': 'right_hand', 'parent': 'right_elbow'},
        {'loc': P(k[5]), 'name': 'left_shoulder', 'parent': 'torso'},
        {'loc': P(k[7]), 'name': 'left_elbow', 'parent': 'left_shoulder'},
        {'loc': P(k[9]), 'name': 'left_hand', 'parent': 'left_elbow'},
        {'loc': P(k[12]), 'name': 'right_hip', 'parent': 'root'},
        {'loc': P(k[14]), 'name': 'right_knee', 'parent': 'right_hip'},
        {'loc': P(k[16]), 'name': 'right_foot', 'parent': 'right_knee'},
        {'loc': P(k[11]), 'name': 'left_hip', 'parent': 'root'},
        {'loc': P(k[13]), 'name': 'left_knee', 'parent': 'left_hip'},
        {'loc': P(k[15]), 'name': 'left_foot', 'parent': 'left_knee'},
    ]


def prepare_character(img_bgr, out_dir: Path):
    """Writes texture.png, mask.png and char_cfg.yaml (AnimatedDrawings character format)."""
    if max(img_bgr.shape[:2]) > 1000:
        s = 1000 / max(img_bgr.shape[:2])
        img_bgr = cv2.resize(img_bgr, (round(img_bgr.shape[1] * s), round(img_bgr.shape[0] * s)))
    mask = key_background(img_bgr)
    x, y, w, h = cv2.boundingRect(mask)
    pad = int(0.04 * max(w, h))
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(img_bgr.shape[1], x + w + pad), min(img_bgr.shape[0], y + h + pad)
    crop, cmask = img_bgr[y0:y1, x0:x1], mask[y0:y1, x0:x1]
    skeleton = torchserve_skeleton(crop) if TORCHSERVE_URL else heuristic_skeleton(cmask)
    tex = cv2.cvtColor(crop, cv2.COLOR_BGR2BGRA)
    tex[:, :, 3] = cmask
    cv2.imwrite(str(out_dir / 'texture.png'), tex)
    cv2.imwrite(str(out_dir / 'mask.png'), cmask)
    with open(out_dir / 'char_cfg.yaml', 'w') as f:
        yaml.dump({'skeleton': skeleton, 'height': crop.shape[0], 'width': crop.shape[1]}, f)
    return skeleton


def animate(img_bytes: bytes, motion: str, seconds: float, size: int = 512):
    """Returns (frames as RGBA uint8 arrays cropped to one common box, fps, ground_y, skeleton)."""
    if motion not in MOTIONS:
        raise RigError(f'unknown motion {motion}; use one of {", ".join(MOTIONS)}')
    img = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise RigError('could not read the image')
    work = Path(tempfile.mkdtemp(prefix='rig-'))
    try:
        skeleton = prepare_character(img, work)
        motion_yaml, retarget_yaml = MOTIONS[motion]
        mcfg = yaml.safe_load(open(AD_ROOT / 'examples/config/motion' / motion_yaml))
        mcfg['filepath'] = str(AD_ROOT / mcfg['filepath'])
        # frame time from the BVH header -> number of frames needed
        frame_time = 1 / 30
        with open(mcfg['filepath']) as f:
            for line in f:
                if line.strip().startswith('Frame Time:'):
                    frame_time = float(line.split(':')[1])
                    break
        # 120 fps motion capture is rendered at 30 fps: write a thinned copy of the BVH
        step = max(1, int(round((1 / 30) / frame_time)))
        if step > 1:
            lines = open(mcfg['filepath']).read().splitlines()
            mi = next(i for i, l in enumerate(lines) if l.strip().startswith('Frame Time:'))
            data = lines[mi + 1:]
            s0 = int(mcfg.get('start_frame_idx', 0))
            e0 = mcfg.get('end_frame_idx') or len(data)
            data = data[s0:e0:step]
            head = [l for l in lines[:mi] if not l.strip().startswith('Frames:')]
            frame_time *= step
            open(work / 'motion.bvh', 'w').write('\n'.join(head + [f'Frames: {len(data)}', f'Frame Time: {frame_time:.6f}'] + data) + '\n')
            mcfg['filepath'] = str(work / 'motion.bvh')
            mcfg['start_frame_idx'] = 0
            mcfg['end_frame_idx'] = len(data)
        start = int(mcfg.get('start_frame_idx', 0))
        need = int(round(seconds / frame_time)) + 1
        end = mcfg.get('end_frame_idx')
        mcfg['end_frame_idx'] = min(start + need, end) if end else start + need
        yaml.dump(mcfg, open(work / 'motion.yaml', 'w'))
        cfg = {
            'scene': {'ANIMATED_CHARACTERS': [{
                'character_cfg': str(work / 'char_cfg.yaml'),
                'motion_cfg': str(work / 'motion.yaml'),
                'retarget_cfg': str(AD_ROOT / 'examples/config/retarget' / retarget_yaml),
            }]},
            'view': {'USE_MESA': True, 'WINDOW_DIMENSIONS': [size, size], 'CLEAR_COLOR': [0.0, 0.0, 0.0, 0.0]},
            'controller': {'MODE': 'video_render', 'OUTPUT_VIDEO_PATH': str(work / 'frames' / 'out.gif')},
        }
        yaml.dump(cfg, open(work / 'mvc.yaml', 'w'))
        # each render in its own process: OSMesa/OpenGL state must not leak between jobs
        p = subprocess.run([sys.executable, str(Path(__file__).with_name('render_job.py')), str(work / 'mvc.yaml'), str(work / 'frames')],
                           cwd=str(AD_ROOT), capture_output=True, text=True, timeout=600)
        if p.returncode != 0:
            raise RigError('render failed: ' + (p.stderr or p.stdout)[-800:])
        files = sorted((work / 'frames').glob('f*.png'))
        if not files:
            raise RigError('render produced no frames')
        frames = [cv2.cvtColor(cv2.imread(str(f), cv2.IMREAD_UNCHANGED), cv2.COLOR_BGRA2RGBA) for f in files]
        alpha = np.max(np.stack([fr[:, :, 3] for fr in frames]), axis=0)
        ys, xs = np.where(alpha > 8)
        if not len(xs):
            raise RigError('the animated character is empty')
        y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        frames = [fr[y0:y1, x0:x1] for fr in frames]
        # feet line = lowest opaque row of the first frame (standing pose)
        a0 = np.where(frames[0][:, :, 3] > 8)[0]
        ground_y = int(a0.max()) if len(a0) else frames[0].shape[0] - 1
        char_h = int(a0.max() - a0.min()) if len(a0) else frames[0].shape[0]
        return frames, 1 / frame_time, ground_y, char_h, skeleton
    finally:
        shutil.rmtree(work, ignore_errors=True)
