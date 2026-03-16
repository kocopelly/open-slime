#!/bin/bash
# Export an OpenSCAD file to STL with geometry info
# Usage: export-stl.sh <input.scad> [--output <output.stl>]

set -e

OPENSCAD="/home/node/.openclaw/bin/squashfs-root/usr/bin/openscad"
MESA_LIBS="/home/node/.openclaw/lib/mesa/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$MESA_LIBS:${LD_LIBRARY_PATH:-}"

INPUT=""
OUTPUT=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --output) OUTPUT="$2"; shift 2 ;;
        --help|-h) echo "Usage: export-stl.sh <input.scad> [--output out.stl]"; exit 0 ;;
        -*) echo "Unknown option: $1"; exit 1 ;;
        *) INPUT="$1"; shift ;;
    esac
done

if [[ -z "$INPUT" || ! -f "$INPUT" ]]; then
    echo "Error: Input file required and must exist"
    exit 1
fi

BASENAME="${INPUT%.scad}"
[[ -z "$OUTPUT" ]] && OUTPUT="${BASENAME}.stl"

echo "Exporting ${INPUT} → ${OUTPUT}..."
RESULT=$($OPENSCAD -o "$OUTPUT" "$INPUT" 2>&1)
echo "$RESULT"

if [[ -f "$OUTPUT" ]]; then
    SIZE=$(ls -lh "$OUTPUT" | awk '{print $5}')
    echo ""
    echo "✅ Export complete: $OUTPUT ($SIZE)"
    
    # Triangle count from binary STL header
    if [[ $(file "$OUTPUT") == *"binary"* ]] || [[ $(stat -c%s "$OUTPUT") -gt 84 ]]; then
        TRIANGLES=$(od -An -tu4 -j80 -N4 "$OUTPUT" 2>/dev/null | tr -d ' ')
        [[ -n "$TRIANGLES" ]] && echo "   Triangles: $TRIANGLES"
    fi
else
    echo "❌ Export failed"
    exit 1
fi
