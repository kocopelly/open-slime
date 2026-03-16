#!/bin/bash
# Render an OpenSCAD file to PNG via STL intermediate + matplotlib
# Usage: render-scad.sh <input.scad> [--output <output.png>] [--size WxH] [--elev N] [--azim N]

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILL_DIR="$(dirname "$SCRIPT_DIR")"

# OpenSCAD and Python paths
OPENSCAD="/home/node/.openclaw/bin/squashfs-root/usr/bin/openscad"
PYTHON="/home/node/.openclaw/venv/bin/python3"
MESA_LIBS="/home/node/.openclaw/lib/mesa/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$MESA_LIBS:${LD_LIBRARY_PATH:-}"

INPUT=""
OUTPUT=""
SIZE="800x600"
ELEV=30
AZIM=45

while [[ $# -gt 0 ]]; do
    case $1 in
        --output) OUTPUT="$2"; shift 2 ;;
        --size) SIZE="$2"; shift 2 ;;
        --elev) ELEV="$2"; shift 2 ;;
        --azim) AZIM="$2"; shift 2 ;;
        --help|-h)
            echo "Usage: render-scad.sh <input.scad> [--output out.png] [--size WxH] [--elev N] [--azim N]"
            exit 0 ;;
        -*) echo "Unknown option: $1"; exit 1 ;;
        *) INPUT="$1"; shift ;;
    esac
done

if [[ -z "$INPUT" ]]; then
    echo "Error: No input file specified"
    exit 1
fi

if [[ ! -f "$INPUT" ]]; then
    echo "Error: File not found: $INPUT"
    exit 1
fi

BASENAME="${INPUT%.scad}"
if [[ -z "$OUTPUT" ]]; then
    OUTPUT="${BASENAME}.png"
fi

# Parse size
WIDTH="${SIZE%x*}"
HEIGHT="${SIZE#*x}"

# Step 1: OpenSCAD → STL
TMPSTL=$(mktemp /tmp/openscad_XXXXXX.stl)
trap "rm -f '$TMPSTL'" EXIT

echo "Compiling ${INPUT}..."
$OPENSCAD -o "$TMPSTL" "$INPUT" 2>&1

# Step 2: STL → PNG via Python
echo "Rendering preview..."
$PYTHON "$SCRIPT_DIR/stl-to-png.py" "$TMPSTL" "$OUTPUT" "$WIDTH" "$HEIGHT" "$ELEV" "$AZIM"

echo "✅ ${OUTPUT} (${WIDTH}x${HEIGHT})"
