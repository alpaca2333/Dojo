#!/usr/bin/env python3
"""Reproducible SchoolGirl proxy/weights/body asset authoring (stdlib only).
Run explicitly; it replaces the generated .dcloth/.dphysics assets, not artist edits elsewhere.
"""
import json
import struct
from cloth_proxy import simplify_cloth_surface
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODEL = 'models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.glb'
CLOTH = 'cloth/SchoolGirl_Skirt.dcloth.json'
PHYSICS = 'physics/SchoolGirl_Body.dphysics.json'


def read_glb(path):
    with path.open('rb') as f:
        magic, version, _ = struct.unpack('<III', f.read(12))
        assert magic == 0x46546C67 and version == 2
        length, kind = struct.unpack('<II', f.read(8))
        assert kind == 0x4E4F534A
        doc = json.loads(f.read(length))
        length, kind = struct.unpack('<II', f.read(8))
        assert kind == 0x004E4942
        binary = f.read(length)

    def accessor(index):
        a = doc['accessors'][index]
        view = doc['bufferViews'][a['bufferView']]
        count = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
        fmt = {5126: 'f', 5123: 'H', 5125: 'I', 5121: 'B'}[a['componentType']]
        size = struct.calcsize(fmt) * count
        offset = view.get('byteOffset', 0) + a.get('byteOffset', 0)
        return [struct.unpack_from('<' + fmt * count, binary, offset + k * view.get('byteStride', size)) for k in range(a['count'])]
    return doc, accessor


def transform(m, p):
    return [sum(m[col * 4 + row] * p[col] for col in range(3)) + m[12 + row] for row in range(3)]


def inverse(m):
    rows = [[m[col * 4 + row] for col in range(4)] + [float(row == col) for col in range(4)] for row in range(4)]
    for col in range(4):
        pivot = max(range(col, 4), key=lambda r: abs(rows[r][col]))
        rows[col], rows[pivot] = rows[pivot], rows[col]
        scale = rows[col][col]
        rows[col] = [v / scale for v in rows[col]]
        for row in range(4):
            if row != col:
                scale = rows[row][col]
                rows[row] = [v - scale * w for v, w in zip(rows[row], rows[col])]
    return [rows[row][col + 4] for col in range(4) for row in range(4)]


def rounded(v):
    return [round(x, 7) for x in v]


def build_skirt_surface(doc, acc):
    mesh_index, primitive_index, primitive = next((mi, pi, p) for mi, mesh in enumerate(doc['meshes'])
        for pi, p in enumerate(mesh['primitives']) if doc['materials'][p['material']]['name'] == 'MI_JAP_SKIRT_04')
    positions = acc(primitive['attributes']['POSITION'])
    # Preserve actual pleats/slack instead of simulating a smooth, clamped conical shell.
    indices = [int(v[0]) for v in acc(primitive['indices'])]
    proxy, triangles, sources = simplify_cloth_surface(positions, indices, cell_size=0.012)
    vertices = []
    for point, source in zip(proxy, sources):
        t = max(0., min(1., (1.18 - point[1]) / 0.10))
        weight = t * t * (3 - 2 * t)
        vertices.append({'position': rounded(point), 'sourceVertex': source, 'weight': round(weight, 5)})
    return {
        'id': 'skirt', 'name': 'Skirt', 'mesh': f'Mesh{mesh_index}/Primitive{primitive_index}',
        # Legs push the cloth through contacts, not through the render mesh's thigh weights.
        'referenceBone': 'pelvis', 'blendReferenceByWeight': True,
        'vertices': vertices, 'triangles': triangles,
        'settings': {'maxDistance': 0.4, 'animationDrive': 10, 'damping': 1.5,
            'stretchCompliance': 0.0000001, 'bendCompliance': 0.0001, 'thickness': 0.009,
            'friction': 0.03, 'gravity': [0, -9.81, 0], 'iterations': 8}
    }, len(positions)


def build_hair_surface(doc, acc, head_center=(0.0, 1.65, -0.005), head_clearance=0.102):
    import math
    from collections import defaultdict
    mesh_index, primitive_index, primitive = next((mi, pi, p) for mi, mesh in enumerate(doc['meshes'])
        for pi, p in enumerate(mesh['primitives'])
        if doc['materials'][p['material']]['name'].startswith('MI_JAP_Hair_05'))
    positions = acc(primitive['attributes']['POSITION'])
    indices = [int(v[0]) for v in acc(primitive['indices'])]
    joints = acc(primitive['attributes']['JOINTS_0'])
    weights = acc(primitive['attributes']['WEIGHTS_0'])
    skin = doc['skins'][0]
    joint_names = [doc['nodes'][node]['name'] for node in skin['joints']]

    proxy, triangles, sources = simplify_cloth_surface(positions, indices, cell_size=0.07)

    parent = list(range(len(proxy)))
    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for a, b, c in triangles:
        ra, rb, rc = find(a), find(b), find(c)
        parent[rb] = ra
        parent[rc] = ra
    comps = defaultdict(list)
    for i in range(len(proxy)):
        comps[find(i)].append(i)

    def loose_weight(src):
        total = sum(weights[src]) or 1.0
        return sum(w for j, w in zip(joints[src], weights[src]) if joint_names[j].startswith('loose_')) / total

    comp_max_y = {cid: max(proxy[i][1] for i in vs) for cid, vs in comps.items()}
    comp_max_loose = {cid: max(loose_weight(sources[i]) for i in vs) for cid, vs in comps.items()}

    vertices = []
    for i, (point, source) in enumerate(zip(proxy, sources)):
        cid = find(i)
        # Pin scalp/bangs strands without loose_* weights, every strand's top root, and points inside head sphere.
        if (comp_max_loose[cid] < 0.15
                or point[1] >= comp_max_y[cid] - 0.03
                or point[1] >= 1.63
                or math.dist(point, head_center) <= head_clearance):
            weight = 0.0
        else:
            t = max(0., min(1., (1.63 - point[1]) / 0.20))
            weight = t * t * (3. - 2. * t)
            if weight < 0.01:
                weight = 0.0
        vertices.append({'position': rounded(point), 'sourceVertex': source, 'weight': round(weight, 5)})
    return {
        'id': 'hair', 'name': 'Hair', 'mesh': f'Mesh{mesh_index}/Primitive{primitive_index}',
        'referenceBone': 'head',
        'vertices': vertices, 'triangles': triangles,
        'settings': {'maxDistance': 0.5, 'animationDrive': 1.5, 'damping': 0.45,
            'stretchCompliance': 0.0000001, 'bendCompliance': 0.012, 'thickness': 0.006,
            'friction': 0.02, 'gravity': [0, -3.8, 0], 'iterations': 6}
    }, len(positions)


