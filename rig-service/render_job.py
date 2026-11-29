"""Runs one AnimatedDrawings render headless and saves transparent PNG frames: render_job.py mvc.yaml out_dir"""
import os
import sys
from pathlib import Path

os.environ.setdefault('PYOPENGL_PLATFORM', 'osmesa')
import cv2  # noqa: E402
from animated_drawings.controller import video_render_controller as vrc  # noqa: E402

OUT = Path(sys.argv[2])


class PNGWriter(vrc.VideoWriter):
    def __init__(self, controller):
        OUT.mkdir(parents=True, exist_ok=True)
        self.n = 0

    def process_frame(self, frame):
        cv2.imwrite(str(OUT / f'f{self.n:05d}.png'), frame)  # BGRA, transparent background
        self.n += 1

    def cleanup(self):
        pass


vrc.VideoWriter.create_video_writer = staticmethod(lambda controller: PNGWriter(controller))
from animated_drawings import render  # noqa: E402

render.start(sys.argv[1])
