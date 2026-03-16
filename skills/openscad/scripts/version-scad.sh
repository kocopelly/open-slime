#!/bin/bash
# Find the next version number for a model name
# Usage: version-scad.sh <model-name> [directory]

set -e

if [[ -z "$1" ]]; then
    echo "Usage: version-scad.sh <model-name> [directory]"
    exit 1
fi

MODEL_NAME="$1"
DIR="${2:-.}"

EXISTING=$(ls -1 "${DIR}/${MODEL_NAME}_"[0-9][0-9][0-9].scad 2>/dev/null | sort -V | tail -1 || true)

if [[ -z "$EXISTING" ]]; then
    echo "No existing versions for '${MODEL_NAME}'"
    echo "Next: ${MODEL_NAME}_001"
else
    CURRENT=$(echo "$(basename "$EXISTING")" | sed -E "s/${MODEL_NAME}_([0-9]{3})\.scad/\1/")
    NEXT=$(printf "%03d" $((10#$CURRENT + 1)))
    echo "Latest: $(basename "$EXISTING")"
    echo "Next: ${MODEL_NAME}_${NEXT}"
fi
