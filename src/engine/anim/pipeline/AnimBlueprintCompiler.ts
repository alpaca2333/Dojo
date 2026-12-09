import {
  ANIM_NODE_TYPE_CATALOG,
  AnimBlueprintCompileIssue,
  AnimBlueprintConnectionDef,
  AnimBlueprintDoc,
  AnimBlueprintNodeDef,
} from './AnimBlueprintTypes';

export interface CompiledAnimBlueprint {
  doc: AnimBlueprintDoc;
  valid: boolean;
  issues: AnimBlueprintCompileIssue[];
  /** Topologically ordered pre-physics (Local Space) node definitions */
  prePhysicsDefs: AnimBlueprintNodeDef[];
  /** Topologically ordered post-physics (Component Space) node definitions */
  postPhysicsDefs: AnimBlueprintNodeDef[];
  /** Incoming secondary pose source nodeId for pose_blend nodes (keyed by blend node id) */
  blendSecondarySourceByNodeId: Map<string, string>;
  /** All reachable node IDs from OutputPose in execution order */
  executionOrder: AnimBlueprintNodeDef[];
}

/**
 * Compiles a declarative `AnimBlueprintDoc` graph from `output_pose` via reverse DFS,
 * validating cycles, missing sinks, and phase ordering, and partitions nodes into
 * flat zero-GC `prePhysicsDefs` (Local Space) and `postPhysicsDefs` (Component Space).
 */