def main():
    import sys
    hair_only = '--hair-only' in sys.argv
    doc, acc = read_glb(ROOT / 'assets' / MODEL)
    hair_surface, hair_render_verts = build_hair_surface(doc, acc)

    skin = doc['skins'][0]
    inverse_binds = acc(skin['inverseBindMatrices'])
    ibm = {doc['nodes'][node]['name']: inverse_binds[i] for i, node in enumerate(skin['joints'])}
    origin = {name: transform(inverse(m), [0, 0, 0]) for name, m in ibm.items()}

    def make_body(name, bone, start, end, radius, shape='capsule'):
        return {'id': name, 'bone': bone, 'shape': shape, 'start': rounded(transform(ibm[bone], start)),
            'end': rounded(transform(ibm[bone], end)), 'radius': radius, 'enabled': True}

    hair_colliders = [
        make_body('neck', 'neck_01', [0, 1.49, -0.025], [0, 1.56, -0.025], 0.042),
        make_body('upper_back', 'spine_03', [0, 1.32, -0.008], [0, 1.45, -0.022], 0.075),
    ]

    cloth_target = ROOT / 'assets' / CLOTH
    physics_target = ROOT / 'assets' / PHYSICS
    if hair_only and cloth_target.exists() and physics_target.exists():
        cloth = json.loads(cloth_target.read_text())
        cloth['surfaces'] = [s for s in cloth['surfaces'] if s['id'] != 'hair'] + [hair_surface]
        physics = json.loads(physics_target.read_text())
        hair_ids = {c['id'] for c in hair_colliders}
        physics['colliders'] = [c for c in physics['colliders'] if c['id'] not in hair_ids] + hair_colliders
    else:
        skirt_surface, skirt_render_verts = build_skirt_surface(doc, acc)
        cloth = {'version': 1, 'name': 'SchoolGirl Skirt', 'modelPath': MODEL, 'physicsAsset': PHYSICS,
            'surfaces': [skirt_surface, hair_surface]}
        bodies = []
        for side in ['l', 'r']:
            thigh, calf, foot = [origin[f'{part}_{side}'] for part in ['thigh', 'calf', 'foot']]
            # Inset endpoints avoid overlapping hip/knee caps extending beyond the body silhouette.
            lerp = lambda a, b, t: [x + (y - x) * t for x, y in zip(a, b)]
            bodies.append(make_body('thigh_' + side, 'thigh_' + side, lerp(thigh, calf, .10), lerp(thigh, calf, .87), .10))
            bodies.append(make_body('calf_' + side, 'calf_' + side, lerp(calf, foot, .10), lerp(calf, foot, .86), .043))
        bodies.append(make_body('pelvis', 'pelvis', [-.045, 1.025, -.02], [.045, 1.025, -.02], .12))
        bodies.append(make_body('torso', 'spine_02', [0, 1.17, -.022], [0, 1.40, -.022], .11))
        bodies.append(make_body('head', 'head', [0, 1.65, -.005], [0, 1.65, -.005], .095, 'sphere'))
        bodies.extend(hair_colliders)
        physics = {'version': 1, 'name': 'SchoolGirl Body', 'modelPath': MODEL, 'colliders': bodies}
        print(f'{CLOTH} [skirt]: {len(skirt_surface["vertices"])} proxy points, {len(skirt_surface["triangles"])} triangles, {skirt_render_verts} render vertices')

    for path, data in [(CLOTH, cloth), (PHYSICS, physics)]:
        target = ROOT / 'assets' / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(data, indent=2) + '\n')
    meta_path = (ROOT / 'assets' / MODEL).with_suffix('.dmesh.json')
    meta = json.loads(meta_path.read_text())
    meta['clothAsset'] = CLOTH
    meta_path.write_text(json.dumps(meta, indent=2) + '\n')
    print(f'{CLOTH} [hair]: {len(hair_surface["vertices"])} proxy points, {len(hair_surface["triangles"])} triangles, {hair_render_verts} render vertices')
    print(f'{PHYSICS}: {len(physics["colliders"])} bone-bound colliders')


if __name__ == '__main__':
    main()
