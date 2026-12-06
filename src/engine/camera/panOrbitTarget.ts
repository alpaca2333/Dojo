import { Vector3, type PerspectiveCamera } from 'three';

const right = new Vector3();
const up = new Vector3();

/** Move the orbit target in the view plane, keeping the camera's orientation unchanged. */
export function panOrbitTarget(
  camera: PerspectiveCamera,
  target: Vector3,
  distance: number,
  dx: number,
  dy: number,
  viewportHeight?: number,
): void {
  // Touch tracks the fingers at the pivot depth. Mouse keeps its existing sensitivity.
  const unitsPerPixel = viewportHeight && viewportHeight > 0
    ? 2 * distance * Math.tan(camera.getEffectiveFOV() * Math.PI / 360) / viewportHeight
    : distance * 0.0016;
  camera.updateMatrixWorld();
  right.setFromMatrixColumn(camera.matrixWorld, 0);
  up.setFromMatrixColumn(camera.matrixWorld, 1);
  target.addScaledVector(right, -dx * unitsPerPixel);
  target.addScaledVector(up, dy * unitsPerPixel);
}