export function compileAnimBlueprint(doc: AnimBlueprintDoc): CompiledAnimBlueprint {
  const issues: AnimBlueprintCompileIssue[] = [];
  const nodeById = new Map<string, AnimBlueprintNodeDef>();
  for (const n of doc.nodes) {
    nodeById.set(n.id, n);
  }

  const outputNode = doc.nodes.find((n) => n.type === 'output_pose');
  if (!outputNode) {
    issues.push({
      severity: 'error',
      message: 'Graph is missing an Output Pose node.',
    });
    return {
      doc,
      valid: false,
      issues,
      prePhysicsDefs: [],
      postPhysicsDefs: [],
      blendSecondarySourceByNodeId: new Map(),
      executionOrder: [],
    };
  }

  // Group incoming connections per target node
  const incomingByNode = new Map<string, AnimBlueprintConnectionDef[]>();
  for (const c of doc.connections) {
    if (!nodeById.has(c.fromNodeId) || !nodeById.has(c.toNodeId)) continue;
    let list = incomingByNode.get(c.toNodeId);
    if (!list) {
      list = [];
      incomingByNode.set(c.toNodeId, list);
    }
    list.push(c);
  }

  // Reverse DFS from OutputPose for topological order & cycle detection
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: AnimBlueprintNodeDef[] = [];
  const blendSecondarySourceByNodeId = new Map<string, string>();
  let hasCycle = false;

  const visit = (nodeId: string) => {
    if (visited.has(nodeId)) return;
    if (visiting.has(nodeId)) {
      hasCycle = true;
      issues.push({
        severity: 'error',
        nodeId,
        message: `Cycle detected involving node "${nodeById.get(nodeId)?.label ?? nodeId}".`,
      });
      return;
    }

    visiting.add(nodeId);
    const node = nodeById.get(nodeId);
    if (node) {
      const incoming = incomingByNode.get(nodeId) ?? [];
      // Deterministic pin order: primary ('pose' / 'poseA') before secondary ('poseB')
      incoming.sort((a, b) => {
        if (a.toPin === b.toPin) return 0;
        if (a.toPin === 'poseB') return 1;
        if (b.toPin === 'poseB') return -1;
        return a.toPin.localeCompare(b.toPin);
      });

      for (const conn of incoming) {
        if (node.type === 'pose_blend' && conn.toPin === 'poseB') {
          blendSecondarySourceByNodeId.set(node.id, conn.fromNodeId);
        }
        visit(conn.fromNodeId);
      }

      if (node.type !== 'output_pose') {
        ordered.push(node);
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  visit(outputNode.id);

  if (ordered.length === 0) {
    issues.push({
      severity: 'warning',
      nodeId: outputNode.id,
      message: 'Output Pose has no connected upstream nodes.',
    });
  }

  // Partition into pre_physics and post_physics while warning if a pre_physics node follows a post_physics node
  const prePhysicsDefs: AnimBlueprintNodeDef[] = [];
  const postPhysicsDefs: AnimBlueprintNodeDef[] = [];
  let seenPostPhysics = false;

  for (const def of ordered) {
    const meta = ANIM_NODE_TYPE_CATALOG[def.type];
    if (meta.phase === 'pre_physics') {
      if (seenPostPhysics) {
        issues.push({
          severity: 'warning',
          nodeId: def.id,
          message: `Pre-physics node "${def.label ?? meta.title}" is wired after a post-physics node; it will execute in Phase 1 before physics.`,
        });
      }
      prePhysicsDefs.push(def);
    } else {
      seenPostPhysics = true;
      postPhysicsDefs.push(def);
    }
  }

  // Helpful warning when FootLock/GroundFootIK exist without LegIKSolver
  const hasTargetWriter = postPhysicsDefs.some(
    (d) => (d.type === 'foot_lock' || d.type === 'ground_foot_ik') && d.enabled,
  );
  const hasLegSolver = postPhysicsDefs.some(
    (d) => d.type === 'leg_ik_solver' && d.enabled,
  );
  if (hasTargetWriter && !hasLegSolver) {
    issues.push({
      severity: 'warning',
      message:
        'Foot Locking / Ground Foot IK nodes are active without an enabled Leg IK Solver downstream.',
    });
  }

  // Validate state_machine nodes reachable from output_pose
  for (const def of prePhysicsDefs) {
    if (def.type !== 'state_machine') continue;
    const sm = def.params as {
      entryStateId?: string;
      states?: Array<{ id: string; name?: string; isConduit?: boolean; clipPath?: string }>;
      transitions?: Array<{ id: string; fromStateId: string; toStateId: string }>;
    };
    const states = Array.isArray(sm.states) ? sm.states : [];
    const transitions = Array.isArray(sm.transitions) ? sm.transitions : [];
    const stateIds = new Set(states.map((s) => s.id));
    if (states.length === 0) {
      issues.push({
        severity: 'error',
        nodeId: def.id,
        message: `State Machine "${def.label ?? def.id}" has no states.`,
      });
      continue;
    }
    if (!sm.entryStateId || !stateIds.has(sm.entryStateId)) {
      issues.push({
        severity: 'error',
        nodeId: def.id,
        message: `State Machine "${def.label ?? def.id}" entryStateId "${sm.entryStateId ?? ''}" does not reference an existing state.`,
      });
    }
    for (const s of states) {
      if (!s.isConduit && (!s.clipPath || !s.clipPath.trim())) {
        issues.push({
          severity: 'warning',
          nodeId: def.id,
          message: `State "${s.name || s.id}" in "${def.label ?? def.id}" has no .danim clip assigned.`,
        });
      }
    }
    for (const tr of transitions) {
      if (!stateIds.has(tr.fromStateId) || !stateIds.has(tr.toStateId)) {
        issues.push({
          severity: 'warning',
          nodeId: def.id,
          message: `Transition "${tr.id}" in "${def.label ?? def.id}" references a missing state.`,
        });
      }
    }
  }

  const executionOrder = [...prePhysicsDefs, ...postPhysicsDefs, outputNode];
  const hasError = hasCycle || issues.some((i) => i.severity === 'error');

  return {
    doc,
    valid: !hasError,
    issues,
    prePhysicsDefs,
    postPhysicsDefs,
    blendSecondarySourceByNodeId,
    executionOrder,
  };
}
