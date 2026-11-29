# Skeleton animation service (AnimatedDrawings, MIT) - CPU only, headless OpenGL through OSMesa.
FROM python:3.10-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      git libosmesa6 libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
# pinned upstream code (only the renderer and the bundled motions are used; no torch needed)
ARG AD_COMMIT=main
RUN git clone https://github.com/facebookresearch/AnimatedDrawings /opt/AnimatedDrawings \
 && cd /opt/AnimatedDrawings && git checkout "$AD_COMMIT"
RUN pip install --no-cache-dir "setuptools<70" numpy==1.24.4 scipy==1.10.0 scikit-image==0.19.3 \
      scikit-learn==1.1.2 shapely==1.8.5.post1 opencv-python-headless==4.6.0.66 Pillow==10.1.0 \
      glfw==2.5.5 PyOpenGL==3.1.6 PyYAML==6.0.1 requests tqdm \
 && pip install --no-cache-dir --no-deps -e /opt/AnimatedDrawings
ENV AD_ROOT=/opt/AnimatedDrawings PYOPENGL_PLATFORM=osmesa PORT=3500
WORKDIR /app
COPY rig_core.py render_job.py app.py ./
EXPOSE 3500
CMD ["python", "app.py"]
