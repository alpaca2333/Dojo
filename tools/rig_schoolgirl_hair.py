#!/usr/bin/env python3
"""Adds 8 radial 4-bone hair chains (32 bones) under `head` in SchoolGirl GLB
and re-skins the movable (`loose_*`-weighted) hair vertices of Mesh0/Primitive2
for smooth GPU-skinned `bone_dynamics` simulation.

Idempotent: if `hair_00_01` already exists in the GLB, exits without duplicating.
Stdlib only.
"""
import json
import math
import struct
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GLB_PATH = ROOT / 'assets/models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.glb'

# 8 well-balanced hair strand sectors (back-angle in degrees: 0 = straight back -Z, + = left +X, - = right -X)
CHAIN_CENTERS_DEG = [-92.0, -58.0, -38.0, -18.0, 0.0, 18.0, 38.0, 60.0]
BONES_PER_CHAIN = 4


def mat4_mul(a, b):
    out = [0.0] * 16
    for col in range(4):
        for row in range(4):
            out[col * 4 + row] = sum(a[k * 4 + row] * b[col * 4 + k] for k in range(4))
    return out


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


def back_angle_deg(pt):
    # 0 = straight back (-Z), +90 = left (+X), -90 = right (-X)
    return math.degrees(math.atan2(pt[0], -pt[2]))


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

    if any(n.get('name') == 'hair_00_01' for n in doc['nodes']):
        print('Hair strand bones already present in GLB; skipping.')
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

    head_joint_idx = joint_names.index('head')
    head_node_idx = joint_node_indices[head_joint_idx]
    head_world_inv = ibms[head_joint_idx]
    loose_joints = {i for i, name in enumerate(joint_names) if name.startswith('loose_')}

    # Locate hair primitive (Mesh0/Primitive2)
    hair_prim = next(
        p for mesh in doc['meshes'] for p in mesh['primitives']
        if doc['materials'][p['material']]['name'].startswith('MI_JAP_Hair_05')
    )
    positions = read_acc(hair_prim['attributes']['POSITION'])
    indices = [int(v[0]) for v in read_acc(hair_prim['indices'])]
    j0_acc_idx = hair_prim['attributes']['JOINTS_0']
    w0_acc_idx = hair_prim['attributes']['WEIGHTS_0']
    j1_acc_idx = hair_prim['attributes'].get('JOINTS_1')
    w1_acc_idx = hair_prim['attributes'].get('WEIGHTS_1')
    old_j0 = read_acc(j0_acc_idx)
    old_w0 = read_acc(w0_acc_idx)

    # Connected components (hair cards) so each individual strand card stays cohesive
    n_verts = len(positions)
    parent = list(range(n_verts))
    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for i in range(0, len(indices), 3):
        a, b, c = indices[i], indices[i + 1], indices[i + 2]
        ra, rb, rc = find(a), find(b), find(c)
        parent[rb] = ra
        parent[rc] = ra
    comps = defaultdict(list)
    for vi in range(n_verts):
        comps[find(vi)].append(vi)

    # Compute each hair card's median back-angle
    comp_angle = {}
    for cid, vs in comps.items():
        angs = sorted(back_angle_deg(positions[v]) for v in vs)
        comp_angle[cid] = angs[len(angs) // 2]

    # Collect movable (loose-weighted) vertices per chain sector to place bones accurately
    num_chains = len(CHAIN_CENTERS_DEG)
    sector_verts = [[] for _ in range(num_chains)]
    for vi, (pt, js, ws) in enumerate(zip(positions, old_j0, old_w0)):
        lw = sum(w for j, w in zip(js, ws) if j in loose_joints) / (sum(ws) or 1.0)
        if lw < 0.05:
            continue
        ang = comp_angle[find(vi)]
        best_c = min(range(num_chains), key=lambda c: abs(ang - CHAIN_CENTERS_DEG[c]))
        sector_verts[best_c].append(pt)

    # Build 4-bone chain world positions for each of the 8 strands
    chain_world_pos = []  # [chain][level] -> (x, y, z)
    chain_ys = []         # [chain][level] -> y
    for c in range(num_chains):
        pts = sector_verts[c]
        ys_sorted = sorted(p[1] for p in pts)
        y_top = min(1.64, ys_sorted[int(len(ys_sorted) * 0.85)])
        y_bot = max(ys_sorted[int(len(ys_sorted) * 0.05)] + 0.03, ys_sorted[0] + 0.02)
        if y_top - y_bot < 0.09:
            y_bot = y_top - 0.09
        lvl_ys = [
            y_top - (y_top - y_bot) * (lvl / (BONES_PER_CHAIN - 1))
            for lvl in range(BONES_PER_CHAIN)
        ]
        chain_ys.append(lvl_ys)
        levels = []
        for lvl, y_lvl in enumerate(lvl_ys):
            band = [p for p in pts if abs(p[1] - y_lvl) <= 0.045]
            if not band:
                band = sorted(pts, key=lambda p: abs(p[1] - y_lvl))[:12]
            mx = sorted(p[0] for p in band)[len(band) // 2]
            mz = sorted(p[2] for p in band)[len(band) // 2]
            levels.append((mx, y_lvl, mz))
        chain_world_pos.append(levels)

    # Append 32 new hair bone nodes under `head` + IBMs
    head_children = doc['nodes'][head_node_idx].setdefault('children', [])
    hair_joint_indices = [[0] * BONES_PER_CHAIN for _ in range(num_chains)]

    for c in range(num_chains):
        parent_node_idx = head_node_idx
        prev_world_pos = None
        for lvl in range(BONES_PER_CHAIN):
            px, py, pz = chain_world_pos[c][lvl]
            bone_world = [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                px, py, pz, 1.0,
            ]
            if lvl == 0:
                local_m = mat4_mul(head_world_inv, bone_world)
                t, q, _ = mat4_to_trs(local_m)
            else:
                t = [px - prev_world_pos[0], py - prev_world_pos[1], pz - prev_world_pos[2]]
                q = [0.0, 0.0, 0.0, 1.0]

            new_node_idx = len(doc['nodes'])
            doc['nodes'].append({
                'name': f'hair_{c:02d}_{lvl + 1:02d}',
                'translation': [round(v, 6) for v in t],
                'rotation': [round(v, 6) for v in q],
            })
            if lvl == 0:
                head_children.append(new_node_idx)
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
            hair_joint_indices[c][lvl] = new_joint_idx
            parent_node_idx = new_node_idx
            prev_world_pos = (px, py, pz)

    assert len(skin['joints']) <= 255, 'Joint count exceeds uint8 JOINTS_0 range'

    # Re-skin movable hair vertices in-place (preserving original scalp/head pin weight!)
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

    reskinned = 0
    for vi, (px, py, pz) in enumerate(positions):
        total_w = sum(old_w0[vi]) or 1.0
        loose_w = sum(w for j, w in zip(old_j0[vi], old_w0[vi]) if j in loose_joints) / total_w
        if loose_w < 0.01:
            continue

        # Assign card to its primary chain (smooth blend only when card sits right on a boundary)
        card_ang = comp_angle[find(vi)]
        # Find nearest chain
        c0 = min(range(num_chains), key=lambda c: abs(card_ang - CHAIN_CENTERS_DEG[c]))
        lvl_ys = chain_ys[c0]

        # Vertical linear blend along this chain's 4 bones
        if py >= lvl_ys[0]:
            la, lb, fv = 0, 0, 0.0
        elif py <= lvl_ys[-1]:
            la, lb, fv = BONES_PER_CHAIN - 1, BONES_PER_CHAIN - 1, 0.0
        else:
            la = 0
            for k in range(BONES_PER_CHAIN - 1):
                if lvl_ys[k] >= py >= lvl_ys[k + 1]:
                    la = k
                    break
            lb = la + 1
            fv = (lvl_ys[la] - py) / max(lvl_ys[la] - lvl_ys[lb], 1e-4)

        # Keep non-loose original weights (head / neck_01) intact so scalp stays 100% pinned
        fixed_pairs = [
            (j, w / total_w) for j, w in zip(old_j0[vi], old_w0[vi])
            if w > 0 and j not in loose_joints
        ]
        fixed_sum = sum(w for _, w in fixed_pairs)
        target_fixed = 1.0 - loose_w
        if fixed_pairs and fixed_sum > 1e-5:
            fixed_pairs = [(j, w / fixed_sum * target_fixed) for j, w in fixed_pairs]
        elif target_fixed > 1e-4:
            fixed_pairs = [(head_joint_idx, target_fixed)]
        else:
            fixed_pairs = []

        candidates = list(fixed_pairs)
        if la == lb:
            candidates.append((hair_joint_indices[c0][la], loose_w))
        else:
            candidates.append((hair_joint_indices[c0][la], loose_w * (1.0 - fv)))
            candidates.append((hair_joint_indices[c0][lb], loose_w * fv))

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
        reskinned += 1

    # Append new IBM bufferView (4-byte aligned)
    while len(binary) % 4 != 0:
        binary.append(0)
    new_ibm_offset = len(binary)
    for m in ibms:
        binary.extend(struct.pack('<16f', *m))
    new_bv_idx = len(doc['bufferViews'])
    doc['bufferViews'].append({
        'buffer': 0,
        'byteOffset': new_ibm_offset,
        'byteLength': len(ibms) * 64,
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

    root_names = [f'hair_{c:02d}_01' for c in range(num_chains)]
    print(f'Added {num_chains * BONES_PER_CHAIN} hair bones (total joints: {len(skin["joints"])}), re-skinned {reskinned}/{n_verts} hair verts.')
    print('Hair rootBones:', root_names)


if __name__ == '__main__':
    main()
