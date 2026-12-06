import { Raycaster, type Intersection, type Mesh, type Object3D, type PerspectiveCamera } from 'three';

function visibleInHierarchy(mesh: Mesh): boolean {
  for (let obj: Object3D | null = mesh; obj; obj = obj.parent) {
    if (!obj.visible) return false;
  }
  return true;
}

/** Only registered solid meshes can receive the pivot; helpers and effects are not registered. */
export class OrbitSurfaceIndex {
  private readonly meshes = new Set<Mesh>();
  private readonly raycaster = new Raycaster();
  private readonly hits: Intersection[] = [];

  public add(root: Object3D): void {
    root.traverse((obj) => {
      if ((obj as Mesh).isMesh) this.meshes.add(obj as Mesh);
    });
  }

  public remove(root: Object3D): void {
    root.traverse((obj) => this.meshes.delete(obj as Mesh));
  }

  public clear(): void {
    this.meshes.clear();
  }

  public forwardHitDistance(camera: PerspectiveCamera): number | null {
    const raycaster = this.raycaster;
    camera.getWorldDirection(raycaster.ray.direction);
    raycaster.ray.origin.setFromMatrixPosition(camera.matrixWorld);
    raycaster.camera = camera;
    raycaster.near = camera.near;
    raycaster.far = camera.far;
    raycaster.layers.mask = camera.layers.mask;
    let nearest: number | null = null;

    for (const mesh of this.meshes) {
      if (!mesh.layers.test(raycaster.layers) || !visibleInHierarchy(mesh)) continue;
      mesh.updateWorldMatrix(true, false);
      mesh.raycast(raycaster, this.hits);
      for (const hit of this.hits) {
        const material = Array.isArray(mesh.material)
          ? mesh.material[hit.face?.materialIndex ?? 0]
          : mesh.material;
        if (material?.visible && material.colorWrite &&
          !(material.transparent && material.opacity <= 0) &&
          (nearest === null || hit.distance < nearest)) {
          nearest = hit.distance;
        }
      }
      this.hits.length = 0;
      if (nearest !== null) raycaster.far = nearest;
    }
    return nearest;
  }
}
