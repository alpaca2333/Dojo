import * as THREE from 'three';
import type {
  ComponentDoc,
  EntityTransformDoc,
  Vec3Tuple,
} from '../scene/SceneTypes';
import type { ResolvedEntityDoc } from '../scene/PrefabResolver';
import { SignalBus, SignalListener } from '../scripting/SignalBus';
import type { DojoCharacterAsset } from '../assets/DojoAssetLoader';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const _tmpWorldPos = new THREE.Vector3();
const _tmpWorldQuat = new THREE.Quaternion();
const _tmpEuler = new THREE.Euler(0, 0, 0, 'XYZ');

export class EntityTransform {
  public readonly object3d: THREE.Group;

  constructor(object3d: THREE.Group) {
    this.object3d = object3d;
  }

  public get position(): THREE.Vector3 {
    return this.object3d.position;
  }

  public get rotation(): THREE.Euler {
    return this.object3d.rotation;
  }

  public get quaternion(): THREE.Quaternion {
    return this.object3d.quaternion;
  }

  public get scale(): THREE.Vector3 {
    return this.object3d.scale;
  }

  public setPosition(x: number, y: number, z: number): void {
    this.object3d.position.set(x, y, z);
  }

  public setPositionY(y: number): void {
    this.object3d.position.y = y;
  }

  public translate(dx: number, dy: number, dz: number): void {
    this.object3d.position.x += dx;
    this.object3d.position.y += dy;
    this.object3d.position.z += dz;
  }

  public setRotationDeg(x: number, y: number, z: number): void {
    this.object3d.rotation.set(x * DEG2RAD, y * DEG2RAD, z * DEG2RAD, 'XYZ');
  }

  public rotateY(rad: number): void {
    this.object3d.rotation.y += rad;
  }

  public setScale(x: number, y: number, z: number): void {
    this.object3d.scale.set(x, y, z);
  }

  public getWorldPosition(out = new THREE.Vector3()): THREE.Vector3 {
    this.object3d.updateWorldMatrix(true, false);
    return this.object3d.getWorldPosition(out);
  }

  public getWorldQuaternion(out = new THREE.Quaternion()): THREE.Quaternion {
    this.object3d.updateWorldMatrix(true, false);
    return this.object3d.getWorldQuaternion(out);
  }

  public applyDoc(doc: EntityTransformDoc): void {
    this.object3d.position.set(
      doc.position[0],
      doc.position[1],
      doc.position[2],
    );
    this.object3d.rotation.set(
      doc.rotation[0] * DEG2RAD,
      doc.rotation[1] * DEG2RAD,
      doc.rotation[2] * DEG2RAD,
      'XYZ',
    );
    this.object3d.scale.set(doc.scale[0], doc.scale[1], doc.scale[2]);
  }

  public toDoc(): EntityTransformDoc {
    _tmpEuler.setFromQuaternion(this.object3d.quaternion, 'XYZ');
    const round3 = (n: number) => Math.round(n * 1000) / 1000;
    return {
      position: [
        round3(this.object3d.position.x),
        round3(this.object3d.position.y),
        round3(this.object3d.position.z),
      ],
      rotation: [
        round3(_tmpEuler.x * RAD2DEG),
        round3(_tmpEuler.y * RAD2DEG),
        round3(_tmpEuler.z * RAD2DEG),
      ],
      scale: [
        round3(this.object3d.scale.x),
        round3(this.object3d.scale.y),
        round3(this.object3d.scale.z),
      ],
    };
  }
}

export class Entity {
  public readonly id: string;
  public name: string;
  public parentId: string | null;
  public enabled: boolean;
  public tags: string[];
  public readonly object3d: THREE.Group;
  public readonly transform: EntityTransform;
  public readonly signals = new SignalBus();
  public components: ComponentDoc[];

  // Prefab provenance metadata
  public readonly sourcePrefabPath?: string;
  public readonly prefabInstanceRootId?: string;
  public readonly sourcePrefabEntityId?: string;
  public readonly isPrefabChild: boolean;
  public readonly overriddenFields?: Set<string>;

  // Managed runtime visual / subsystem attachments owned by DojoWorld
  public readonly visualGroup: THREE.Group;
  public loadedModelAsset: DojoCharacterAsset | null = null;
  public loadedModelPath: string | null = null;
  public lightObject: THREE.Light | null = null;
  public cameraObject: THREE.PerspectiveCamera | null = null;

  constructor(doc: ResolvedEntityDoc) {
    this.id = doc.id;
    this.name = doc.name;
    this.parentId = doc.parentId;
    this.enabled = doc.enabled ?? true;
    this.tags = doc.tags ? [...doc.tags] : [];
    this.components = doc.components.map((c) => ({
      ...c,
      props: c.props ? structuredClone(c.props) : {},
    }));
    this.sourcePrefabPath = doc.sourcePrefabPath;
    this.prefabInstanceRootId = doc.prefabInstanceRootId;
    this.sourcePrefabEntityId = doc.sourcePrefabEntityId;
    this.isPrefabChild = Boolean(doc.isPrefabChild);
    this.overriddenFields = doc.overriddenFields;

    this.object3d = new THREE.Group();
    this.object3d.name = doc.name;
    this.object3d.userData.dojoEntityId = doc.id;
    this.object3d.visible = this.enabled;

    this.visualGroup = new THREE.Group();
    this.visualGroup.name = `${doc.id}_visual`;
    this.visualGroup.userData.dojoEntityId = doc.id;
    this.object3d.add(this.visualGroup);

    this.transform = new EntityTransform(this.object3d);
    this.transform.applyDoc(doc.transform);
  }

  public getComponent(type: string): ComponentDoc | undefined {
    return this.components.find((c) => c.type === type && c.enabled !== false);
  }

  public getComponentRaw(type: string): ComponentDoc | undefined {
    return this.components.find((c) => c.type === type);
  }

  public getComponents(type: string): ComponentDoc[] {
    return this.components.filter((c) => c.type === type && c.enabled !== false);
  }

  public hasTag(tag: string): boolean {
    return this.tags.includes(tag);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.object3d.visible = enabled;
  }

  public on<T = unknown>(
    signalName: string,
    listener: SignalListener<T>,
  ): () => void {
    return this.signals.on(signalName, listener);
  }

  public off<T = unknown>(
    signalName: string,
    listener: SignalListener<T>,
  ): void {
    this.signals.off(signalName, listener);
  }

  public emit<T = unknown>(signalName: string, payload?: T): void {
    this.signals.emit(signalName, payload);
  }

  public getWorldPoseSummary(): {
    position: Vec3Tuple;
    rotation: Vec3Tuple;
    scale: Vec3Tuple;
  } {
    this.object3d.updateWorldMatrix(true, false);
    this.object3d.getWorldPosition(_tmpWorldPos);
    this.object3d.getWorldQuaternion(_tmpWorldQuat);
    _tmpEuler.setFromQuaternion(_tmpWorldQuat, 'XYZ');
    const r = (n: number) => Math.round(n * 1000) / 1000;
    return {
      position: [r(_tmpWorldPos.x), r(_tmpWorldPos.y), r(_tmpWorldPos.z)],
      rotation: [
        r(_tmpEuler.x * RAD2DEG),
        r(_tmpEuler.y * RAD2DEG),
        r(_tmpEuler.z * RAD2DEG),
      ],
      scale: [
        r(this.object3d.scale.x),
        r(this.object3d.scale.y),
        r(this.object3d.scale.z),
      ],
    };
  }
}
