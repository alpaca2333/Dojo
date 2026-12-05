import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { DOJO_PALETTE } from '../../theme/palette';

// Sensors are visible to Rapier queries unless excluded explicitly. Blocking
// geometry queries use this filter; overlap events still come from world.step().
const SOLID_QUERY_FILTER = RAPIER.QueryFilterFlags.EXCLUDE_SENSORS;

export interface RaycastHit {
  toi: number;
  point: THREE.Vector3;
  normal: THREE.Vector3;
  entityId?: string;
}

export interface PhysicsWorldCreateOptions {
  buildDefaultGym?: boolean;
  gravity?: [number, number, number];
}

export interface EntityPhysicsHandle {
  entityId: string;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  bodyType: 'fixed' | 'dynamic' | 'kinematic';
  isTrigger: boolean;
  offset: [number, number, number];
}

export interface TriggerOverlapEvent {
  type: 'enter' | 'exit';
  triggerEntityId: string;
  otherEntityId: string;
}

export class PhysicsWorld {
  public static initialized = false;
  private static initPromise: Promise<void> | null = null;
  public readonly world: RAPIER.World;
  public readonly gymGroup = new THREE.Group();
  public readonly dummyPosition = new THREE.Vector3(0, 0, 5.5);

  private readonly eventQueue: RAPIER.EventQueue;
  private readonly colliderToEntity = new Map<number, string>();
  private readonly sensorHandles = new Set<number>();
  private readonly entityHandles = new Map<string, EntityPhysicsHandle>();
  private disposed = false;

