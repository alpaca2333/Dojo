#!/usr/bin/env python3
"""Adds 12 radial 3-bone skirt chains (36 bones) to SchoolGirl GLB and re-skins
Mesh0/Primitive14 (MI_JAP_SKIRT_04) for GPU-skinned `bone_dynamics` simulation.

Idempotent: if `skirt_00_01` already exists in the GLB, exits without duplicating.
Stdlib only.
"""
import json
import math
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GLB_PATH = ROOT / 'assets/models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.glb'

NUM_CHAINS = 12
LEVEL_YS = [1.09, 0.96, 0.83]  # _01 (upper), _02 (mid), _03 (lower)
Y_FIXED = 1.14  # >= Y_FIXED keeps 100% original waist skinning
Y_FREE = 1.04   # <= Y_FREE uses 100% skirt bone skinning


def mat4_identity():
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


def mat4_mul(a, b):
    # Column-major 4x4: m[col*4 + row]
    out = [0.0] * 16
    for col in range(4):
        for row in range(4):
            out[col * 4 + row] = sum(a[k * 4 + row] * b[col * 4 + k] for k in range(4))
    return out


def mat4_inv(m):
    rows = [
        [m[col * 4 + row] for col in range(4)] + [float(row == col) for col in range(4)]
        for row in range(4)
    ]
    for col in range(4):
        pivot = max(range(col, 4), key=lambda r: abs(rows[r][col]))
        rows[col], rows[pivot] = rows[pivot], rows[col]
        scale = rows[col][col]
        rows[col] = [v / scale for v in rows[col]]
        for row in range(4):
            if row != col:
                f = rows[row][col]
                rows[row] = [v - f * w for v, w in zip(rows[row], rows[col])]
    return [rows[row][col + 4] for col in range(4) for row in range(4)]


