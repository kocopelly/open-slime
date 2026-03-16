#!/bin/bash
# One-time setup for OpenSCAD skill dependencies
# Run this after container restart to ensure everything is in place

set -e

BINDIR="/home/node/.openclaw/bin"
LIBDIR="/home/node/.openclaw/lib/mesa"
VENVDIR="/home/node/.openclaw/venv"

echo "Checking OpenSCAD skill dependencies..."

# Check OpenSCAD
if [[ -x "$BINDIR/squashfs-root/usr/bin/openscad" ]]; then
    VERSION=$("$BINDIR/squashfs-root/usr/bin/openscad" --version 2>&1 || true)
    echo "✅ OpenSCAD: $VERSION"
else
    echo "❌ OpenSCAD not found. Downloading AppImage..."
    cd "$BINDIR"
    curl -sL "https://github.com/openscad/openscad/releases/download/openscad-2021.01/OpenSCAD-2021.01-x86_64.AppImage" -o OpenSCAD.AppImage
    chmod +x OpenSCAD.AppImage
    ./OpenSCAD.AppImage --appimage-extract
    echo "✅ OpenSCAD installed"
fi

# Check Mesa GL libs
if [[ -f "$LIBDIR/usr/lib/x86_64-linux-gnu/libGL.so.1" ]]; then
    echo "✅ Mesa GL libraries present"
else
    echo "❌ Mesa GL libraries missing. Downloading..."
    mkdir -p "$LIBDIR"
    cd /tmp
    for pkg in \
        "http://ftp.debian.org/debian/pool/main/libg/libglvnd/libgl1_1.6.0-1_amd64.deb" \
        "http://ftp.debian.org/debian/pool/main/libg/libglvnd/libglx0_1.6.0-1_amd64.deb" \
        "http://ftp.debian.org/debian/pool/main/libg/libglvnd/libglvnd0_1.6.0-1_amd64.deb" \
        "http://ftp.debian.org/debian/pool/main/m/mesa/libglx-mesa0_22.3.6-1+deb12u1_amd64.deb"; do
        FNAME=$(basename "$pkg")
        curl -sL "$pkg" -o "$FNAME"
        dpkg-deb -x "$FNAME" "$LIBDIR"
    done
    echo "✅ Mesa GL libraries installed"
fi

# Check Python venv with numpy-stl + matplotlib
if "$VENVDIR/bin/python3" -c "import stl; import matplotlib" 2>/dev/null; then
    echo "✅ Python rendering deps (numpy-stl, matplotlib)"
else
    echo "❌ Python deps missing. Setting up venv..."
    python3 -m venv --without-pip "$VENVDIR" 2>/dev/null || true
    curl -sL https://bootstrap.pypa.io/get-pip.py | "$VENVDIR/bin/python3"
    "$VENVDIR/bin/pip" install numpy-stl matplotlib
    echo "✅ Python rendering deps installed"
fi

echo ""
echo "All dependencies ready! 🫠"