  private readonly reusableRay = new RAPIER.Ray(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: -1, z: 0 },
  );

  private constructor(world: RAPIER.World, buildDefaultGym: boolean) {
    this.world = world;
    this.eventQueue = new RAPIER.EventQueue(true);
    this.gymGroup.name = 'DojoGymEnvironment';
    if (buildDefaultGym) {
      this.buildTestGym();
    }
  }

  public static async create(
    options: PhysicsWorldCreateOptions = {},
  ): Promise<PhysicsWorld> {
    if (!PhysicsWorld.initialized) {
      if (!PhysicsWorld.initPromise) {
        PhysicsWorld.initPromise = RAPIER.init()
          .then(() => {
            PhysicsWorld.initialized = true;
          })
          .catch((err) => {
            PhysicsWorld.initPromise = null;
            throw err;
          });
      }
      await PhysicsWorld.initPromise;
    }
    const g = options.gravity ?? [0, -16.0, 0];
    const world = new RAPIER.World({ x: g[0], y: g[1], z: g[2] });
    return new PhysicsWorld(world, options.buildDefaultGym ?? true);
  }

  public setGravity(gravity: [number, number, number]): void {
    if (this.disposed) return;
    this.world.gravity = { x: gravity[0], y: gravity[1], z: gravity[2] };
  }

  public registerColliderEntity(
    collider: RAPIER.Collider,
    entityId: string,
    isTrigger = false,
  ): void {
    this.colliderToEntity.set(collider.handle, entityId);
    if (isTrigger) {
      this.sensorHandles.add(collider.handle);
    }
  }

  public unregisterColliderEntity(collider: RAPIER.Collider): void {
    this.colliderToEntity.delete(collider.handle);
    this.sensorHandles.delete(collider.handle);
  }

  public createEntityPhysics(params: {
    entityId: string;
    bodyType: 'fixed' | 'dynamic' | 'kinematic';
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
    shape: 'box' | 'sphere' | 'capsule' | 'cylinder';
    size?: [number, number, number];
    radius?: number;
    height?: number;
    offset?: [number, number, number];
    friction?: number;
    restitution?: number;
    mass?: number;
    linearDamping?: number;
    angularDamping?: number;
    gravityScale?: number;
    lockRotations?: boolean;
    isTrigger?: boolean;
  }): EntityPhysicsHandle {
    this.removeEntityPhysics(params.entityId);

    let bodyDesc: RAPIER.RigidBodyDesc;
    if (params.bodyType === 'dynamic') {
      bodyDesc = RAPIER.RigidBodyDesc.dynamic();
    } else if (params.bodyType === 'kinematic') {
      bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased();
    } else {
      bodyDesc = RAPIER.RigidBodyDesc.fixed();
    }

    const offset: [number, number, number] = params.offset ?? [0, 0, 0];
    const worldOffset = new THREE.Vector3(offset[0], offset[1], offset[2]).applyQuaternion(
      params.quaternion,
    );

    bodyDesc
      .setTranslation(
        params.position.x + worldOffset.x,
        params.position.y + worldOffset.y,
        params.position.z + worldOffset.z,
      )
      .setRotation({
        x: params.quaternion.x,
        y: params.quaternion.y,
        z: params.quaternion.z,
        w: params.quaternion.w,
      });

    if (params.bodyType === 'dynamic') {
      if (typeof params.linearDamping === 'number') {
        bodyDesc.setLinearDamping(params.linearDamping);
      }
      if (typeof params.angularDamping === 'number') {
        bodyDesc.setAngularDamping(params.angularDamping);
      }
      if (typeof params.gravityScale === 'number') {
        bodyDesc.setGravityScale(params.gravityScale);
      }
      if (params.lockRotations) {
        bodyDesc.lockRotations();
      }
    }

    const body = this.world.createRigidBody(bodyDesc);

    let colDesc: RAPIER.ColliderDesc;
    const size = params.size ?? [1, 1, 1];
    const radius = Math.max(0.02, params.radius ?? 0.5);
    const height = Math.max(0.04, params.height ?? 1.0);

    switch (params.shape) {
      case 'sphere':
        colDesc = RAPIER.ColliderDesc.ball(radius);
        break;
      case 'capsule':
        colDesc = RAPIER.ColliderDesc.capsule(Math.max(0.01, height * 0.5), radius);
        break;
      case 'cylinder':
        colDesc = RAPIER.ColliderDesc.cylinder(Math.max(0.01, height * 0.5), radius);
        break;
      case 'box':
      default:
        colDesc = RAPIER.ColliderDesc.cuboid(
          Math.max(0.01, size[0] * 0.5),
          Math.max(0.01, size[1] * 0.5),
          Math.max(0.01, size[2] * 0.5),
        );
        break;
    }

    if (typeof params.friction === 'number') {
      colDesc.setFriction(params.friction);
    }
    if (typeof params.restitution === 'number') {
      colDesc.setRestitution(params.restitution);
    }
    if (params.bodyType === 'dynamic' && typeof params.mass === 'number') {
      colDesc.setMass(Math.max(0.01, params.mass));
    }
    const isTrigger = Boolean(params.isTrigger);
    if (isTrigger) {
      colDesc.setSensor(true);
    }
    colDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

    const collider = this.world.createCollider(colDesc, body);
    this.registerColliderEntity(collider, params.entityId, isTrigger);

    const handle: EntityPhysicsHandle = {
      entityId: params.entityId,
      body,
      collider,
      bodyType: params.bodyType,
      isTrigger,
      offset,
    };
    this.entityHandles.set(params.entityId, handle);
    return handle;
  }

  public removeEntityPhysics(entityId: string): void {
    const existing = this.entityHandles.get(entityId);
    if (!existing) return;
    this.unregisterColliderEntity(existing.collider);
    if (!this.disposed) {
      try {
        this.world.removeRigidBody(existing.body);
      } catch {
        // ignore if already removed
      }
    }
    this.entityHandles.delete(entityId);
  }

  public getEntityPhysics(entityId: string): EntityPhysicsHandle | undefined {
    return this.entityHandles.get(entityId);
  }

  public getAllEntityPhysics(): IterableIterator<EntityPhysicsHandle> {
    return this.entityHandles.values();
  }

  public step(dt: number, outTriggerEvents?: TriggerOverlapEvent[]): void {
    if (this.disposed || dt <= 0) return;
    this.world.timestep = Math.min(dt, 1 / 20);
    this.world.step(this.eventQueue);

    if (outTriggerEvents) {
      this.eventQueue.drainCollisionEvents((h1, h2, started) => {
        const e1 = this.colliderToEntity.get(h1);
        const e2 = this.colliderToEntity.get(h2);
        if (!e1 || !e2 || e1 === e2) return;
        const s1 = this.sensorHandles.has(h1);
        const s2 = this.sensorHandles.has(h2);
        if (s1) {
          outTriggerEvents.push({
            type: started ? 'enter' : 'exit',
            triggerEntityId: e1,
            otherEntityId: e2,
          });
        }
        if (s2) {
          outTriggerEvents.push({
            type: started ? 'enter' : 'exit',
            triggerEntityId: e2,
            otherEntityId: e1,
          });
        }
      });
    } else {
      this.eventQueue.drainCollisionEvents(() => {});
    }
  }

  /** Updates broad-phase / query BVH so immediate raycasts succeed on frame 0. */
  public flushQueryPipeline(): void {
    if (this.disposed) return;
    this.world.timestep = 0;
    this.world.step();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.entityHandles.clear();
    this.colliderToEntity.clear();
    this.sensorHandles.clear();
    try {
      this.eventQueue.free();
    } catch {
      // ignore
    }
    try {
      this.world.free();
    } catch {
      // ignore
    }
  }

  public computeCharacterMovement(
    controller: RAPIER.KinematicCharacterController,
    collider: RAPIER.Collider,
    delta: RAPIER.Vector,
  ): void {
    controller.computeColliderMovement(collider, delta, SOLID_QUERY_FILTER);
  }

  public castSolidShape(
    position: RAPIER.Vector,
    rotation: RAPIER.Rotation,
    direction: RAPIER.Vector,
    shape: RAPIER.Shape,
    maxDist: number,
    excludeCollider?: RAPIER.Collider,
  ): RAPIER.ColliderShapeCastHit | null {
    return this.world.castShape(
      position, rotation, direction, shape, 0, maxDist, true,
      SOLID_QUERY_FILTER, undefined, excludeCollider,
    );
  }

  public castSolidRay(
    ray: RAPIER.Ray,
    maxDist: number,
    excludeCollider?: RAPIER.Collider,
  ): RAPIER.RayColliderIntersection | null {
    return this.world.castRayAndGetNormal(
      ray, maxDist, true, SOLID_QUERY_FILTER, undefined, excludeCollider,
    );
  }

  /** Raycast against solid geometry (e.g. camera obstruction and Foot IK). */
  public raycast(
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    maxDist: number,
    excludeCollider?: RAPIER.Collider,
  ): RaycastHit | null {
    if (this.disposed) return null;
    this.reusableRay.origin = { x: origin.x, y: origin.y, z: origin.z };
    this.reusableRay.dir = {
      x: direction.x,
      y: direction.y,
      z: direction.z,
    };

    const hit = this.castSolidRay(this.reusableRay, maxDist, excludeCollider);
    if (!hit) return null;

    const pt = this.reusableRay.pointAt(hit.timeOfImpact);
    return {
      toi: hit.timeOfImpact,
      point: new THREE.Vector3(pt.x, pt.y, pt.z),
      normal: new THREE.Vector3(
        hit.normal.x,
        hit.normal.y,
        hit.normal.z,
      ).normalize(),
      entityId: this.colliderToEntity.get(hit.collider.handle),
    };
  }

  private addStaticBox(
    hx: number,
    hy: number,
    hz: number,
    pos: [number, number, number],
    rotEuler: [number, number, number] | null,
    color: number,
    receiveShadow = true,
    castShadow = true,
  ): void {
    const quat = new THREE.Quaternion();
    if (rotEuler) {
      quat.setFromEuler(new THREE.Euler(rotEuler[0], rotEuler[1], rotEuler[2]));
    }

    const bodyDesc = RAPIER.RigidBodyDesc.fixed()
      .setTranslation(pos[0], pos[1], pos[2])
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    const body = this.world.createRigidBody(bodyDesc);
    const colDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setFriction(0.8);
    this.world.createCollider(colDesc, body);

    const geom = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.6,
      metalness: 0.06,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.quaternion.copy(quat);
    mesh.receiveShadow = receiveShadow;
    mesh.castShadow = castShadow;

    // Subtle edge lines so metric geometry is crisp in the viewport
    const edges = new THREE.EdgesGeometry(geom);
    const lineMat = new THREE.LineBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.12,
    });
    mesh.add(new THREE.LineSegments(edges, lineMat));

    this.gymGroup.add(mesh);
  }

  /**
   * Builds a UE-style locomotion & combat test gym:
   * - 60x60m calibrated 1m metric grid floor
   * - 8-step staircase (tests KCC autostep & Foot IK)
   * - 18-deg & 28-deg ramps + elevated platform (tests slope KCC & Foot IK normal alignment)
   * - Combat target dummy cylinder
   */
  private buildTestGym(): void {
    // 1) Main ground collider & metric grid floor
    const groundBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.25, 0),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(30, 0.25, 30).setFriction(0.9),
      groundBody,
    );

    const floorMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60),
      new THREE.MeshStandardMaterial({
        color: 0x8b939e,
        roughness: 0.72,
        metalness: 0.04,
      }),
    );
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.receiveShadow = true;
    this.gymGroup.add(floorMesh);

    const majorGrid = new THREE.GridHelper(
      60,
      12,
      DOJO_PALETTE.blue500,
      0x6b7482,
    );
    majorGrid.position.y = 0.003;
    this.gymGroup.add(majorGrid);

    const meterGrid = new THREE.GridHelper(
      60,
      60,
      0x767f8c,
      0x7d8694,
    );
    meterGrid.position.y = 0.001;
    this.gymGroup.add(meterGrid);

    // 2) Staircase on the right (+X = 4.5m, Z from 1m to 4.6m)
    const stepCount = 8;
    const stepHeight = 0.18;
    const stepDepth = 0.44;
    for (let i = 0; i < stepCount; i++) {
      const h = (i + 1) * stepHeight;
      this.addStaticBox(
        1.4,
        h * 0.5,
        stepDepth * 0.5,
        [4.5, h * 0.5, 1.2 + i * stepDepth],
        null,
        i % 2 === 0 ? 0xa3acb8 : 0x919aa8,
      );
    }

    // Elevated top deck connecting staircase and ramps
    const deckHeight = stepCount * stepHeight; // 1.44m
    this.addStaticBox(
      4.5,
      deckHeight * 0.5,
      1.8,
      [1.4, deckHeight * 0.5, 6.4],
      null,
      0x99a2af,
    );

    // 3) Gentle 18-deg slope leading down from elevated deck on the left (X = -1.6m)
    const slopeAngle1 = THREE.MathUtils.degToRad(18);
    const slopeLen1 = deckHeight / Math.sin(slopeAngle1);
    const slopeHoriz1 = deckHeight / Math.tan(slopeAngle1);
    this.addStaticBox(
      1.4,
      0.12,
      slopeLen1 * 0.5,
      [-1.6, deckHeight * 0.5 - 0.06, 6.4 - 1.8 - slopeHoriz1 * 0.5 + 0.1],
      [slopeAngle1, 0, 0],
      0xa9b2bf,
    );

    // 4) Steeper 28-deg test wedge on far left (X = -5.5m)
    const wedgeH = 1.2;
    const slopeAngle2 = THREE.MathUtils.degToRad(28);
    const slopeLen2 = wedgeH / Math.sin(slopeAngle2);
    this.addStaticBox(
      1.3,
      0.12,
      slopeLen2 * 0.5,
      [-5.5, wedgeH * 0.5 - 0.05, 2.5],
      [slopeAngle2, 0, 0],
      0xb2bac6,
    );
    this.addStaticBox(
      1.3,
      wedgeH * 0.5,
      1.2,
      [-5.5, wedgeH * 0.5, 2.5 + (wedgeH / Math.tan(slopeAngle2)) * 0.5 + 1.15],
      null,
      0x9aa3b0,
    );

    // 5) Uneven IK stepping stones near origin (X = 2.2m, Z = -2.2m)
    this.addStaticBox(
      0.55,
      0.09,
      0.55,
      [2.0, 0.09, -2.0],
      null,
      0xa4adb9,
    );
    this.addStaticBox(
      0.55,
      0.19,
      0.55,
      [2.7, 0.19, -2.5],
      null,
      0xb3bbc7,
    );
    this.addStaticBox(
      0.65,
      0.12,
      0.65,
      [1.8, 0.12, -3.1],
      [0.12, 0.2, -0.08],
      0x99a2af,
    );

    // 6) Combat Target Dummy at (0, 0, -4.5)
    this.dummyPosition.set(0, 0, -4.5);
    const dummyBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(
        this.dummyPosition.x,
        0.9,
        this.dummyPosition.z,
      ),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.9, 0.28),
      dummyBody,
    );

    const dummyGroup = new THREE.Group();
    dummyGroup.position.copy(this.dummyPosition);
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.28, 1.75, 20),
      new THREE.MeshStandardMaterial({
        color: DOJO_PALETTE.gray700,
        roughness: 0.65,
        metalness: 0.12,
      }),
    );
    post.position.y = 0.875;
    post.castShadow = true;
    post.receiveShadow = true;
    dummyGroup.add(post);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.26, 0.028, 12, 24),
      new THREE.MeshStandardMaterial({
        color: DOJO_PALETTE.orange500,
        emissive: DOJO_PALETTE.orange800,
        roughness: 0.35,
      }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 1.25;
    dummyGroup.add(ring);
    this.gymGroup.add(dummyGroup);

    // Populate Rapier broad-phase / query BVH so immediate floor probes & raycasts work on frame 0
    this.world.timestep = 0;
    this.world.step();
  }
}
