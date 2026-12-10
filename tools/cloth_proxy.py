"""Offline, stdlib-only simplification for a connected cloth surface.

Collapse connected edges inside spatial cells, not arbitrary nearby vertices: opposite
sides of a pleat must not be welded together. Link, boundary and face-orientation checks
preserve the source surface topology. This is not an automatic garment recognizer.
"""
from collections import Counter
import math


def _normal(a, b, c):
    u = [b[i] - a[i] for i in range(3)]
    v = [c[i] - a[i] for i in range(3)]
    return [u[1]*v[2] - u[2]*v[1], u[2]*v[0] - u[0]*v[2], u[0]*v[1] - u[1]*v[0]]


def simplify_cloth_surface(source, indices, cell_size):
    """Return positions, triangles and representative source vertex indices.

    Source coordinates are metres. Coincident shading/UV seams are welded at 1µm;
    collapses are restricted to one cell and never invert an adjacent rest face.
    """
    if cell_size <= 0 or not math.isfinite(cell_size):
        raise ValueError('cell_size must be finite and positive')
    by_point, positions, members, lookup = {}, [], [], {}
    for i, point in enumerate(source):
        key = tuple(round(x, 6) for x in point)
        if key not in by_point:
            by_point[key] = len(positions)
            positions.append(list(point))
            members.append([])
        j = by_point[key]
        lookup[i] = j
        members[j].append(i)
    faces = [tuple(lookup[i] for i in indices[j:j+3]) for j in range(0, len(indices), 3)]
    incident = [set() for _ in positions]
    for f, tri in enumerate(faces):
        if len(set(tri)) != 3:
            raise ValueError('Source contains a degenerate face after seam welding')
        for i in tri:
            incident[i].add(f)
    source_edges = Counter(tuple(sorted((a, b))) for tri in faces for a, b in zip(tri, tri[1:] + tri[:1]))
    if any(n > 2 for n in source_edges.values()):
        raise ValueError('Source surface has non-manifold edges')
    parent = list(range(len(positions)))
    keys = [tuple(math.floor(x / cell_size) for x in point) for point in positions]

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def boundary(i):
        counts = Counter(v for f in incident[i] for v in faces[f] if v != i)
        return any(n == 1 for n in counts.values())

    edges = sorted(
        set(tuple(sorted((a, b))) for tri in faces for a, b in zip(tri, tri[1:] + tri[:1])),
        key=lambda e: (sum((positions[e[0]][i] - positions[e[1]][i])**2 for i in range(3)), e),
    )
    for _ in range(3):
        changed = 0
        for aa, bb in edges:
            a, b = sorted((root(aa), root(bb)))
            if a == b or keys[a] != keys[b]:
                continue
            shared = incident[a] & incident[b]
            if len(shared) not in (1, 2):
                continue
            na = {v for f in incident[a] for v in faces[f] if v != a}
            nb = {v for f in incident[b] for v in faces[f] if v != b}
            opposite = {v for f in shared for v in faces[f] if v not in (a, b)}
            if na & nb != opposite:
                continue
            if len(shared) == 2 and boundary(a) and boundary(b):
                continue
            group = members[a] + members[b]
            point = [sum(source[i][j] for i in group) / len(group) for j in range(3)]
            affected = incident[a] | incident[b]
            if affected == shared:
                continue  # Do not erase the last faces of a connected component.
            valid = True
            for f in affected - shared:
                tri = faces[f]
                old = _normal(*(positions[i] for i in tri))
                new = _normal(*(point if i in (a, b) else positions[i] for i in tri))
                if sum(x*x for x in new) < 1e-14 or sum(x*y for x, y in zip(old, new)) <= 0:
                    valid = False
                    break
            if not valid:
                continue
            for f in affected:
                for i in faces[f]:
                    incident[i].remove(f)
                if f in shared:
                    faces[f] = None
                else:
                    faces[f] = tuple(a if i == b else i for i in faces[f])
                    for i in faces[f]:
                        incident[i].add(f)
            parent[b] = a
            positions[a] = point
            members[a] = group
            members[b] = []
            changed += 1
        if not changed:
            break
    live = [i for i in range(len(positions)) if incident[i]]
    remap = {i: j for j, i in enumerate(live)}
    triangles = [[remap[i] for i in tri] for tri in faces if tri]
    counts = Counter(tuple(sorted((a, b))) for tri in triangles for a, b in zip(tri, tri[1:] + tri[:1]))
    if any(n > 2 for n in counts.values()):
        raise ValueError('Source/simplified surface has non-manifold edges')
    representatives = [min(members[i], key=lambda j: sum(
        (source[j][a] - positions[i][a])**2 for a in range(3))) for i in live]
    return [positions[i] for i in live], triangles, representatives
