"""Rig service: POST /animate {"image": base64 png/jpg, "motion": "walk", "seconds": 4}
-> {"fps", "ground_y", "char_height", "width", "height", "frames": [base64 RGBA png, ...]}
GET /health -> {"ok": true, "motions": [...]}. One render at a time (CPU bound)."""
import base64
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2

import rig_core

LOCK = threading.Lock()
MAX_SECONDS = float(os.environ.get('RIG_MAX_SECONDS', '12'))


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/health':
            return self._send(200, {'ok': True, 'motions': list(rig_core.MOTIONS)})
        self._send(404, {'error': 'not found'})

    def do_POST(self):
        if self.path != '/animate':
            return self._send(404, {'error': 'not found'})
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if n > 30 * 1024 * 1024:
                return self._send(413, {'error': 'image too large'})
            req = json.loads(self.rfile.read(n))
            img = base64.b64decode(req['image'])
            seconds = max(0.5, min(MAX_SECONDS, float(req.get('seconds', 4))))
            with LOCK:
                frames, fps, ground_y, char_h, _ = rig_core.animate(img, str(req.get('motion', 'walk')), seconds)
            out = [base64.b64encode(cv2.imencode('.png', cv2.cvtColor(f, cv2.COLOR_RGBA2BGRA))[1].tobytes()).decode() for f in frames]
            self._send(200, {'fps': fps, 'ground_y': ground_y, 'char_height': char_h,
                             'width': int(frames[0].shape[1]), 'height': int(frames[0].shape[0]), 'frames': out})
        except rig_core.RigError as e:
            self._send(422, {'error': str(e)})
        except Exception as e:  # noqa: BLE001
            self._send(500, {'error': f'{type(e).__name__}: {e}'})

    def log_message(self, fmt, *args):
        print('[rig]', fmt % args, flush=True)


if __name__ == '__main__':
    port = int(os.environ.get('PORT', '3500'))
    print(f'rig service on :{port}', flush=True)
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
