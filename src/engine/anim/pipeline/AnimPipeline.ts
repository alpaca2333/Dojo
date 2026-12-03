import { Pose } from '../Pose';
import { DebugDraw } from '../../debug/DebugDraw';
import {
  AnimBlueprintDebugSnapshot,
  AnimBlueprintDoc,
  AnimBlueprintNodeDef,
  AnimBlueprintNodeType,
  CompiledPipelineNodeSummary,
  DEFAULT_FOOT_LOCK_PARAMS,
  EMPTY_FOOT_SIDE_STATE,
  FootLockNodeParams,
  InertializationNodeParams,
  MotionMatchingNodeParams,
  createDefaultAnimBlueprintDoc,
} from './AnimBlueprintTypes';
import {
  CompiledAnimBlueprint,
  compileAnimBlueprint,
} from './AnimBlueprintCompiler';
import { AnimEvalContext } from './AnimEvalContext';
import {
  AnimPipelineNode,
  FootLockPipelineNode,
  GroundFootIKPipelineNode,
  InertializationPipelineNode,
  MotionMatchingPipelineNode,
  createPipelineNodeFromDef,
} from './AnimPipelineNodes';

/**
 * Zero-GC two-phase Programmable Animation Pipeline runtime executor.
 * Compiles an `AnimBlueprintDoc`, preserves stateful nodes (like FootLockNode)
 * across hot parameter edits, and executes Pre-Physics and Post-Physics passes.
 */
export class AnimPipeline {
  private assetPath = '';
  private compiled: CompiledAnimBlueprint;
  private prePhysicsNodes: AnimPipelineNode[] = [];
  private postPhysicsNodes: AnimPipelineNode[] = [];
  private readonly nodesById = new Map<string, AnimPipelineNode>();
  private secondarySourceIds = new Set<string>();
  private secondaryPoseScratch: Pose | null = null;
  private compiledSummaryCache: CompiledPipelineNodeSummary[] = [];

  constructor(initialDoc?: AnimBlueprintDoc, assetPath = '') {
    this.assetPath = assetPath;
    this.compiled = compileAnimBlueprint(
      initialDoc ?? createDefaultAnimBlueprintDoc(),
    );
    this.rebuildRuntimeNodes();
  }

  public getAssetPath(): string {
    return this.assetPath;
  }

  public getDoc(): AnimBlueprintDoc {
    return this.compiled.doc;
  }

  public getCompiled(): CompiledAnimBlueprint {
    return this.compiled;
  }

  /**
   * Loads & compiles a new Animation Blueprint document, reusing existing stateful
   * node instances whose ID and type match so live editing stays stutter-free.
   */
  public loadBlueprint(doc: AnimBlueprintDoc, assetPath?: string): CompiledAnimBlueprint {
    if (assetPath !== undefined) {
      this.assetPath = assetPath;
    }
    this.compiled = compileAnimBlueprint(doc);
    this.rebuildRuntimeNodes();
    return this.compiled;
  }

  private rebuildRuntimeNodes(): void {
    const prevById = new Map(this.nodesById);
    this.nodesById.clear();

    const instantiate = (def: AnimBlueprintNodeDef): AnimPipelineNode => {
      const existing = prevById.get(def.id);
      if (existing && existing.type === def.type) {
        existing.label = def.label?.trim() || existing.label;
        existing.enabled = def.enabled;
        existing.configure(def.params);
        this.nodesById.set(def.id, existing);
        return existing;
      }
      const created = createPipelineNodeFromDef(def);
      this.nodesById.set(def.id, created);
      return created;
    };

    this.prePhysicsNodes = this.compiled.prePhysicsDefs.map(instantiate);
    this.postPhysicsNodes = this.compiled.postPhysicsDefs.map(instantiate);
    this.secondarySourceIds = new Set(
      this.compiled.blendSecondarySourceByNodeId.values(),
    );
    this.rebuildSummaryCache();
  }

  private rebuildSummaryCache(): void {
    this.compiledSummaryCache = [
      ...this.prePhysicsNodes.map((n) => ({
        id: n.id,
        type: n.type,
        label: n.label,
        phase: n.phase,
        enabled: n.enabled,
      })),
      ...this.postPhysicsNodes.map((n) => ({
        id: n.id,
        type: n.type,
        label: n.label,
        phase: n.phase,
        enabled: n.enabled,
      })),
    ];
  }

  public getNode<T extends AnimPipelineNode>(id: string): T | undefined {
    return this.nodesById.get(id) as T | undefined;
  }

  public getFirstNodeByType<T extends AnimPipelineNode>(
    type: AnimBlueprintNodeType,
  ): T | undefined {
    for (const n of this.prePhysicsNodes) {
      if (n.type === type) return n as T;
    }
    for (const n of this.postPhysicsNodes) {
      if (n.type === type) return n as T;
    }
    return undefined;
  }

  public getFootLockNode(): FootLockPipelineNode | undefined {
    return this.getFirstNodeByType<FootLockPipelineNode>('foot_lock');
  }

  public getGroundFootIKNode(): GroundFootIKPipelineNode | undefined {
    return this.getFirstNodeByType<GroundFootIKPipelineNode>('ground_foot_ik');
  }

