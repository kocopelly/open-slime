---
name: openscad
description: "Design 3D-printable models using OpenSCAD code. Generate .scad files from natural language descriptions, render PNG previews, iterate on designs, and export STL files for printing. Use when: (1) creating 3D models for printing, (2) iterating on mechanical parts or enclosures, (3) parametric design tasks, (4) exporting STL files from descriptions. Handles the full pipeline from idea → OpenSCAD code → preview → STL export."
metadata:
  {
    "openclaw":
      {
        "emoji": "🧊",
        "requires": { "bins": ["openscad"] },
        "install":
          [
            {
              "id": "appimage",
              "kind": "script",
              "script": "scripts/setup.sh",
              "bins": ["openscad"],
              "label": "Install OpenSCAD (AppImage + Python renderer)",
            },
          ],
      },
  }
---

# OpenSCAD Design Skill

Generate, preview, and export 3D-printable OpenSCAD models.

## Setup

Run setup to install OpenSCAD and rendering dependencies (no root required):

```bash
bash skills/openscad/scripts/setup.sh
```

Installs: OpenSCAD 2021.01 (AppImage), Mesa GL libs, Python venv with numpy-stl + matplotlib.
All installed to `~/.openclaw/bin/` and `~/.openclaw/lib/` — survives across sessions if volumes are mounted.

## Workflow

### 1. Check Version

```bash
bash skills/openscad/scripts/version-scad.sh <model_name> [directory]
```

Returns the next available version number (e.g., `phone_stand_001`).

### 2. Write the .scad File

Create `<model_name>_<version>.scad` with OpenSCAD code. Use 3-digit zero-padded versions.

Consult `references/openscad-cheatsheet.md` for syntax, primitives, and 3D printing best practices.

### 3. Render Preview

```bash
bash skills/openscad/scripts/render-scad.sh <file.scad> [--output file.png] [--size 800x600] [--elev 30] [--azim 45]
```

Pipeline: .scad → STL (via OpenSCAD CLI, headless) → PNG (via matplotlib with lighting). No display server needed.

Read the PNG to visually inspect. Compare with previous version if iterating.

### 4. Iterate

If design needs changes: increment version, modify code, re-render, compare both PNGs.

### 5. Export STL

```bash
bash skills/openscad/scripts/export-stl.sh <file.scad> [--output file.stl]
```

Reports file size and triangle count. Ready for slicing.

## File Naming

```
<model_name>_<version>.scad → <model_name>_<version>.png / .stl
```

Use underscores in names, 3-digit versions: `phone_stand_001.scad`

## Design Guidelines

- Start simple, add complexity per iteration
- Set `$fn` appropriately (32-64 for draft, 100+ for final)
- Keep wall thickness ≥ 1.2mm for FDM printing
- Avoid overhangs > 45° without supports
- Use `difference()` for holes, `union()` for joins
- Test fit tolerances: +0.2mm for sliding, +0.1mm for press
- Document what changed between versions
