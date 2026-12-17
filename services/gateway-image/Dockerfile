# Slime's gateway image: the published OpenClaw image plus command-line tools.
#
# The published image moved to a slim Debian base in 2026 and no longer ships a
# compiler toolchain, unzip, wget, ImageMagick or pip. The agent used those in the
# older image, so this layer adds them back from Debian's signed packages.
# The OpenClaw code itself is unchanged.
ARG OPENCLAW_BASE_IMAGE=ghcr.io/openclaw/openclaw:2026.12.13
FROM ${OPENCLAW_BASE_IMAGE}

USER root
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      # build tools for packages with native code
      build-essential autoconf automake m4 pkg-config patch \
      # archives, downloads and inspection
      unzip zip wget xz-utils bzip2 file gnupg jq \
      # image conversion
      imagemagick \
      # Python packaging (the base image has python3 without pip or venv)
      python3-pip python3-venv \
      # shared libraries the OpenSCAD AppImage on the config volume expects from the host
      libx11-6 libxcb1 libfontconfig1 libfreetype6 libglib2.0-0t64 libgpg-error0 libharfbuzz0b \
 && rm -rf /var/lib/apt/lists/*
USER node