  public getMotionMatchingParams(): MotionMatchingNodeParams | null {
    const n = this.getFirstNodeByType<MotionMatchingPipelineNode>('motion_matching');
    return n?.enabled ? n.params : null;
  }

  public getInertializationParams(): InertializationNodeParams | null {
    const n = this.getFirstNodeByType<InertializationPipelineNode>('inertialization');
    return n?.enabled ? n.params : null;
  }

  public setNodeEnabled(nodeId: string, enabled: boolean): boolean {
    const node = this.nodesById.get(nodeId);
    if (!node) return false;
    node.enabled = enabled;
    const def = this.compiled.doc.nodes.find((d) => d.id === nodeId);
    if (def) def.enabled = enabled;
    this.rebuildSummaryCache();
    return true;
  }

  public setFootLockEnabled(enabled: boolean): boolean {
    const node = this.getFootLockNode();
    if (!node) return false;
    return this.setNodeEnabled(node.id, enabled);
  }

  public patchFootLockParams(patch: Partial<FootLockNodeParams>): boolean {
    const node = this.getFootLockNode();
    if (!node) return false;
    node.patchParams(patch);
    const def = this.compiled.doc.nodes.find((d) => d.id === node.id);
    if (def) {
      def.params = { ...node.params };
    }
    return true;
  }

  public reset(): void {
    for (let i = 0; i < this.prePhysicsNodes.length; i++) {
      this.prePhysicsNodes[i].onReset();
    }
    for (let i = 0; i < this.postPhysicsNodes.length; i++) {
      this.postPhysicsNodes[i].onReset();
    }
  }

  /**
   * Phase 1: Evaluates pre-physics Local Space nodes (animation sources + blends)
   * producing local Pose + RootMotionDelta.
   */
  public evaluatePrePhysics(pose: Pose, ctx: AnimEvalContext): void {
    ctx.lastEvaluatedSample = null;
    ctx.didPoseJump = false;

    const nodes = this.prePhysicsNodes;
    if (nodes.length === 0) {
      pose.resetToBindPose(ctx.skeleton);
      return;
    }

    const hasSecondary = this.secondarySourceIds.size > 0;

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node.enabled) continue;

      if (hasSecondary && this.secondarySourceIds.has(node.id)) {
        if (
          !this.secondaryPoseScratch ||
          this.secondaryPoseScratch.boneCount !== pose.boneCount
        ) {
          this.secondaryPoseScratch = new Pose(pose.boneCount);
        }
        node.evaluate(this.secondaryPoseScratch, ctx);
        continue;
      }

      if (node.type === 'pose_blend' && this.secondaryPoseScratch) {
        node.evaluate(pose, ctx, this.secondaryPoseScratch);
      } else {
        node.evaluate(pose, ctx);
      }
    }
  }

  /**
   * Phase 2: Computes FK ComponentSpace matrices and executes post-physics nodes
   * (FootLockNode -> GroundFootIKNode -> LegIKSolverNode).
   */
  public evaluatePostPhysics(pose: Pose, ctx: AnimEvalContext): void {
    ctx.beginPostPhysicsFrame();
    pose.computeComponentSpace(ctx.skeleton);

    const nodes = this.postPhysicsNodes;
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].evaluate(pose, ctx);
    }
  }

  /**
   * Emits 3D debug visuals for all active pipeline nodes.
   */
  public drawDebug(debugDraw: DebugDraw, ctx: AnimEvalContext): void {
    for (let i = 0; i < this.postPhysicsNodes.length; i++) {
      this.postPhysicsNodes[i].drawDebug?.(debugDraw, ctx);
    }
  }

  public getDebugSnapshot(ctx: AnimEvalContext): AnimBlueprintDebugSnapshot {
    const fl = this.getFootLockNode();
    const gik = this.getGroundFootIKNode();
    const lt = ctx.footTargets.left;
    const rt = ctx.footTargets.right;

    return {
      assetPath: this.assetPath,
      name: this.compiled.doc.name,
      valid: this.compiled.valid,
      issueCount: this.compiled.issues.length,
      compiledNodes: this.compiledSummaryCache,
      footLockNodeId: fl?.id ?? null,
      footLockEnabled: Boolean(fl?.enabled && ctx.allowFootLock),
      footLockParams: fl ? fl.params : DEFAULT_FOOT_LOCK_PARAMS,
      leftFoot: fl
        ? {
            state: lt.lockState,
            lockAlpha: Number(lt.lockAlpha.toFixed(2)),
            contactValue: Number(lt.contactValue.toFixed(2)),
            offsetDistance: Number(lt.offsetDistance.toFixed(3)),
            usedCurve: lt.usedCurve,
          }
        : EMPTY_FOOT_SIDE_STATE,
      rightFoot: fl
        ? {
            state: rt.lockState,
            lockAlpha: Number(rt.lockAlpha.toFixed(2)),
            contactValue: Number(rt.contactValue.toFixed(2)),
            offsetDistance: Number(rt.offsetDistance.toFixed(3)),
            usedCurve: rt.usedCurve,
          }
        : EMPTY_FOOT_SIDE_STATE,
      groundFootIKEnabled: Boolean(gik?.enabled && ctx.allowFootIK),
      pelvisOffsetY: Number(ctx.pelvisOffsetY.toFixed(3)),
    };
  }
}
