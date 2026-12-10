"""Run with PYTHONDONTWRITEBYTECODE=1 python3 tools/verify_cloth_proxy.py."""
import unittest
from collections import Counter
from cloth_proxy import simplify_cloth_surface


class ClothProxyTests(unittest.TestCase):
    def test_nearby_disconnected_layers_are_not_welded_or_erased(self):
        positions = [[x, y, z] for z in (0., 0.002) for x, y in ((0., 0.), (0.1, 0.), (0., 0.1))]
        points, triangles, sources = simplify_cloth_surface(positions, [0, 1, 2, 3, 4, 5], 1.)
        self.assertEqual(len(points), 6)
        self.assertEqual(len(triangles), 2)
        self.assertFalse(set(triangles[0]) & set(triangles[1]))
        self.assertEqual(sources, list(range(6)))

    def test_collapse_preserves_open_boundary_orientation_and_is_deterministic(self):
        positions = [[0., 0., 0.], [0.1, 0., 0.], [0.1, 0.1, 0.], [0., 0.1, 0.]]
        indices = [0, 1, 2, 0, 2, 3]
        result = simplify_cloth_surface(positions, indices, 1.)
        self.assertEqual(result, simplify_cloth_surface(positions, indices, 1.))
        points, triangles, sources = result
        self.assertEqual(len(points), 3)
        self.assertEqual(len(triangles), 1)
        a, b, c = [points[i] for i in triangles[0]]
        self.assertGreater((b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]), 0.)
        self.assertTrue(all(0 <= i < len(positions) for i in sources))
        edges = Counter(tuple(sorted((a, b))) for t in triangles for a, b in zip(t, t[1:] + t[:1]))
        self.assertTrue(all(n == 1 for n in edges.values()))

    def test_invalid_resolution_and_non_manifold_source_are_rejected(self):
        points = [[0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [0., -1., 0.], [0., 0., 1.]]
        for size in (0., -1., float('nan')):
            with self.assertRaises(ValueError):
                simplify_cloth_surface(points, [0, 1, 2], size)
        with self.assertRaisesRegex(ValueError, 'non-manifold'):
            simplify_cloth_surface(points, [0, 1, 2, 1, 0, 3, 0, 1, 4], 0.01)


if __name__ == '__main__':
    unittest.main()
