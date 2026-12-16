# syntax=docker/dockerfile:1.7
# The Basalt engine for Olares One, built from anaelith (github.com/aamsellem/anaelith, MIT, branch `one-097`), our fork of
# Basalt (github.com/jesdga95/basalt, MIT): the fork's Linux release archive on a CUDA 13 runtime base, with its Python
# environment (the server's pinned dependencies, read from pyproject.toml since Basalt 0.8.0). The chart starts it
# through Model Console's wrapper; alone, the image runs `basalt`.
#
# The archive is not downloaded: the fork publishes no release. Make it from the fork's sources with
#   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBASALT_VERIFY_MAX_T=16 && cmake --build build -j
#   python3 tools/package_release.py --tag v0.8.0-anaelith.36 --platform linux-x64
# and put it beside this file. The build stops if it is not the archive named here.
FROM docker.io/nvidia/cuda:13.0.2-runtime-ubuntu24.04
ARG BASALT_ARCHIVE=basalt-v0.8.0-anaelith.36-linux-x64.tar.gz
ARG BASALT_SHA256=4e52fb2cfdcb7301908cf4ca92f8e8aa74511ab9d26c043c67db9565871f23a7
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates curl \
    libavformat60 libavcodec60 libavutil58 libswscale7 libswresample4 \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,source=${BASALT_ARCHIVE},target=/tmp/basalt.tar.gz \
    echo "${BASALT_SHA256}  /tmp/basalt.tar.gz" | sha256sum -c - \
    && mkdir /opt/basalt && tar -xzf /tmp/basalt.tar.gz -C /opt/basalt --strip-components=1 \
    && python3 -m venv /opt/basalt/.venv \
    && python3 -c 'import tomllib; print("\n".join(tomllib.load(open("/opt/basalt/pyproject.toml", "rb"))["project"]["dependencies"]))' \
        > /tmp/requirements.txt \
    && /opt/basalt/.venv/bin/pip install --no-cache-dir -r /tmp/requirements.txt && rm /tmp/requirements.txt \
    && chmod -R a+rX /opt/basalt
# Control vectors an app may load (--control-vector-scaled): ou-plane.gguf is OpenUncensored's refusal plane for
# Qwen4-35B-A3B, two orthonormal directions per layer 8-33 taken from their rank-2 LoRA by lora_to_cvec.py (beside it),
# for --cvec-mode project (anaelith one-081-cvec and later).
COPY cvec/ /opt/basalt/cvec/
ENV LD_LIBRARY_PATH=/usr/local/cuda/lib64
WORKDIR /opt/basalt
EXPOSE 8080
ENTRYPOINT ["/opt/basalt/bin/basalt"]
CMD ["--help"]
