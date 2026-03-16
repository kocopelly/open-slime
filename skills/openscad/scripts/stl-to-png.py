#!/usr/bin/env python3
"""Render an STL file to a PNG image using matplotlib.

Usage: stl-to-png.py <stl_path> <png_path> [width] [height] [elev] [azim]
"""
import sys
import numpy as np
from stl import mesh
from mpl_toolkits import mplot3d
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib import cm


def render_stl(stl_path, png_path, width=800, height=600, elev=30, azim=45):
    stl_mesh = mesh.Mesh.from_file(stl_path)

    fig = plt.figure(figsize=(width / 100, height / 100), dpi=150)
    ax = fig.add_subplot(111, projection='3d')

    # Compute face normals for simple lighting
    normals = stl_mesh.normals.copy()
    norms = np.linalg.norm(normals, axis=1, keepdims=True)
    norms[norms == 0] = 1
    normals = normals / norms

    # Simple directional light from upper-right
    light_dir = np.array([0.5, 0.3, 0.8])
    light_dir = light_dir / np.linalg.norm(light_dir)
    intensity = np.dot(normals, light_dir)
    intensity = np.clip(intensity, 0.15, 1.0)

    # Color faces based on lighting
    base_color = np.array([0.4, 0.65, 0.95])  # Light blue
    face_colors = np.outer(intensity, base_color)
    face_colors = np.clip(face_colors, 0, 1)
    # Add alpha
    face_colors = np.column_stack([face_colors, np.ones(len(face_colors))])

    collection = mplot3d.art3d.Poly3DCollection(
        stl_mesh.vectors,
        facecolors=face_colors,
        edgecolors=[(0.3, 0.3, 0.3, 0.3)],
        linewidths=0.3,
    )
    ax.add_collection3d(collection)

    # Auto-scale to model bounds
    all_pts = stl_mesh.points.reshape(-1, 3)
    mins = all_pts.min(axis=0)
    maxs = all_pts.max(axis=0)
    center = (mins + maxs) / 2
    span = (maxs - mins).max() / 2 * 1.1

    ax.set_xlim(center[0] - span, center[0] + span)
    ax.set_ylim(center[1] - span, center[1] + span)
    ax.set_zlim(center[2] - span, center[2] + span)

    ax.view_init(elev=elev, azim=azim)
    ax.set_xlabel('X')
    ax.set_ylabel('Y')
    ax.set_zlabel('Z')
    ax.set_facecolor('white')
    fig.patch.set_facecolor('white')

    plt.tight_layout()
    plt.savefig(png_path, dpi=150, bbox_inches='tight', facecolor='white')
    plt.close()
    print(f"Rendered → {png_path}")


if __name__ == '__main__':
    stl_path = sys.argv[1]
    png_path = sys.argv[2]
    width = int(sys.argv[3]) if len(sys.argv) > 3 else 800
    height = int(sys.argv[4]) if len(sys.argv) > 4 else 600
    elev = float(sys.argv[5]) if len(sys.argv) > 5 else 30
    azim = float(sys.argv[6]) if len(sys.argv) > 6 else 45
    render_stl(stl_path, png_path, width, height, elev, azim)
