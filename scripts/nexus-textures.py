#!/usr/bin/env python3
"""Prepare downscaled texture copies of a textured OBJ for nxsbuild.

nxsbuild packs the texture under each node into one image of at most ~16K
and gives up (exit 0, no output) when it doesn't fit. A survey textured at
full photo resolution (e.g. 82 atlases of 8192x8192) doesn't fit, so this
writes, into OUT_DIR:

  <obj name>     symlink to the original OBJ (nxsbuild resolves the mtllib
                 and the texture files next to the path it is given)
  <mtl name>     copy of the original MTL
  <texture>      each map_Kd texture, downscaled by the same power of two
                 so the total fits BUDGET_MPX (UVs are normalized, so the
                 mesh itself is unchanged)

Nothing is written when the textures already fit (or can't be read): the
caller then builds from the originals. Runs in ODM's Python (rasterio).

usage: nexus-textures.py OBJ OUT_DIR [BUDGET_MPX]
"""
import os
import shutil
import sys

import rasterio
from rasterio.enums import Resampling

DEFAULT_BUDGET_MPX = 1024


def mtl_of(obj_path):
    with open(obj_path) as f:
        for line in f:
            if line.startswith('mtllib '):
                return os.path.join(os.path.dirname(obj_path), line[7:].strip().strip('"'))
    # nxsbuild's fallback: <obj base name>.mtl
    return os.path.splitext(obj_path)[0] + '.mtl'


def textures_of(mtl_path):
    names = []
    with open(mtl_path) as f:
        for line in f:
            if line.startswith('map_Kd '):
                name = line[7:].strip()
                if name not in names:
                    names.append(name)
    return names


def factor_for(total_px, budget_px):
    factor = 1
    if budget_px > 0:
        while total_px / float(factor * factor) > budget_px:
            factor *= 2
    return factor


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    obj_path = os.path.abspath(sys.argv[1])
    out_dir = os.path.abspath(sys.argv[2])
    budget_mpx = float(sys.argv[3]) if len(sys.argv) > 3 else DEFAULT_BUDGET_MPX

    mtl_path = mtl_of(obj_path)
    tex_dir = os.path.dirname(obj_path)
    names = textures_of(mtl_path)
    if not names:
        print('No textures in %s, nothing to downscale' % mtl_path)
        return 0

    info = {}
    for name in names:
        with rasterio.open(os.path.join(tex_dir, name)) as src:
            info[name] = (src.count, src.height, src.width, src.dtypes[0])
    if any(dtype != 'uint8' for _, _, _, dtype in info.values()):
        print('Textures are not 8-bit, using them as they are')
        return 0

    total_px = sum(h * w for _, h, w, _ in info.values())
    factor = factor_for(total_px, budget_mpx * 1e6)
    if factor == 1:
        print('Textures total %.0f Mpx, within the %.0f Mpx Nexus budget: using them as they are' % (total_px / 1e6, budget_mpx))
        return 0
    print('Textures total %.0f Mpx, over the %.0f Mpx Nexus budget: downscaling %d textures %dx'
          % (total_px / 1e6, budget_mpx, len(names), factor))

    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir)

    for name in names:
        bands, h, w, _ = info[name]
        dst_path = os.path.join(out_dir, name)
        os.makedirs(os.path.dirname(dst_path), exist_ok=True)
        with rasterio.open(os.path.join(tex_dir, name)) as src:
            data = src.read(out_shape=(bands, max(1, h // factor), max(1, w // factor)), resampling=Resampling.average)
        _, oh, ow = data.shape
        with rasterio.open(dst_path, 'w', driver='PNG', count=bands, height=oh, width=ow, dtype='uint8') as dst:
            dst.write(data)
        aux = dst_path + '.aux.xml'
        if os.path.exists(aux):
            os.remove(aux)

    shutil.copyfile(mtl_path, os.path.join(out_dir, os.path.basename(mtl_path)))
    os.symlink(obj_path, os.path.join(out_dir, os.path.basename(obj_path)))
    print('Wrote downscaled textures to %s' % out_dir)
    return 0


if __name__ == '__main__':
    sys.exit(main())
