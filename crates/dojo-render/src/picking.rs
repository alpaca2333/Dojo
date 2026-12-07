use crate::scene_spawner::DojoEntityMarker;
use bevy::{
    prelude::*,
    render::{
        mesh::{Indices, VertexAttributeValues},
        primitives::Aabb,
    },
};
use dojo_schema::PickCandidate;
use std::collections::HashMap;

/// Exact Möller–Trumbore ray-triangle intersection in local mesh space.
fn ray_triangle(origin: Vec3, dir: Vec3, v0: Vec3, v1: Vec3, v2: Vec3) -> Option<f32> {
    const EPS: f32 = 1e-6;
    let e1 = v1 - v0;
    let e2 = v2 - v0;
    let h = dir.cross(e2);
    let a = e1.dot(h);
    if a.abs() < EPS {
        return None;
    }
    let f = 1.0 / a;
    let s = origin - v0;
    let u = f * s.dot(h);
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let q = s.cross(e1);
    let v = f * dir.dot(q);
    if v < 0.0 || u + v > 1.0 {
        return None;
    }
    let t = f * e2.dot(q);
    if t > EPS {
        Some(t)
    } else {
        None
    }
}

/// Slab test against local AABB for fast broad-phase rejection.
fn ray_aabb(origin: Vec3, inv_dir: Vec3, min: Vec3, max: Vec3) -> Option<f32> {
    let t1 = (min - origin) * inv_dir;
    let t2 = (max - origin) * inv_dir;
    let tmin = t1.min(t2).max_element().max(0.0);
    let tmax = t1.max(t2).min_element();
    if tmax >= tmin {
        Some(tmin)
    } else {
        None
    }
}

fn find_owning_dojo_entity(
    mut current: Entity,
    parents: &Query<&Parent>,
    markers: &Query<&DojoEntityMarker>,
) -> Option<(String, String)> {
    for _ in 0..32 {
        if let Ok(m) = markers.get(current) {
            return Some((m.entity_id.clone(), m.domain_id.clone()));
        }
        if let Ok(p) = parents.get(current) {
            current = p.get();
        } else {
            break;
        }
    }
    None
}

/// Exact mesh-triangle ray picking returning depth-sorted Dojo entity candidates.
/// Automatically skips hidden hierarchies and sky domes (entities without `DojoEntityMarker` ancestor).
pub fn pick_entities_along_ray(
    ray: Ray3d,
    meshes: &Assets<Mesh>,
    mesh_query: &Query<(Entity, &Mesh3d, &GlobalTransform, &ViewVisibility, Option<&Aabb>)>,
    parents: &Query<&Parent>,
    markers: &Query<&DojoEntityMarker>,
) -> Vec<PickCandidate> {
    pick_entities_along_ray_in_domain(ray, meshes, mesh_query, parents, markers, None)
}

/// Exact mesh-triangle ray picking optionally restricted to a specific `DojoEntityMarker::domain_id`.
pub fn pick_entities_along_ray_in_domain(
    ray: Ray3d,
    meshes: &Assets<Mesh>,
    mesh_query: &Query<(Entity, &Mesh3d, &GlobalTransform, &ViewVisibility, Option<&Aabb>)>,
    parents: &Query<&Parent>,
    markers: &Query<&DojoEntityMarker>,
    domain_filter: Option<&str>,
) -> Vec<PickCandidate> {
    let mut best_by_entity: HashMap<String, f32> = HashMap::new();
    for (ent, mesh_handle, gtr, vis, aabb) in mesh_query.iter() {
        if !vis.get() {
            continue;
        }
        let Some((owner_id, domain_id)) = find_owning_dojo_entity(ent, parents, markers) else {
            continue;
        };
        if let Some(expected_domain) = domain_filter {
            if domain_id != expected_domain {
                continue;
            }
        }

        let Some(mesh) = meshes.get(&mesh_handle.0) else {
            continue;
        };
        if let Some(world_dist) = mesh_world_hit_distance(ray, mesh, gtr, aabb) {
            best_by_entity
                .entry(owner_id)
                .and_modify(|d| {
                    if world_dist < *d {
                        *d = world_dist;
                    }
                })
                .or_insert(world_dist);
        }
    }

    let mut out: Vec<PickCandidate> = best_by_entity
        .into_iter()
        .map(|(entity_id, distance)| PickCandidate { entity_id, distance })
        .collect();
    out.sort_by(|a, b| a.distance.total_cmp(&b.distance));
    out
}

/// Exact world-space hit distance for a single solid mesh, independent of scene ownership.
/// Caller decides which geometry is eligible (e.g. visible preview models, not overlays).
pub fn mesh_world_hit_distance(
    ray: Ray3d,
    mesh: &Mesh,
    gtr: &GlobalTransform,
    aabb: Option<&Aabb>,
) -> Option<f32> {
    let ray_origin = ray.origin;
    let ray_dir = ray.direction.as_vec3();
    let world_from_local = gtr.compute_matrix();
    let inv = world_from_local.inverse();
    let local_origin = inv.transform_point3(ray_origin);
    let local_dir = inv.transform_vector3(ray_dir);
    let dir_len = local_dir.length();
    if dir_len < 1e-7 {
        return None;
    }
    let local_dir_norm = local_dir / dir_len;

    if let Some(aabb) = aabb {
        let inv_d = local_dir_norm.map(|d| if d.abs() > 1e-8 { 1.0 / d } else { f32::INFINITY });
        ray_aabb(local_origin, inv_d, Vec3::from(aabb.min()), Vec3::from(aabb.max()))?;
    }

    let VertexAttributeValues::Float32x3(positions) = mesh.attribute(Mesh::ATTRIBUTE_POSITION)?
    else {
        return None;
    };

    let mut hit_local_t: Option<f32> = None;
    let mut test_triangle = |a, b, c| {
        let (v0, v1, v2) = (Vec3::from_array(a), Vec3::from_array(b), Vec3::from_array(c));
        if let Some(t) = ray_triangle(local_origin, local_dir_norm, v0, v1, v2) {
            hit_local_t = Some(hit_local_t.map_or(t, |prev| prev.min(t)));
        }
    };
    match mesh.indices() {
        Some(Indices::U16(idx)) => {
            for tri in idx.chunks_exact(3) {
                test_triangle(positions[tri[0] as usize], positions[tri[1] as usize], positions[tri[2] as usize]);
            }
        }
        Some(Indices::U32(idx)) => {
            for tri in idx.chunks_exact(3) {
                test_triangle(positions[tri[0] as usize], positions[tri[1] as usize], positions[tri[2] as usize]);
            }
        }
        None => {
            for tri in positions.chunks_exact(3) {
                test_triangle(tri[0], tri[1], tri[2]);
            }
        }
    }

    let world_hit = world_from_local.transform_point3(local_origin + local_dir_norm * hit_local_t?);
    Some((world_hit - ray_origin).length())
}

/// Projects camera center ray onto visible geometry to determine an orbit surface pivot.
pub fn find_orbit_surface_pivot(
    ray: Ray3d,
    meshes: &Assets<Mesh>,
    mesh_query: &Query<(Entity, &Mesh3d, &GlobalTransform, &ViewVisibility, Option<&Aabb>)>,
    parents: &Query<&Parent>,
    markers: &Query<&DojoEntityMarker>,
) -> Option<Vec3> {
    let hits = pick_entities_along_ray(ray, meshes, mesh_query, parents, markers);
    hits.first().map(|h| ray.origin + ray.direction.as_vec3() * h.distance)
}
