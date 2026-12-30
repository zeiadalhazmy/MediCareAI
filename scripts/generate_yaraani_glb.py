#!/usr/bin/env python3
"""
Yaraani (يرعاني) — Original Sculpted Rigged 3D Character Generator (glTF 2.0 Binary .glb).

Generates an original, self-hosted, hierarchically rigged 3D healthcare companion character
aligned with the P15 Yaraani design system (pearl-white ceramic, deep navy rounded-pill visor,
satin teal & soft mint accents, sculpted organic forms, articulated arms/elbows/hands/fingers,
and Yaraani sheltering-care crescent crest — zero generic hospital crosses, zero external deps).

Every closed mesh is mathematically verified for positive signed volume (guaranteed outward-facing
triangles & smooth seam-welded normals); every front visor surface is verified for outward +Z
normals and upright UV coordinates.

Editable source of truth for:
    src/MediCareAI.Api/wwwroot/models/yaraani-character.glb

Requires only Python 3.10+ and NumPy.
"""
from __future__ import annotations

import json
import math
import struct
from pathlib import Path
from typing import Any

import numpy as np


def compute_smooth_normals(positions: np.ndarray, indices: np.ndarray) -> np.ndarray:
    """Compute area-weighted smooth vertex normals."""
    normals = np.zeros_like(positions, dtype=np.float32)
    tris = positions[indices.reshape(-1, 3)]
    v0 = tris[:, 0]
    v1 = tris[:, 1]
    v2 = tris[:, 2]
    face_normals = np.cross(v1 - v0, v2 - v0)
    idx3 = indices.reshape(-1, 3)
    np.add.at(normals, idx3[:, 0], face_normals)
    np.add.at(normals, idx3[:, 1], face_normals)
    np.add.at(normals, idx3[:, 2], face_normals)
    lengths = np.linalg.norm(normals, axis=1, keepdims=True)
    lengths = np.where(lengths < 1e-8, 1.0, lengths)
    return (normals / lengths).astype(np.float32)


def signed_volume(positions: np.ndarray, indices: np.ndarray) -> float:
    """Compute signed volume of a closed triangle mesh (>0 means outward CCW winding)."""
    tris = positions[indices.reshape(-1, 3)]
    return float(np.sum(np.einsum("ij,ij->i", tris[:, 0], np.cross(tris[:, 1], tris[:, 2]))) / 6.0)