def mat4_from_trs(t, q, s):
    x, y, z, w = q
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    sx, sy, sz = s
    return [
        (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0.0,
        (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0.0,
        (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0.0,
        t[0], t[1], t[2], 1.0,
    ]


def mat4_to_trs(m):
    tx, ty, tz = m[12], m[13], m[14]
    sx = math.sqrt(m[0] ** 2 + m[1] ** 2 + m[2] ** 2) or 1.0
    sy = math.sqrt(m[4] ** 2 + m[5] ** 2 + m[6] ** 2) or 1.0
    sz = math.sqrt(m[8] ** 2 + m[9] ** 2 + m[10] ** 2) or 1.0
    r00, r10, r20 = m[0] / sx, m[1] / sx, m[2] / sx
    r01, r11, r21 = m[4] / sy, m[5] / sy, m[6] / sy
    r02, r12, r22 = m[8] / sz, m[9] / sz, m[10] / sz
    tr = r00 + r11 + r22
    if tr > 0:
        s = math.sqrt(tr + 1.0) * 2.0
        qw = 0.25 * s
        qx = (r21 - r12) / s
        qy = (r02 - r20) / s
        qz = (r10 - r01) / s
    elif r00 > r11 and r00 > r22:
        s = math.sqrt(1.0 + r00 - r11 - r22) * 2.0
        qw = (r21 - r12) / s
        qx = 0.25 * s
        qy = (r01 + r10) / s
        qz = (r02 + r20) / s
    elif r11 > r22:
        s = math.sqrt(1.0 + r11 - r00 - r22) * 2.0
        qw = (r02 - r20) / s
        qx = (r01 + r10) / s
        qy = 0.25 * s
        qz = (r12 + r21) / s
    else:
        s = math.sqrt(1.0 + r22 - r00 - r11) * 2.0
        qw = (r10 - r01) / s
        qx = (r02 + r20) / s
        qy = (r12 + r21) / s
        qz = 0.25 * s
    qn = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) or 1.0
    return [tx, ty, tz], [qx / qn, qy / qn, qz / qn, qw / qn], [sx, sy, sz]


def quantize_weights_u8(weights):
    """Quantizes 4 non-negative floats to 4 uint8 values summing to 255."""
    total = sum(weights)
    if total <= 1e-8:
        return [255, 0, 0, 0]
    scaled = [w / total * 255.0 for w in weights]
    ints = [int(math.floor(v)) for v in scaled]
    rem = 255 - sum(ints)
    fracs = sorted(range(4), key=lambda i: scaled[i] - ints[i], reverse=True)
    for i in range(rem):
        ints[fracs[i]] += 1
    return ints


def angle_diff(a, b):
    d = (a - b + math.pi) % (2 * math.pi) - math.pi
    return abs(d)


def main():
    raw = GLB_PATH.read_bytes()
    magic, version, _ = struct.unpack_from('<III', raw, 0)
    assert magic == 0x46546C67 and version == 2
    json_len, json_type = struct.unpack_from('<II', raw, 12)
    assert json_type == 0x4E4F534A
    doc = json.loads(raw[20:20 + json_len].decode('utf-8'))
    bin_off = 20 + json_len
    bin_len, bin_type = struct.unpack_from('<II', raw, bin_off)
    assert bin_type == 0x004E4942
    binary = bytearray(raw[bin_off + 8:bin_off + 8 + bin_len])

    if any(n.get('name') == 'skirt_00_01' for n in doc['nodes']):
        print('Skirt bones already present in GLB; skipping.')
        return

    def read_acc(index):
        a = doc['accessors'][index]
        bv = doc['bufferViews'][a['bufferView']]
        count = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
        fmt = {5126: 'f', 5123: 'H', 5125: 'I', 5121: 'B'}[a['componentType']]
        size = struct.calcsize(fmt) * count
        stride = bv.get('byteStride', size)
        base = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
        return [struct.unpack_from('<' + fmt * count, binary, base + k * stride) for k in range(a['count'])]

    skin = doc['skins'][0]
    joint_node_indices = list(skin['joints'])
    joint_names = [doc['nodes'][ni]['name'] for ni in joint_node_indices]
    ibms = [list(m) for m in read_acc(skin['inverseBindMatrices'])]

    pelvis_joint_idx = joint_names.index('pelvis')
    pelvis_node_idx = joint_node_indices[pelvis_joint_idx]
    pelvis_world = mat4_inv(ibms[pelvis_joint_idx])
    pelvis_world_inv = ibms[pelvis_joint_idx]

    # Locate skirt primitive
    skirt_prim = next(
        p for mesh in doc['meshes'] for p in mesh['primitives']
        if doc['materials'][p['material']]['name'] == 'MI_JAP_SKIRT_04'
    )
    positions = read_acc(skirt_prim['attributes']['POSITION'])
    j0_acc_idx = skirt_prim['attributes']['JOINTS_0']
    w0_acc_idx = skirt_prim['attributes']['WEIGHTS_0']
    j1_acc_idx = skirt_prim['attributes'].get('JOINTS_1')
    w1_acc_idx = skirt_prim['attributes'].get('WEIGHTS_1')
    old_j0 = read_acc(j0_acc_idx)
    old_w0 = read_acc(w0_acc_idx)

    # Compute skirt center from waist slice
    waist_pts = [p for p in positions if 1.08 <= p[1] <= 1.18]
    cx = sum(p[0] for p in waist_pts) / len(waist_pts)
    cz = sum(p[2] for p in waist_pts) / len(waist_pts)

    # Sample actual skirt radius at each (chain, level)
    chain_world_pos = []  # [chain][level] -> (x, y, z)
    for k in range(NUM_CHAINS):
        theta = k * (2.0 * math.pi / NUM_CHAINS)
        levels = []
        prev_r = 0.11
        for lvl, y_lvl in enumerate(LEVEL_YS):
            pts = [
                p for p in positions
                if abs(p[1] - y_lvl) <= 0.045
                and angle_diff(math.atan2(p[2] - cz, p[0] - cx), theta) <= math.radians(22.0)
            ]
            if pts:
                rs = sorted(math.hypot(p[0] - cx, p[2] - cz) for p in pts)
                r = rs[len(rs) // 2]
            else:
                r = prev_r + 0.025
            r = max(r, prev_r)
            prev_r = r
            levels.append((cx + r * math.cos(theta), y_lvl, cz + r * math.sin(theta)))
        chain_world_pos.append(levels)

    # Append 36 new skirt bone nodes under pelvis + IBMs
    pelvis_children = doc['nodes'][pelvis_node_idx].setdefault('children', [])
    skirt_joint_indices = [[0] * 3 for _ in range(NUM_CHAINS)]  # [chain][level] -> joint_idx in skin.joints

    for k in range(NUM_CHAINS):
        parent_node_idx = pelvis_node_idx
        prev_world_pos = None
        for lvl in range(3):
            px, py, pz = chain_world_pos[k][lvl]
            bone_world = [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                px, py, pz, 1.0,
            ]
            if lvl == 0:
                local_m = mat4_mul(pelvis_world_inv, bone_world)
                t, q, _ = mat4_to_trs(local_m)
            else:
                t = [px - prev_world_pos[0], py - prev_world_pos[1], pz - prev_world_pos[2]]
                q = [0.0, 0.0, 0.0, 1.0]

            new_node_idx = len(doc['nodes'])
            doc['nodes'].append({
                'name': f'skirt_{k:02d}_{lvl + 1:02d}',
                'translation': [round(v, 6) for v in t],
                'rotation': [round(v, 6) for v in q],
            })
            if lvl == 0:
                pelvis_children.append(new_node_idx)
            else:
                doc['nodes'][parent_node_idx].setdefault('children', []).append(new_node_idx)

            new_joint_idx = len(skin['joints'])
            skin['joints'].append(new_node_idx)
            ibms.append([
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                -px, -py, -pz, 1.0,
            ])
            skirt_joint_indices[k][lvl] = new_joint_idx
            parent_node_idx = new_node_idx
            prev_world_pos = (px, py, pz)

    assert len(skin['joints']) <= 255, 'Joint count exceeds uint8 JOINTS_0 range'

    # Re-skin skirt primitive vertices in-place
    thigh_joints = {i for i, name in enumerate(joint_names) if 'thigh' in name.lower()}
    j0_acc = doc['accessors'][j0_acc_idx]
    w0_acc = doc['accessors'][w0_acc_idx]
    j0_bv = doc['bufferViews'][j0_acc['bufferView']]
    w0_bv = doc['bufferViews'][w0_acc['bufferView']]
    j0_base = j0_bv.get('byteOffset', 0) + j0_acc.get('byteOffset', 0)
    w0_base = w0_bv.get('byteOffset', 0) + w0_acc.get('byteOffset', 0)
    j0_stride = j0_bv.get('byteStride', 4)
    w0_stride = w0_bv.get('byteStride', 4)

    w1_base = w1_stride = j1_base = j1_stride = None
    if w1_acc_idx is not None and j1_acc_idx is not None:
        w1_acc = doc['accessors'][w1_acc_idx]
        w1_bv = doc['bufferViews'][w1_acc['bufferView']]
        w1_base = w1_bv.get('byteOffset', 0) + w1_acc.get('byteOffset', 0)
        w1_stride = w1_bv.get('byteStride', 4)
        j1_acc = doc['accessors'][j1_acc_idx]
        j1_bv = doc['bufferViews'][j1_acc['bufferView']]
        j1_base = j1_bv.get('byteOffset', 0) + j1_acc.get('byteOffset', 0)
        j1_stride = j1_bv.get('byteStride', 4)

    reskinned_count = 0
    for vi, (px, py, pz) in enumerate(positions):
        if py >= Y_FIXED:
            continue
        t_free = max(0.0, min(1.0, (Y_FIXED - py) / (Y_FIXED - Y_FREE)))
        skirt_alpha = t_free * t_free * (3.0 - 2.0 * t_free)

        # Azimuthal blend between the 2 nearest radial chains
        ang = math.atan2(pz - cz, px - cx) % (2.0 * math.pi)
        sector = ang / (2.0 * math.pi) * NUM_CHAINS
        k0 = int(math.floor(sector)) % NUM_CHAINS
        k1 = (k0 + 1) % NUM_CHAINS
        f_ang = sector - math.floor(sector)
        w_k0, w_k1 = 1.0 - f_ang, f_ang

        # Vertical blend across LEVEL_YS [1.09, 0.96, 0.83]
        if py >= LEVEL_YS[0]:
            lvl_a, lvl_b, f_v = 0, 0, 0.0
        elif py >= LEVEL_YS[1]:
            lvl_a, lvl_b = 0, 1
            f_v = (LEVEL_YS[0] - py) / (LEVEL_YS[0] - LEVEL_YS[1])
        elif py >= LEVEL_YS[2]:
            lvl_a, lvl_b = 1, 2
            f_v = (LEVEL_YS[1] - py) / (LEVEL_YS[1] - LEVEL_YS[2])
        else:
            lvl_a, lvl_b, f_v = 2, 2, 0.0

        if skirt_alpha < 0.999:
            # Blend waist (non-thigh original joints) with top skirt bones
            orig_pairs = [
                (j, w / 255.0) for j, w in zip(old_j0[vi], old_w0[vi])
                if w > 0 and j not in thigh_joints
            ]
            if not orig_pairs:
                orig_pairs = [(pelvis_joint_idx, 1.0)]
            orig_sum = sum(w for _, w in orig_pairs)
            orig_pairs.sort(key=lambda x: x[1], reverse=True)
            orig_pairs = [(j, (w / orig_sum) * (1.0 - skirt_alpha)) for j, w in orig_pairs[:2]]

            candidates = list(orig_pairs) + [
                (skirt_joint_indices[k0][0], w_k0 * skirt_alpha),
                (skirt_joint_indices[k1][0], w_k1 * skirt_alpha),
            ]
        else:
            if lvl_a == lvl_b:
                candidates = [
                    (skirt_joint_indices[k0][lvl_a], w_k0),
                    (skirt_joint_indices[k1][lvl_a], w_k1),
                ]
            else:
                candidates = [
                    (skirt_joint_indices[k0][lvl_a], w_k0 * (1.0 - f_v)),
                    (skirt_joint_indices[k1][lvl_a], w_k1 * (1.0 - f_v)),
                    (skirt_joint_indices[k0][lvl_b], w_k0 * f_v),
                    (skirt_joint_indices[k1][lvl_b], w_k1 * f_v),
                ]

        # Deduplicate & keep top 4
        merged = {}
        for j, w in candidates:
            merged[j] = merged.get(j, 0.0) + w
        top4 = sorted(merged.items(), key=lambda x: x[1], reverse=True)[:4]
        while len(top4) < 4:
            top4.append((0, 0.0))

        js = [j for j, _ in top4]
        ws = quantize_weights_u8([w for _, w in top4])
        struct.pack_into('<4B', binary, j0_base + vi * j0_stride, *js)
        struct.pack_into('<4B', binary, w0_base + vi * w0_stride, *ws)
        if w1_base is not None:
            struct.pack_into('<4B', binary, j1_base + vi * j1_stride, 0, 0, 0, 0)
            struct.pack_into('<4B', binary, w1_base + vi * w1_stride, 0, 0, 0, 0)
        reskinned_count += 1

    # Append new IBM bufferView (4-byte aligned)
    while len(binary) % 4 != 0:
        binary.append(0)
    new_ibm_offset = len(binary)
    for m in ibms:
        binary.extend(struct.pack('<16f', *m))
    new_ibm_bytes = len(ibms) * 64
    new_bv_idx = len(doc['bufferViews'])
    doc['bufferViews'].append({
        'buffer': 0,
        'byteOffset': new_ibm_offset,
        'byteLength': new_ibm_bytes,
    })
    ibm_acc = doc['accessors'][skin['inverseBindMatrices']]
    ibm_acc['bufferView'] = new_bv_idx
    ibm_acc['byteOffset'] = 0
    ibm_acc['count'] = len(ibms)
    doc['buffers'][0]['byteLength'] = len(binary)

    # Re-pack GLB v2
    json_bytes = json.dumps(doc, separators=(',', ':')).encode('utf-8')
    while len(json_bytes) % 4 != 0:
        json_bytes += b' '
    while len(binary) % 4 != 0:
        binary.append(0)
    total_len = 12 + 8 + len(json_bytes) + 8 + len(binary)
    out = bytearray()
    out.extend(struct.pack('<III', 0x46546C67, 2, total_len))
    out.extend(struct.pack('<II', len(json_bytes), 0x4E4F534A))
    out.extend(json_bytes)
    out.extend(struct.pack('<II', len(binary), 0x004E4942))
    out.extend(binary)
    GLB_PATH.write_bytes(bytes(out))

    root_names = [f'skirt_{k:02d}_01' for k in range(NUM_CHAINS)]
    print(f'Added {NUM_CHAINS * 3} skirt bones (total joints: {len(skin["joints"])}), re-skinned {reskinned_count}/{len(positions)} skirt verts.')
    print('Skirt rootBones:', root_names)


if __name__ == '__main__':
    main()