def ensure_outward_winding(
    positions: np.ndarray,
    indices: np.ndarray,
    closed_u: bool,
    u_steps: int,
    v_steps: int,
    expected_normal_dir: tuple[float, float, float] | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Guarantee outward-facing triangle winding and seam-welded smooth vertex normals."""
    flip = False
    if expected_normal_dir is not None:
        norms_try = compute_smooth_normals(positions, indices)
        mean_n = norms_try.mean(axis=0)
        if float(np.dot(mean_n, np.array(expected_normal_dir, dtype=np.float32))) < 0.0:
            flip = True
    else:
        # Center around centroid for robust signed volume on offset closed shells
        centered = positions - positions.mean(axis=0, keepdims=True)
        if signed_volume(centered, indices) < 0.0:
            flip = True

    if flip:
        indices = indices.reshape(-1, 3)[:, [0, 2, 1]].reshape(-1).astype(np.uint32)

    normals = compute_smooth_normals(positions, indices)

    if closed_u:
        u_count = u_steps + 1
        for iv in range(v_steps + 1):
            i0 = iv * u_count
            i1 = i0 + u_steps
            avg = normals[i0] + normals[i1]
            nrm = np.linalg.norm(avg)
            if nrm > 1e-6:
                avg /= nrm
                normals[i0] = avg
                normals[i1] = avg

    return normals, indices


def build_loft_mesh(
    ring_fn,
    v_steps: int,
    u_steps: int,
    closed_u: bool = True,
    cap_bottom: bool = False,
    cap_top: bool = False,
    expected_normal_dir: tuple[float, float, float] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Generate a smooth parametric lofted surface with guaranteed outward winding."""
    verts: list[list[float]] = []
    uvs: list[list[float]] = []
    u_count = u_steps + 1

    for iv in range(v_steps + 1):
        v = iv / v_steps
        for iu in range(u_count):
            u_norm = iu / u_steps
            angle = u_norm * 2.0 * math.pi if closed_u else u_norm
            x, y, z = ring_fn(v, angle, u_norm)
            verts.append([float(x), float(y), float(z)])
            uvs.append([float(u_norm), float(v)])

    tris: list[int] = []
    for iv in range(v_steps):
        row0 = iv * u_count
        row1 = (iv + 1) * u_count
        for iu in range(u_steps):
            a = row0 + iu
            b = row0 + iu + 1
            c = row1 + iu
            d = row1 + iu + 1
            tris.extend([a, b, d, a, d, c])

    positions = np.array(verts, dtype=np.float32)
    uv_arr = np.array(uvs, dtype=np.float32)

    if cap_bottom:
        ring_pts = positions[:u_count]
        center = ring_pts.mean(axis=0)
        c_idx = len(positions)
        positions = np.vstack([positions, center[None, :]])
        uv_arr = np.vstack([uv_arr, np.array([[0.5, 0.0]], dtype=np.float32)])
        for iu in range(u_steps):
            tris.extend([c_idx, iu + 1, iu])

    if cap_top:
        top_start = v_steps * u_count
        ring_pts = positions[top_start : top_start + u_count]
        center = ring_pts.mean(axis=0)
        c_idx = len(positions)
        positions = np.vstack([positions, center[None, :]])
        uv_arr = np.vstack([uv_arr, np.array([[0.5, 1.0]], dtype=np.float32)])
        for iu in range(u_steps):
            tris.extend([c_idx, top_start + iu, top_start + iu + 1])

    indices = np.array(tris, dtype=np.uint32)
    normals, indices = ensure_outward_winding(
        positions, indices, closed_u=closed_u, u_steps=u_steps, v_steps=v_steps,
        expected_normal_dir=expected_normal_dir,
    )
    return positions, normals, uv_arr, indices


def build_torus_mesh(
    major_r: float,
    minor_r: float,
    major_segs: int = 44,
    minor_segs: int = 16,
    arc_rad: float = 2.0 * math.pi,
    start_rad: float = 0.0,
    plane: str = "xy",
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    closed = abs(arc_rad - 2.0 * math.pi) < 1e-4

    def fn(v: float, _ang: float, u_norm: float):
        theta = start_rad + u_norm * arc_rad
        phi = v * 2.0 * math.pi
        r = major_r + minor_r * math.cos(phi)
        a = r * math.cos(theta)
        b = r * math.sin(theta)
        c = minor_r * math.sin(phi)
        if plane == "xz":
            return (a, c, b)
        if plane == "yz":
            return (c, b, a)
        return (a, b, c)

    return build_loft_mesh(fn, minor_segs, major_segs, closed_u=closed, cap_bottom=not closed, cap_top=not closed)


def build_ellipsoid_mesh(
    rx: float, ry: float, rz: float,
    cx: float = 0.0, cy: float = 0.0, cz: float = 0.0,
    v_steps: int = 18, u_steps: int = 24,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    def fn(v: float, theta: float, _u: float):
        phi = 0.015 + v * (math.pi - 0.03)
        sp = math.sin(phi)
        cp = -math.cos(phi)
        return (cx + sp * math.cos(theta) * rx, cy + cp * ry, cz + sp * math.sin(theta) * rz)

    return build_loft_mesh(fn, v_steps=v_steps, u_steps=u_steps, closed_u=True, cap_bottom=True, cap_top=True)


def build_sculpted_torso() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Sculpted ergonomic floating companion torso: smooth teardrop lower pod tapering gracefully
    into warm rounded shoulders with a refined waist contour and clean chest facet."""
    y_min, y_max = 0.36, 1.88

    def fn(v: float, theta: float, _u: float):
        y = y_min + (y_max - y_min) * (0.5 - 0.5 * math.cos(v * math.pi))
        s = math.sin(v * math.pi)
        chest_bulge = math.exp(-((v - 0.68) ** 2) / 0.09)
        waist_taper = 1.0 - 0.13 * math.exp(-((v - 0.35) ** 2) / 0.05)
        rx = (0.18 + 0.38 * (s ** 0.72) + 0.13 * chest_bulge) * waist_taper
        rz = (0.16 + 0.25 * (s ** 0.75) + 0.095 * chest_bulge) * waist_taper

        ct = math.cos(theta)
        st = math.sin(theta)
        x = math.copysign(abs(ct) ** 0.93, ct) * rx
        z = math.copysign(abs(st) ** 0.93, st) * rz
        if st > 0:
            z *= 0.97 + 0.03 * math.exp(-((v - 0.62) ** 2) / 0.06)
        else:
            z *= 0.92
        return (x, y, z)

    return build_loft_mesh(fn, v_steps=40, u_steps=52, closed_u=True, cap_bottom=True, cap_top=True)


def build_torso_collar_trim() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Contoured satin-teal mantle ring wrapping smoothly around the upper chest/collar."""
    def fn(v: float, theta: float, _u: float):
        y = 1.66 + 0.21 * v - 0.055 * math.sin(theta) * (1.0 - v)
        rx = 0.49 - 0.20 * v
        rz = 0.34 - 0.12 * v
        return (math.cos(theta) * rx, y, math.sin(theta) * rz)

    return build_loft_mesh(fn, v_steps=16, u_steps=48, closed_u=True, cap_bottom=True, cap_top=True)


def build_waist_band() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Subtle satin-silver contoured equatorial seam accent around the lower waist."""
    def fn(v: float, theta: float, _u: float):
        y = 0.78 + 0.065 * v - 0.025 * math.sin(theta)
        bulge = 1.0 + 0.025 * math.sin(v * math.pi)
        rx = (0.435 + 0.03 * v) * bulge
        rz = (0.315 + 0.02 * v) * bulge
        return (math.cos(theta) * rx, y, math.sin(theta) * rz)

    return build_loft_mesh(fn, v_steps=10, u_steps=44, closed_u=True, cap_bottom=True, cap_top=True)


def build_torso_lower_pod() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Sleek brushed-satin floating stabilizer cap beneath the ceramic torso."""
    def fn(v: float, theta: float, _u: float):
        y = 0.25 + 0.22 * v
        r = 0.16 + 0.18 * math.sin(v * math.pi * 0.72)
        return (math.cos(theta) * r, y, math.sin(theta) * r * 0.86)

    return build_loft_mesh(fn, v_steps=14, u_steps=36, closed_u=True, cap_bottom=True, cap_top=True)


def _head_surface_point(v: float, theta: float) -> tuple[float, float, float]:
    """Shared smooth pebble-contour cranial profile so head shell, visor bezel, and screen align cleanly."""
    phi = 0.015 + v * (math.pi - 0.03)
    sp = math.sin(phi)
    cp = -math.cos(phi)  # -1 chin -> +1 crown

    cheek_factor = 1.0 + 0.065 * math.exp(-((v - 0.43) ** 2) / 0.065)
    chin_taper = 1.0 - 0.09 * max(0.0, 0.34 - v)
    rx = 0.79 * cheek_factor * chin_taper
    ry = 0.58
    rz = 0.63

    ct = math.cos(theta)
    st = math.sin(theta)  # +1 front (+Z), -1 back (-Z)

    x = math.copysign(abs(sp * ct) ** 0.90, ct) * rx
    y = 0.44 + math.copysign(abs(cp) ** 0.94, cp) * ry
    z = math.copysign(abs(sp * st) ** 0.91, st) * rz
    return x, y, z


def build_sculpted_head() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Bespoke rounded pebble-companion cranial shell with warm cheek contour and gentle visor seat."""
    def fn(v: float, theta: float, _u: float):
        x, y, z = _head_surface_point(v, theta)
        st = math.sin(theta)
        # Subtle flattened recess on the front visor window so the curved dark-navy glass sits proud cleanly
        if st > 0.42 and 0.20 < v < 0.80:
            front_blend = ((st - 0.42) / 0.58) ** 1.4
            vert_blend = math.sin(((v - 0.20) / 0.60) * math.pi)
            z -= 0.025 * front_blend * vert_blend
        return (x, y, z)

    return build_loft_mesh(fn, v_steps=40, u_steps=56, closed_u=True, cap_bottom=True, cap_top=True)


def build_rounded_visor_patch(
    half_az: float,
    v_center: float,
    v_half: float,
    z_offset: float,
    scale_xy: float = 1.0,
    corner_pow: float = 3.4,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Curved rounded-pill (superellipse) visor screen or bezel hugging the front cranial shell.
    Guaranteed outward +Z normals and clean upright UV coordinates (u: left->right, v: bottom->top)."""
    # Parametric polar-to-superellipse mapping gives smooth rounded corners with zero jagged edges!
    rings = 18
    segs = 56
    verts: list[list[float]] = []
    uvs: list[list[float]] = []

    def superellipse_uv(r: float, ang: float) -> tuple[float, float]:
        # Maps (r in [0,1], ang in [0, 2pi]) into rounded pill coordinates (sx, sy) in [-1, 1]
        ca = math.cos(ang)
        sa = math.sin(ang)
        # Superellipse radius: (|ca|^p + |sa|^p)^(-1/p)
        denom = (abs(ca) ** corner_pow + abs(sa) ** corner_pow) ** (1.0 / corner_pow)
        sx = (r * ca / denom) if denom > 1e-8 else 0.0
        sy = (r * sa / denom) if denom > 1e-8 else 0.0
        return sx, sy

    def map_point(sx: float, sy: float) -> tuple[float, float, float, float, float]:
        # sx in [-1, 1] -> azimuth around +Z (theta = pi/2 - az, where +az moves +X)
        az = sx * half_az
        theta = math.pi * 0.5 - az  # cos(theta)=sin(az) -> +X when sx>0!
        v_head = v_center + sy * v_half
        x, y, z = _head_surface_point(v_head, theta)
        # Apply gentle outward surface offset along front normal so bezel & screen sit crisp without z-fighting
        # Center is prouder by z_offset, tapering smoothly near edges to hug the ceramic shell
        edge_tuck = 1.0 - 0.18 * (sx * sx + sy * sy) * 0.5
        nx = math.sin(az) * 0.35
        ny = (v_head - 0.5) * 0.25
        nz = math.cos(az)
        x = x * scale_xy + nx * z_offset * 0.45
        y = 0.44 + (y - 0.44) * scale_xy + ny * z_offset * 0.35
        z = z + nz * z_offset * edge_tuck
        u = 0.5 + 0.5 * sx
        v_uv = 0.5 + 0.5 * sy
        return x, y, z, u, v_uv

    # Center vertex (index 0)
    cx, cy, cz, cu, cv = map_point(0.0, 0.0)
    verts.append([cx, cy, cz])
    uvs.append([cu, cv])

    for ir in range(1, rings + 1):
        r = ir / rings
        for iseg in range(segs):
            ang = (iseg / segs) * 2.0 * math.pi
            sx, sy = superellipse_uv(r, ang)
            x, y, z, u, v_uv = map_point(sx, sy)
            verts.append([x, y, z])
            uvs.append([u, v_uv])

    tris: list[int] = []
    # Center fan (ring 1 starts at index 1)
    for iseg in range(segs):
        nseg = (iseg + 1) % segs
        tris.extend([0, 1 + iseg, 1 + nseg])

    # Concentric quads
    for ir in range(1, rings):
        r0 = 1 + (ir - 1) * segs
        r1 = 1 + ir * segs
        for iseg in range(segs):
            nseg = (iseg + 1) % segs
            a = r0 + iseg
            b = r0 + nseg
            c = r1 + iseg
            d = r1 + nseg
            tris.extend([a, c, d, a, d, b])

    positions = np.array(verts, dtype=np.float32)
    uv_arr = np.array(uvs, dtype=np.float32)
    indices = np.array(tris, dtype=np.uint32)
    normals = compute_smooth_normals(positions, indices)
    if float(normals[:, 2].mean()) < 0.0:
        indices = indices.reshape(-1, 3)[:, [0, 2, 1]].reshape(-1).astype(np.uint32)
        normals = compute_smooth_normals(positions, indices)
    assert float(normals[:, 2].mean()) > 0.5, f"Visor normals must face +Z, got {normals[:, 2].mean()}"
    return positions, normals, uv_arr, indices


def build_visor_rim_ring(
    half_az: float,
    v_center: float,
    v_half: float,
    z_offset: float,
    tube_r: float = 0.022,
    corner_pow: float = 3.4,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Sculpted chamfered satin-teal bezel rim framing the rounded-pill optical visor."""
    segs = 64
    tube_segs = 12
    # Precompute centerline along the rounded pill contour
    centers = []
    for i in range(segs):
        ang = (i / segs) * 2.0 * math.pi
        ca = math.cos(ang)
        sa = math.sin(ang)
        denom = (abs(ca) ** corner_pow + abs(sa) ** corner_pow) ** (1.0 / corner_pow)
        sx = ca / denom
        sy = sa / denom
        az = sx * half_az
        theta = math.pi * 0.5 - az
        v_head = v_center + sy * v_half
        x, y, z = _head_surface_point(v_head, theta)
        centers.append(np.array([x, y, z + math.cos(az) * z_offset], dtype=np.float32))
    centers_arr = np.array(centers, dtype=np.float32)

    verts: list[list[float]] = []
    uvs: list[list[float]] = []
    u_count = segs + 1

    for iv in range(tube_segs + 1):
        phi = (iv / tube_segs) * 2.0 * math.pi
        cp = math.cos(phi)
        sp = math.sin(phi)
        for iu in range(u_count):
            idx = iu % segs
            p_prev = centers_arr[(idx - 1) % segs]
            p_curr = centers_arr[idx]
            p_next = centers_arr[(idx + 1) % segs]
            tangent = p_next - p_prev
            tangent /= max(1e-6, float(np.linalg.norm(tangent)))
            # Outward front normal approx (p_curr - head_center)
            out_n = p_curr - np.array([0.0, 0.44, 0.0], dtype=np.float32)
            out_n /= max(1e-6, float(np.linalg.norm(out_n)))
            binorm = np.cross(tangent, out_n)
            binorm /= max(1e-6, float(np.linalg.norm(binorm)))
            normal = np.cross(binorm, tangent)
            normal /= max(1e-6, float(np.linalg.norm(normal)))
            pt = p_curr + (normal * cp + binorm * sp) * tube_r
            verts.append([float(pt[0]), float(pt[1]), float(pt[2])])
            uvs.append([iu / segs, iv / tube_segs])

    tris: list[int] = []
    for iv in range(tube_segs):
        r0 = iv * u_count
        r1 = (iv + 1) * u_count
        for iu in range(segs):
            a, b, c, d = r0 + iu, r0 + iu + 1, r1 + iu, r1 + iu + 1
            tris.extend([a, b, d, a, d, c])

    positions = np.array(verts, dtype=np.float32)
    uv_arr = np.array(uvs, dtype=np.float32)
    indices = np.array(tris, dtype=np.uint32)
    normals, indices = ensure_outward_winding(positions, indices, closed_u=True, u_steps=segs, v_steps=tube_segs)
    return positions, normals, uv_arr, indices


def build_ear_pod(side: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Contoured teardrop acoustic ear-pod hugging the temple curve smoothly."""
    def fn(v: float, theta: float, _u: float):
        r_y = 0.20 * math.sin(v * math.pi * 0.82 + 0.16)
        r_z = 0.175 * math.sin(v * math.pi * 0.82 + 0.16)
        x = side * (0.74 + 0.115 * (v ** 0.78))
        y = 0.44 + math.sin(theta) * r_y - 0.015 * (1.0 - v)
        z = 0.01 + math.cos(theta) * r_z
        return (x, y, z)

    return build_loft_mesh(fn, v_steps=14, u_steps=28, closed_u=True, cap_bottom=True, cap_top=True)


def build_tapered_limb(length: float, r_top_x: float, r_top_z: float, r_bot_x: float, r_bot_z: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Gracefully tapered organic limb segment extending downward from y=0 to y=-length."""
    def fn(v: float, theta: float, _u: float):
        y = -v * length
        end_round = math.sin(min(1.0, v / 0.14) * math.pi * 0.5) if v < 0.14 else (
            math.sin(min(1.0, (1.0 - v) / 0.14) * math.pi * 0.5) if v > 0.86 else 1.0
        )
        taper = 1.0 - v
        belly = 1.0 + 0.075 * math.sin(v * math.pi)
        rx = (r_bot_x + (r_top_x - r_bot_x) * taper) * belly * max(0.24, end_round)
        rz = (r_bot_z + (r_top_z - r_bot_z) * taper) * belly * max(0.24, end_round)
        return (math.cos(theta) * rx, y, math.sin(theta) * rz)

    return build_loft_mesh(fn, v_steps=20, u_steps=24, closed_u=True, cap_bottom=True, cap_top=True)


def build_sculpted_palm() -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Smooth contoured friendly palm (soft oval cushion extending downward from wrist)."""
    def fn(v: float, theta: float, _u: float):
        phi = 0.02 + v * (math.pi - 0.04)
        sp = math.sin(phi)
        cp = -math.cos(phi)
        rx = 0.108 * (1.0 + 0.08 * math.sin(v * math.pi))
        ry = 0.108
        rz = 0.054
        return (math.cos(theta) * sp * rx, -0.085 + cp * ry, math.sin(theta) * sp * rz)

    return build_loft_mesh(fn, v_steps=16, u_steps=22, closed_u=True, cap_bottom=True, cap_top=True)


def build_finger(length: float, radius: float, x_off: float, z_off: float, curl: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Sculpted rounded tapered digit with subtle natural curl."""
    def fn(v: float, theta: float, _u: float):
        y = -v * length
        z_curve = z_off + curl * (v ** 1.7)
        cap = math.sin(min(1.0, (1.0 - v) / 0.22) * math.pi * 0.5) if v > 0.78 else 1.0
        r = radius * (1.0 - 0.22 * v) * max(0.20, cap)
        return (x_off + math.cos(theta) * r, y, z_curve + math.sin(theta) * r)

    return build_loft_mesh(fn, v_steps=12, u_steps=14, closed_u=True, cap_bottom=True, cap_top=True)


def merge_meshes(parts: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    pos_list, nrm_list, uv_list, idx_list = [], [], [], []
    offset = 0
    for p, n, u, i in parts:
        pos_list.append(p)
        nrm_list.append(n)
        uv_list.append(u)
        idx_list.append(i + offset)
        offset += len(p)
    return (
        np.vstack(pos_list).astype(np.float32),
        np.vstack(nrm_list).astype(np.float32),
        np.vstack(uv_list).astype(np.float32),
        np.concatenate(idx_list).astype(np.uint32),
    )


class GlbBuilder:
    """Minimal spec-compliant glTF 2.0 binary (.glb) writer."""

    def __init__(self) -> None:
        self.bin_chunks = bytearray()
        self.buffer_views: list[dict[str, Any]] = []
        self.accessors: list[dict[str, Any]] = []
        self.materials: list[dict[str, Any]] = []
        self.meshes: list[dict[str, Any]] = []
        self.nodes: list[dict[str, Any]] = []

    def _pad4(self) -> None:
        rem = len(self.bin_chunks) % 4
        if rem:
            self.bin_chunks.extend(b"\x00" * (4 - rem))

    def _add_accessor(self, arr: np.ndarray, component_type: int, acc_type: str, target: int, include_minmax: bool = False) -> int:
        self._pad4()
        raw = arr.tobytes()
        offset = len(self.bin_chunks)
        self.bin_chunks.extend(raw)
        bv_idx = len(self.buffer_views)
        self.buffer_views.append({
            "buffer": 0,
            "byteOffset": offset,
            "byteLength": len(raw),
            "target": target,
        })
        acc: dict[str, Any] = {
            "bufferView": bv_idx,
            "componentType": component_type,
            "count": int(arr.shape[0]),
            "type": acc_type,
        }
        if include_minmax:
            acc["min"] = [float(x) for x in arr.min(axis=0)]
            acc["max"] = [float(x) for x in arr.max(axis=0)]
        acc_idx = len(self.accessors)
        self.accessors.append(acc)
        return acc_idx

    def add_material(
        self,
        name: str,
        base_color: list[float],
        metallic: float,
        roughness: float,
        emissive: list[float] | None = None,
        alpha_mode: str = "OPAQUE",
    ) -> int:
        mat: dict[str, Any] = {
            "name": name,
            "pbrMetallicRoughness": {
                "baseColorFactor": base_color,
                "metallicFactor": metallic,
                "roughnessFactor": roughness,
            },
        }
        if emissive:
            mat["emissiveFactor"] = emissive
        if alpha_mode != "OPAQUE":
            mat["alphaMode"] = alpha_mode
        idx = len(self.materials)
        self.materials.append(mat)
        return idx

    def add_mesh(
        self,
        name: str,
        positions: np.ndarray,
        normals: np.ndarray,
        uvs: np.ndarray,
        indices: np.ndarray,
        material_idx: int,
    ) -> int:
        pos_acc = self._add_accessor(positions.astype(np.float32), 5126, "VEC3", 34962, include_minmax=True)
        nrm_acc = self._add_accessor(normals.astype(np.float32), 5126, "VEC3", 34962)
        uv_acc = self._add_accessor(uvs.astype(np.float32), 5126, "VEC2", 34962)
        idx_acc = self._add_accessor(indices.astype(np.uint32), 5125, "SCALAR", 34963)
        mesh_idx = len(self.meshes)
        self.meshes.append({
            "name": name,
            "primitives": [{
                "attributes": {"POSITION": pos_acc, "NORMAL": nrm_acc, "TEXCOORD_0": uv_acc},
                "indices": idx_acc,
                "material": material_idx,
            }],
        })
        return mesh_idx

    def add_node(
        self,
        name: str,
        mesh_idx: int | None = None,
        translation: list[float] | None = None,
        rotation: list[float] | None = None,
        scale: list[float] | None = None,
        children: list[int] | None = None,
    ) -> int:
        node: dict[str, Any] = {"name": name}
        if mesh_idx is not None:
            node["mesh"] = mesh_idx
        if translation is not None:
            node["translation"] = [float(x) for x in translation]
        if rotation is not None:
            node["rotation"] = [float(x) for x in rotation]
        if scale is not None:
            node["scale"] = [float(x) for x in scale]
        if children:
            node["children"] = children
        idx = len(self.nodes)
        self.nodes.append(node)
        return idx

    def export_glb(self, out_path: Path, root_node: int) -> dict[str, Any]:
        self._pad4()
        gltf = {
            "asset": {
                "version": "2.0",
                "generator": "Yaraani Original 3D Character Generator (P15-B v2)",
                "copyright": "Original MediCareAI / Yaraani Healthcare Companion Asset",
            },
            "scene": 0,
            "scenes": [{"name": "YaraaniCharacterScene", "nodes": [root_node]}],
            "nodes": self.nodes,
            "meshes": self.meshes,
            "materials": self.materials,
            "accessors": self.accessors,
            "bufferViews": self.buffer_views,
            "buffers": [{"byteLength": len(self.bin_chunks)}],
        }
        json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
        while len(json_bytes) % 4 != 0:
            json_bytes += b" "

        total_length = 12 + 8 + len(json_bytes) + 8 + len(self.bin_chunks)
        header = struct.pack("<III", 0x46546C67, 2, total_length)
        json_chunk = struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
        bin_chunk = struct.pack("<II", len(self.bin_chunks), 0x004E4942) + bytes(self.bin_chunks)

        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_bytes(header + json_chunk + bin_chunk)

        total_verts = sum(a["count"] for a in self.accessors if a["type"] == "VEC3") // 2
        total_tris = sum(a["count"] for a in self.accessors if a["type"] == "SCALAR") // 3
        return {
            "path": str(out_path),
            "bytes": total_length,
            "kb": round(total_length / 1024.0, 1),
            "nodes": len(self.nodes),
            "meshes": len(self.meshes),
            "materials": len(self.materials),
            "vertices": total_verts,
            "triangles": total_tris,
        }


def build_yaraani_glb(out_path: Path) -> dict[str, Any]:
    b = GlbBuilder()

    # Refined P15-B Yaraani PBR Materials
    # Warm porcelain ceramic (slightly cooler subtle ivory-pearl so highlights & shading model richly)
    m_pearl = b.add_material("YaraaniPearlCeramic", [0.91, 0.945, 0.955, 1.0], metallic=0.06, roughness=0.22)
    m_satin_teal = b.add_material("YaraaniSatinTeal", [0.06, 0.48, 0.45, 1.0], metallic=0.26, roughness=0.28)
    m_deep_navy = b.add_material("YaraaniDeepNavy", [0.045, 0.14, 0.21, 1.0], metallic=0.35, roughness=0.18)
    m_satin_silver = b.add_material("YaraaniSatinSilver", [0.70, 0.80, 0.82, 1.0], metallic=0.45, roughness=0.30)
    m_visor_screen = b.add_material("YaraaniVisorScreen", [0.04, 0.13, 0.20, 1.0], metallic=0.08, roughness=0.08)
    m_status_glow = b.add_material("YaraaniStatusGlow", [0.24, 0.88, 0.78, 1.0], metallic=0.0, roughness=0.15, emissive=[0.16, 0.76, 0.66])
    m_crest_glow = b.add_material("YaraaniCrestGlow", [0.18, 0.82, 0.74, 1.0], metallic=0.05, roughness=0.18, emissive=[0.12, 0.66, 0.58])

    # 1. Sculpted Torso, Satin-Teal Collar Mantle, Waist Accent, Lower Pod & Hover Halo
    torso_m = b.add_mesh("TorsoShellMesh", *build_sculpted_torso(), m_pearl)
    collar_m = b.add_mesh("CollarTrimMesh", *build_torso_collar_trim(), m_satin_teal)
    waist_m = b.add_mesh("WaistBandMesh", *build_waist_band(), m_satin_silver)
    pod_m = b.add_mesh("LowerPodMesh", *build_torso_lower_pod(), m_deep_navy)
    hover_ring_m = b.add_mesh("HoverHaloMesh", *build_torus_mesh(0.31, 0.020, 44, 14, plane="xz"), m_status_glow)

    # Signature Yaraani Chest Crest (sheltering crescent + luminous pulse dot inside recessed navy medallion)
    crest_plate_m = b.add_mesh("CrestPlateMesh", *build_ellipsoid_mesh(0.185, 0.185, 0.036, v_steps=16, u_steps=28), m_deep_navy)
    crest_ring_m = b.add_mesh("CrestRingMesh", *build_torus_mesh(0.178, 0.017, 40, 14, plane="xy"), m_satin_teal)
    crest_arc_m = b.add_mesh(
        "CrestShelteringArcMesh",
        *build_torus_mesh(0.105, 0.022, 30, 12, arc_rad=math.pi * 1.15, start_rad=math.pi * 0.925, plane="xy"),
        m_crest_glow,
    )
    crest_dot_m = b.add_mesh("CrestPulseDotMesh", *build_ellipsoid_mesh(0.034, 0.034, 0.024, cy=0.030, v_steps=14, u_steps=18), m_crest_glow)

    # Contoured dark-navy shoulder socket cups integrated seamlessly into upper torso sides
    sock_l_m = b.add_mesh("ShoulderSocketLMesh", *build_ellipsoid_mesh(0.16, 0.18, 0.17), m_deep_navy)
    sock_r_m = b.add_mesh("ShoulderSocketRMesh", *build_ellipsoid_mesh(0.16, 0.18, 0.17), m_deep_navy)

    torso_node = b.add_node("TorsoShell", mesh_idx=torso_m)
    collar_node = b.add_node("CollarTrim", mesh_idx=collar_m)
    waist_node = b.add_node("WaistBand", mesh_idx=waist_m)
    pod_node = b.add_node("LowerPod", mesh_idx=pod_m)
    hover_node = b.add_node("HoverHalo", translation=[0.0, 0.14, 0.0], mesh_idx=hover_ring_m)
    sock_l_node = b.add_node("ShoulderSocketL", translation=[-0.52, 1.56, 0.01], mesh_idx=sock_l_m)
    sock_r_node = b.add_node("ShoulderSocketR", translation=[0.52, 1.56, 0.01], mesh_idx=sock_r_m)
    crest_group = b.add_node(
        "ChestCrest",
        translation=[0.0, 1.24, 0.478],
        rotation=[-0.045, 0.0, 0.0, 0.999],
        children=[
            b.add_node("CrestPlate", translation=[0.0, 0.0, -0.014], mesh_idx=crest_plate_m),
            b.add_node("CrestRing", mesh_idx=crest_ring_m),
            b.add_node("CrestArc", translation=[0.0, 0.0, 0.014], mesh_idx=crest_arc_m),
            b.add_node("CrestDot", translation=[0.0, 0.0, 0.016], mesh_idx=crest_dot_m),
        ],
    )

    # 2. Articulated Neck Assembly
    def neck_fn(v: float, theta: float, _u: float):
        y = 1.84 + 0.25 * v
        r = 0.155 - 0.025 * math.sin(v * math.pi)
        return (math.cos(theta) * r, y, math.sin(theta) * r * 0.92)

    neck_m = b.add_mesh("NeckColumnMesh", *build_loft_mesh(neck_fn, 12, 24, closed_u=True, cap_bottom=True, cap_top=True), m_deep_navy)
    neck_ring_m = b.add_mesh("NeckRingMesh", *build_torus_mesh(0.155, 0.018, 28, 12, plane="xz"), m_satin_silver)
    neck_node = b.add_node(
        "NeckGroup",
        children=[
            b.add_node("NeckColumn", mesh_idx=neck_m),
            b.add_node("NeckRing", translation=[0.0, 1.97, 0.0], mesh_idx=neck_ring_m),
        ],
    )

    # 3. Sculpted Head Assembly (Pebble Cranium + Rounded-Pill Optical Visor + Chamfered Rim + Ear Pods)
    head_shell_m = b.add_mesh("HeadShellMesh", *build_sculpted_head(), m_pearl)
    # Glossy deep-navy backing bezel slightly larger than screen, plus sculpted satin-teal chamfered rim!
    visor_bezel_m = b.add_mesh(
        "VisorBezelMesh",
        *build_rounded_visor_patch(half_az=0.80, v_center=0.495, v_half=0.255, z_offset=0.012, scale_xy=1.004, corner_pow=3.2),
        m_deep_navy,
    )
    visor_rim_m = b.add_mesh(
        "VisorRimMesh",
        *build_visor_rim_ring(half_az=0.805, v_center=0.495, v_half=0.258, z_offset=0.014, tube_r=0.022, corner_pow=3.2),
        m_satin_teal,
    )
    visor_screen_m = b.add_mesh(
        "VisorScreenMesh",
        *build_rounded_visor_patch(half_az=0.735, v_center=0.495, v_half=0.228, z_offset=0.024, scale_xy=1.0, corner_pow=3.2),
        m_visor_screen,
    )
    ear_l_m = b.add_mesh("EarPodLMesh", *build_ear_pod(-1), m_pearl)
    ear_r_m = b.add_mesh("EarPodRMesh", *build_ear_pod(1), m_pearl)
    ear_cap_l_m = b.add_mesh("EarCapLMesh", *build_ellipsoid_mesh(0.03, 0.125, 0.11), m_deep_navy)
    ear_cap_r_m = b.add_mesh("EarCapRMesh", *build_ellipsoid_mesh(0.03, 0.125, 0.11), m_deep_navy)
    ear_ring_l_m = b.add_mesh("EarRingLMesh", *build_torus_mesh(0.135, 0.017, 28, 12, plane="yz"), m_status_glow)
    ear_ring_r_m = b.add_mesh("EarRingRMesh", *build_torus_mesh(0.135, 0.017, 28, 12, plane="yz"), m_status_glow)

    head_group = b.add_node(
        "HeadGroup",
        translation=[0.0, 2.02, 0.0],
        children=[
            b.add_node("HeadShell", mesh_idx=head_shell_m),
            b.add_node("VisorBezel", mesh_idx=visor_bezel_m),
            b.add_node("VisorRim", mesh_idx=visor_rim_m),
            b.add_node("FaceVisor", mesh_idx=visor_screen_m),
            b.add_node("EarPodL", mesh_idx=ear_l_m),
            b.add_node("EarPodR", mesh_idx=ear_r_m),
            b.add_node("EarCapL", translation=[-0.835, 0.44, 0.01], mesh_idx=ear_cap_l_m),
            b.add_node("EarCapR", translation=[0.835, 0.44, 0.01], mesh_idx=ear_cap_r_m),
            b.add_node("EarRingL", translation=[-0.85, 0.44, 0.01], mesh_idx=ear_ring_l_m),
            b.add_node("EarRingR", translation=[0.85, 0.44, 0.01], mesh_idx=ear_ring_r_m),
        ],
    )

    # 4. Sculpted Articulated Arms + Wrist Halo + Articulated Hands (Palm + Thumb + 4 Fingers)
    def build_arm_rig(side: int) -> int:
        tag = "L" if side < 0 else "R"

        sh_joint_m = b.add_mesh(f"ShoulderJoint{tag}Mesh", *build_ellipsoid_mesh(0.135, 0.135, 0.135), m_satin_silver)
        upper_m = b.add_mesh(f"UpperArm{tag}Mesh", *build_tapered_limb(0.46, 0.132, 0.128, 0.104, 0.104), m_pearl)
        elbow_joint_m = b.add_mesh(f"ElbowJoint{tag}Mesh", *build_ellipsoid_mesh(0.102, 0.102, 0.102), m_deep_navy)
        forearm_m = b.add_mesh(f"Forearm{tag}Mesh", *build_tapered_limb(0.40, 0.108, 0.108, 0.082, 0.086), m_pearl)
        wrist_ring_m = b.add_mesh(f"WristRing{tag}Mesh", *build_torus_mesh(0.088, 0.013, 24, 10, plane="xz"), m_status_glow)
        palm_m = b.add_mesh(f"Palm{tag}Mesh", *build_sculpted_palm(), m_pearl)

        finger_parts = [
            build_finger(0.108, 0.021, side * -0.058, 0.012, 0.030),
            build_finger(0.124, 0.022, side * -0.019, 0.015, 0.034),
            build_finger(0.116, 0.021, side * 0.020, 0.013, 0.032),
            build_finger(0.098, 0.019, side * 0.056, 0.008, 0.026),
        ]
        fingers_m = b.add_mesh(f"Fingers{tag}Mesh", *merge_meshes(finger_parts), m_pearl)
        thumb_m = b.add_mesh(f"Thumb{tag}Mesh", *build_finger(0.090, 0.023, 0.0, 0.0, 0.020), m_pearl)

        fingers_node = b.add_node(f"Fingers{tag}", translation=[0.0, -0.165, 0.006], mesh_idx=fingers_m)
        thumb_node = b.add_node(
            f"Thumb{tag}",
            translation=[side * -0.088, -0.070, 0.022],
            rotation=[0.0, 0.0, math.sin(side * 0.28), math.cos(side * 0.28)],
            mesh_idx=thumb_m,
        )
        hand_node = b.add_node(
            f"Hand{tag}",
            translation=[0.0, -0.405, 0.014],
            children=[
                b.add_node(f"Palm{tag}", mesh_idx=palm_m),
                fingers_node,
                thumb_node,
            ],
        )
        elbow_node = b.add_node(
            f"Elbow{tag}",
            translation=[0.0, -0.48, 0.0],
            children=[
                b.add_node(f"ElbowJoint{tag}", mesh_idx=elbow_joint_m),
                b.add_node(f"Forearm{tag}", translation=[0.0, -0.02, 0.0], mesh_idx=forearm_m),
                b.add_node(f"WristRing{tag}", translation=[0.0, -0.37, 0.0], mesh_idx=wrist_ring_m),
                hand_node,
            ],
        )
        return b.add_node(
            f"Shoulder{tag}",
            translation=[side * 0.61, 1.56, 0.02],
            children=[
                b.add_node(f"ShoulderJoint{tag}", mesh_idx=sh_joint_m),
                b.add_node(f"UpperArm{tag}", translation=[0.0, -0.03, 0.0], mesh_idx=upper_m),
                elbow_node,
            ],
        )

    arm_l = build_arm_rig(-1)
    arm_r = build_arm_rig(1)

    body_group = b.add_node(
        "BodyGroup",
        children=[
            torso_node, collar_node, waist_node, pod_node, hover_node,
            sock_l_node, sock_r_node, crest_group, neck_node, head_group, arm_l, arm_r,
        ],
    )
    root_node = b.add_node("YaraaniRoot", children=[body_group])
    return b.export_glb(out_path, root_node)


def main() -> int:
    repo = Path(__file__).resolve().parent.parent
    out_path = repo / "src" / "MediCareAI.Api" / "wwwroot" / "models" / "yaraani-character.glb"
    stats = build_yaraani_glb(out_path)
    print(json.dumps(stats, indent=2))
    assert stats["bytes"] < 3 * 1024 * 1024, f"GLB exceeds 3 MB budget: {stats['kb']} KB"
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
