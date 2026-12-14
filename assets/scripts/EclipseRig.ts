import type { ScriptWorldApi, ScriptEntityApi, VfxHandle } from 'dojo/script';
import { runSpeed, dashTravelTime, pulsePeriod, type Battle, type Foe, type Shot } from './Eclipse';
import { defineScript } from 'dojo/script';
const deg = 180 / Math.PI;
const { sin, cos, PI, max, min } = Math;

// Quaternius UAL Jog_Fwd_Loop: sagittal FK samples, degrees. Collapse the
// two sides to one cycle so the stance foot changes exactly half a cycle apart.
const thigh = [-36, -54, -36, 5, 25, 38, 38, 39, 40, 10, -42, -76, -77, -72, -67, -53];
const knee = [2, 73, 90, 57, 41, 24, 28, 38, 49, 88, 122, 115, 89, 70, 56, 32];
const shoulder = [78, 70, 51, 35, 23, 13, 5, -1, -4, 2, 26, 57, 72, 80, 80, 78];
// UAL Sprint_Loop, opposing limbs aligned half a cycle apart. Hand-keyed
// foot pitch and flight heights bridge contact, toe-off and heel recovery.
const sprintHip = [-30, -48, -42, -4, 38, 36, 28, 19, 7, -13, -39, -60, -68, -63, -49, -35];
const sprintKnee = [9, 50, 72, 50, 0, 22, 46, 63, 84, 108, 119, 113, 89, 59, 28, 10];
const footPitch = [0, 0, 0, 0, 13, 28, 40, 49, 56, 59, 54, 43, 26, 8, -6, -4];
const gaitRate = 16 * 2.12;
const touchdown = 0.29;
const soleCenter = 0.05;
// Neck roll sampled from Sprint_Loop, centred on the clip mean.
const neckRoll = [6, 4, 3, 2, -3, -8, -8, -5, -3, -2, -2, -1, 2, 4, 5, 6];
const glintPulse = [0, 0.28, 0.94, 1, 0.61, 0.35, 0.56, 0.29, 0.08, 0];
const stepBloom = [0.39, 1.03, 1.19, 1.07, 0.91, 0.71, 0.49, 0.24, 0];

// Retain the sampled knee angle. During stance rotate the hip just enough to
// counter world translation, fading into the captured stride on either side.
function plantHip(frame: number, hip: number, bend: number, strength: number) {
  if (strength <= 0 || (frame > 4 && frame < 14)) return hip;
  const phase = frame > 4 ? frame - 16 : frame;
  const blend = min(1, 1 + phase / 2, (4 - phase) / 1.5);
  const forward = touchdown - min(2.75, max(0, phase)) * runSpeed / gaitRate;
  const z = 0.39 * sin(bend / deg), y = 0.4 + 0.39 * cos(bend / deg);
  const desired = -deg * (Math.asin(forward / Math.hypot(y, z)) + Math.atan2(z, y));
  return hip + (desired - hip) * blend * strength;
}
const flight = [0, 0, 0, 0, 0.012, 0.042, 0.062, 0.035];
function soleDepth(hip: number, knee: number, foot: number) {
  const toe = sin(foot / deg);
  return 0.4 * cos(hip / deg) + 0.39 * cos((hip + knee) / deg)
    + 0.108 * cos(foot / deg) + max(0.203 * toe, -0.099 * toe);
}
// UAL upper arm / forearm angles (degrees). Neutral bends are already in the
// mesh, so only the difference from the rest pose is applied at the elbow.
const sprintElbow = [79, 80, 82, 84, 87, 89, 92, 93, 94, 94, 94, 94, 93, 89, 85, 81];
const rollElbow = [58, 72, 56, 29, 42, 126, 138, 127, 101, 72, 53, 41, 36, 34, 32, 30, 28];
const landElbow = [32, 24, 21, 26, 35, 44, 50, 51, 50, 48, 45, 43, 40, 37, 35, 33, 32];
const settle = [0, 0.12, 0.65, 1, 0.85, 0.5, 0.18, -0.09, -0.05, -0.01, 0];
// UAL Jump_Land: pelvis height in cm. A brief descent precedes the contact
// samples; the rig never owns world-space movement or an action lock.
const arrivalHeight = [93, 63, 45, 44, 50, 58, 66, 74, 80, 85, 87, 88, 88, 88, 88, 88, 88];
const unfurl = [0.24, 0.58, 0.91, 1, 0.78, 0.47, 0.28, 0.12, 0.04, 0, 0];
// UAL Idle_Torch_Loop shoulder samples, blended only at the ready transition.
const torch = [-52, -53, -56, -59, -61, -62, -62, -61, -60, -59, -57, -56, -55, -54, -53, -52, -52];
const awaken = [0, 0.21, 0.66, 1, 0.94, 0.75, 0.49, 0.25, 0.1, 0.02, 0];
const openWing = [0.08, 0.31, 0.8, 1.12, 1.06, 0.97, 0.95, 0.98, 1, 1, 1];
// Walk_Loop free-arm deceleration, compressed into the last planted step.
const walkShoulder = [22, 23, 23, 20, 15, 9, 2, -5, -9, -9, -4, 5, 13, 17, 19, 21, 22];
const brakeLoad = [0, 0.42, 0.88, 1, 0.84, 0.53, 0.24, 0.09, 0.035, 0.01, 0];
const brakeLean = [0, 0.72, 1, 0.79, 0.38, -0.05, -0.22, -0.18, -0.09, -0.02, 0];
// UAL Crouch_Idle_Loop chest inclination, centred before applying the
// hand-keyed breathing and hand-to-chest envelope.
const chestPitch = [1.3, 1.2, 1, 0.7, 0.2, -0.3, -0.7, -1.1, -1.2, -1.1, -0.9, -0.5, 0, 0.5, 0.9, 1.2];
const exhale = [0, 0.31, 0.74, 1, 0.94, 0.71, 0.51, 0.28, 0.12, 0.035, 0];
const releaseHand = [0, 0.23, 0.58, 0.87, 1, 0.94, 0.67, 0.38, 0.15, 0.04, 0];
const heartbeat = [0, 0.48, 1, 0.51, 0.16, 0.69, 0.35, 0.12, 0, 0, 0, 0];
// UAL Idle_Loop and Spell_Simple_Shoot shoulder timing.
const idleArm = [14, 11, 9, 8, 9, 12, 14, 14, 14, 11, 9, 9, 10, 12, 14, 14];
const castArm = [-89, -91, -92, -92, -92, -92, -92, -91, -88, -86, -84, -83, -83, -84, -86, -87, -89];
const release = [0, 0.72, 1, 0.97, 0.88, 0.76, 0.58, 0.33, 0.14, 0.035, 0];
// UAL Idle_Talking_Loop shoulder samples over a hand-keyed greeting.
// UAL Idle_Talking_Loop: chest-to-head angle minus the neutral 16 degrees.
const glancePitch = [0, -3, -5, -3, 0, 1, 0, -1, -3, -4, -4, -3, -3, -3, -1, 0, 0];
const acknowledge = [0, 0.14, 0.52, 0.94, 1, 0.71, 0.27, 0.08, 0, 0, 0];
const talking = [-11, -14, -8, -6, 0, 1, 1, -1, -6, -9, -9, -12, -16, -20, -30, -26, -11];
const greeting = [0, 0.04, 0.31, 0.8, 0.97, 1, 0.99, 0.98, 1, 0.99, 0.96, 0.92, 0.78, 0.47, 0.18, 0.035, 0];
const wristWave = [0, 0, 0, -5, -15, -2, 16, 0, -16, -2, 14, 5, -6, -4, 0, 0, 0];
const salute = [0, 0.11, 0.54, 0.97, 1, 0.85, 0.47, 0.16, 0.06, 0.02, 0];
// UAL Interact: free shoulder pitch. Three distinct hand-keyed selection beats.
const present = [18, 10, -7, -26, -44, -59, -66, -65, -60, -52, -40, -26, -12, 1, 10, 16, 18];
const pickBeat = [0, 0.24, 0.72, 1, 0.94, 0.71, 0.45, 0.23, 0.08, 0.015, 0];
const nodBeat = [0, -0.15, 0.24, 0.8, 1, 0.81, 0.32, -0.08, -0.07, -0.02, 0];
// UAL Dance_Loop pelvis and the standing part of Death01. Stop before the fall.
const bounce = [90, 89, 88, 86, 85, 86, 89, 91, 91, 91, 90, 87, 85, 85, 86, 89, 90];
const sink = [88, 80, 73, 69, 67, 58];
const cheer = [0, 0.07, 0.33, 0.93, 1, 0.84, 0.72, 0.66, 0.4, 0.24, 0.18];
const bowHead = [0, 0.19, 0.54, 0.86, 1, 0.98, 0.88, 0.79, 0.7, 0.66, 0.65];
// UAL Spell_Simple_Idle_Loop, upper-arm angle over one 2.083 s cycle.
const balance = [-88, -88, -88, -88, -87, -86, -85, -84, -84, -84, -84, -84, -85, -86, -87, -88];
// Order follows the four elements. The bezel can turn without rotating the glyph.
const attune = [
  [0, 0.46, 0.91, 1, 0.75, 0.43, 0.16, -0.05, -0.03, 0, 0],
  [0, 0.12, 0.54, 0.96, 1, 0.66, 0.4, 0.52, 0.26, 0.08, 0],
  [0, 1, 0.27, 0.93, 0.4, 0.08, -0.08, 0.04, 0, 0, 0],
  [0, 0.11, 0.44, 0.84, 1, 0.92, 0.71, 0.46, 0.28, 0.1, 0],
];
const wristTilt = [-12, 15, -22, 24];
// UAL Spell_Simple_Enter: free shoulder pitch, sampled in the sagittal plane.
const enter = [11, 10, 7, 2, -5, -13, -23, -34, -44, -55, -64, -72, -79, -83, -86, -88, -88];
const flourish = [0, 0.37, 0.87, 1, 0.96, 0.85, 0.65, 0.41, 0.19, 0.04, 0];
const recoilLean = [0, -0.48, -0.94, -1, -0.36, 0.45, 0.61, 0.39, 0.15, 0.03, 0];
// UAL Sword_Attack pelvis height (cm), retimed below. Never apply clip root motion.
const pelvis = [74, 76, 77, 78, 69, 55, 53, 54, 55, 62, 73, 80, 78, 76, 75, 74, 74];
const advance = [0, 0.09, 0.42, 0.85, 1, 0.88, 0.57, 0.31, 0.1, 0.025, 0];
const turnThrough = [0, 0.04, 0.18, 0.39, 0.61, 0.79, 0.91, 0.96, 0.984, 0.997, 1];
// UAL Hit_Chest: chest-to-head sagittal angle (degrees). Blend its recoil
// with a hand-keyed impulse that settles without extending the damage window.
const neckRecovery = [-16, -14, -13, -11, -8, -5, -1, 2, 6, 9, 11, 13, 14, 15, 16, 16, 16];
const recoil = [0.38, 1, 0.92, 0.62, 0.27, -0.09, -0.17, -0.12, -0.05, -0.012, 0];
const guard = [0.16, 0.66, 0.98, 1, 0.79, 0.57, 0.39, 0.21, 0.08, 0.02, 0];
// Hand keys: quick contact, overshoot, then a much longer recovery.
const sweep = [0, 0.88, 1, 0.31, -0.59, -0.84, -0.72, -0.48, -0.28, -0.1, 0];
const reach = [0, 0.58, 0.94, 1, 0.92, 0.79, 0.66, 0.43, 0.2, 0.06, 0];
// Complete the turn before input resumes. The last part of the action is
// available for the landing blend, never a partially rotated root.
const somersault = [0, 0.035, 0.116, 0.237, 0.405, 0.606, 0.777, 0.9, 0.966, 0.994, 1];
const rollTuck = [0, 0.21, 0.52, 0.79, 0.97, 1, 0.91, 0.72, 0.41, 0.14, 0];
// UAL Roll flexion after unwrapping the two samples that cross the yaw seam.
const rollKnee = [109, 40, 0, 0, 0, 19, 99, 98, 103, 107, 120, 99, 74, 53, 36, 25, 21];
function sample(keys: readonly number[], frame: number) {
  const i = Math.floor(frame);
  return keys[i] + (keys[(i + 1) % keys.length] - keys[i]) * (frame - i);
}

/** Exact damped response for a held target, including slow frames during shader warmup. */
class FollowThrough {
  angle = 0;
  private velocity = 0;
  constructor(private readonly damping: number, private readonly frequency: number) {}
  step(target: number, dt: number) {
    const x = this.angle - target, a = this.damping, w = this.frequency;
    const k = Math.exp(-a * dt), c = cos(w * dt), s = sin(w * dt) / w;
    this.angle = target + k * (x * c + (this.velocity + a * x) * s);
    this.velocity = k * (this.velocity * c - (a * this.velocity + (a * a + w * w) * x) * s);
    return this.angle;
  }
}

/** Bind once per Play. World entities remain ordinary editable Dojo scene objects. */
export class EclipseRig {
  private readonly active = new Map<Foe, ScriptEntityApi>();
  private readonly living = new Set<Foe>();
  private readonly free: ScriptEntityApi[][] = Array.from({ length: 14 }, () => []);
  private readonly missiles = new Map<Shot, { handle: VfxHandle; slot: number }>();
  private readonly seen = new Set<Shot>();
  private readonly parts: ScriptEntityApi[];
  private time = 0;
  private gait = 0;
  private locomotion = 0;
  private current = -1;
  private heading?: number;
  private facing?: number;
  private unwinding = false;
  private readonly strideRoot: ScriptEntityApi;
  private readonly wake: ScriptEntityApi[];
  private readonly footprints: ScriptEntityApi[];
  private readonly stampedAt = [-1, -1];
  private lastStep = -1;
  private lastRunTime = -1;
  private readonly wings: ScriptEntityApi[];
  private readonly astrolabe: ScriptEntityApi;
  private readonly clasp: ScriptEntityApi;
  private readonly pulse: ScriptEntityApi;
  private readonly renewal: ScriptEntityApi;
  private fatigue = 0;
  private readonly glyphs: ScriptEntityApi[];
  private shownGlyph = -1;
  private readonly irisL: ScriptEntityApi;
  private readonly irisR: ScriptEntityApi;
  private gazeX = 0;
  private gazeY = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private readonly sashL: ScriptEntityApi;
  private readonly sashR: ScriptEntityApi;
  private readonly sashLift = new FollowThrough(10, 15);
  private readonly sashSwing = new FollowThrough(9, 13);
  private wingsVisible = false;
  private readonly wakeVisible = [false, false];
  private readonly wisps: ScriptEntityApi[];
  private readonly hairGlints: ScriptEntityApi[];
  private readonly strandLift = [new FollowThrough(9, 15), new FollowThrough(7, 12)];
  private readonly strandSide = [new FollowThrough(8, 13), new FollowThrough(9, 16)];
  private shimmerAt = -1;
  private shimmerSide = 0;
  private lastLook = 0;
  private readonly hairLift = new FollowThrough(10, 16);
  private readonly hairSide = new FollowThrough(9, 13);
  private readonly ribbonSide = new FollowThrough(7, 11);
  private readonly hemTwist = new FollowThrough(12, 15);
  private readonly hemFlare = new FollowThrough(14, 18);
  private readonly pleats: ScriptEntityApi[];
  private readonly clothResponse = [
    new FollowThrough(16, 22), new FollowThrough(12, 18),
    new FollowThrough(9, 14), new FollowThrough(12, 18),
  ];
  private readonly bowRoll = new FollowThrough(12, 21);
  private readonly bowLift = new FollowThrough(13, 20);
  constructor(private readonly world: ScriptWorldApi) {
    this.strideRoot = world.getEntity('stride_root')!;
    this.wake = [world.getEntity('wake_start')!, world.getEntity('wake_mid')!];
    this.footprints = [world.getEntity('step_l')!, world.getEntity('step_r')!];
    this.wings = [world.getEntity('charge_l')!, world.getEntity('charge_r')!];
    this.astrolabe = world.getEntity('astrolabe')!;
    this.clasp = world.getEntity('clasp')!;
    this.pulse = world.getEntity('pulse')!;
    this.renewal = world.getEntity('renewal')!;
    this.wisps = [world.getEntity('wisp_l')!, world.getEntity('wisp_r')!];
    this.hairGlints = [world.getEntity('glint_l')!, world.getEntity('glint_r')!];
    this.pleats = ['pleat_f', 'pleat_r', 'pleat_b', 'pleat_l'].map((id) => world.getEntity(id)!);
    this.glyphs = ['rune_frost', 'rune_ember', 'rune_volt', 'rune_bloom'].map((id) => world.getEntity(id)!);
    this.irisL = world.getEntity('iris_l')!;
    this.irisR = world.getEntity('iris_r')!;
    this.sashL = world.getEntity('sash_l')!;
    this.sashR = world.getEntity('sash_r')!;
    this.parts = [
      'moonbound', 'rig', 'torso', 'leg_l', 'leg_r', 'arm0', 'arm1', 'arm2', 'seal',
      'head', 'sleeve', 'shin_l', 'shin_r', 'skirt', 'eyes', 'ponytail', 'ribbons',
      'lining', 'shoe_l', 'shoe_r', 'mouth', 'hand', 'bowknot', 'forearm', 'shoulder',
    ].map((id) => world.getEntity(id)!);
    for (const model of world.findEntitiesByTag('eclipse-foe')) {
      const kind = Number(model.id.split('_')[1]);
      this.free[kind].push(model);
    }
  }
  private stampFoot(b: Battle, side: number, yaw: number, forward: number, age: number) {
    if (this.lastStep === side) return;
    this.lastStep = side;
    const mark = this.footprints[side];
    const lateral = (side ? 1 : -1) * (0.105 + 0.79 * sin(3 / deg));
    const c = cos(yaw / deg), s = sin(yaw / deg);
    mark.transform.setPosition(b.hero.x + c * lateral + s * forward, 0.025,
      b.hero.z + c * forward - s * lateral);
    mark.transform.setRotationDeg(0, yaw + (side ? 4 : -4), 0);
    mark.setEnabled(true);
    this.stampedAt[side] = b.time - age;
  }
  private updateFootprints(b: Battle) {
    if (b.mode !== 'play' || !b.hero.speed || b.hero.action > 0) this.lastStep = -1;
    for (let i = 0; i < 2; i++) {
      if (this.stampedAt[i] < 0) continue;
      const age = (b.time - this.stampedAt[i]) / 0.24;
      const mark = this.footprints[i];
      if (b.mode !== 'play' || age >= 1 || age < 0) {
        mark.setEnabled(false);
        this.stampedAt[i] = -1;
        continue;
      }
      const size = 1.38 * sample(stepBloom, 8 * age);
      mark.transform.setScale(size, 1, size);
    }
  }
  // Each overlapping panel rotates around the waist, relative to the common
  // skirt. Left/right follow the outside of the turn; the rear trails longer.
  private drape(dt: number, step: number, corner: number, run: number, settle: number) {
    const forward = 0.54 * Math.abs(step) + 0.32 * settle;
    const rear = 0.64 * run + 0.32 * Math.abs(corner);
    for (let i = 0; i < 4; i++) {
      const side = i === 1 ? 1 : -1;
      const drive = i === 0 ? forward : i === 2 ? rear
        : max(0, side * (0.41 * step - 0.83 * corner)) + 0.12 * run;
      const angle = min(7, max(0, this.clothResponse[i].step(7 * drive, dt)));
      this.pleats[i].transform.setRotationDeg(i === 0 ? -angle : i === 2 ? angle : 0,
        0, i % 2 ? side * angle : 0);
    }
  }
  private afterimages(b: Battle) {
    for (let i = 0; i < this.wake.length; i++) {
      const stamp = b.wake[i], ghost = this.wake[i];
      const age = (b.time - stamp.at) / 0.24;
      const visible = stamp.at >= 0 && age >= 0 && age < 1 && b.mode === 'play';
      if (this.wakeVisible[i] !== visible) {
        ghost.setEnabled(visible);
        this.wakeVisible[i] = visible;
      }
      if (!visible) continue;
      const thin = 1 - age * age;
      ghost.transform.setPosition(stamp.x, age * 0.12, stamp.z);
      ghost.transform.setRotationDeg(0, stamp.yaw * deg, 0);
      ghost.transform.setScale(thin, 1 - age * 0.24, thin);
    }
  }
  // Results run on presentation time. Never sample the frozen attack or roll.
  private finish(b: Battle, dt: number) {
    const [root, rig, torso, left, right, , , , seal, head, sleeve, shinL, shinR,
      skirt, eyes, ponytail, ribbons, lining, shoeL, shoeR, mouth, hand, bowknot, forearm, shoulderR] = this.parts;
    const won = b.mode === 'won', t = b.resultTime, phase = min(1, t / 1.55);
    const reach = won ? sample(cheer, phase * 10) : 0;
    const bow = won ? 0 : sample(bowHead, phase * 10);
    const breath = sin(t * 2.6);
    const drop = won ? max(0, 90 - sample(bounce, phase * 16)) * 0.009
      : (88 - sample(sink, min(1, t / 0.78) * 5)) * 0.005;
    const height = 0.79 - drop;
    const flex = Math.acos(min(1, (height * height - 0.3121) / 0.312));
    const hip = -deg * Math.atan2(0.39 * sin(flex), 0.4 + 0.39 * cos(flex));
    const lean = 26 * bow - 8 * reach + breath * 1.3;
    const turn = won ? -18 + 21 * reach : -24 - 12 * bow;
    this.locomotion = 0;
    this.drape(dt, 0, 0, 0, reach);
    const trail = max(0, this.sashLift.step(6 * reach, dt));
    const drift = this.sashSwing.step(0, dt);
    this.sashL.transform.setRotationDeg(trail, 0, drift);
    this.sashR.transform.setRotationDeg(trail, 0, drift);
    this.heading = this.facing = turn;
    root.transform.setPosition(0, 0, 0);
    root.transform.setRotationDeg(0, turn, 0);
    rig.transform.setPosition(0, -drop, 0);
    rig.transform.setRotationDeg(0, 0, 0);
    torso.transform.setPosition(0, 0.9 * (1 - cos(lean / deg)), -0.9 * sin(lean / deg));
    torso.transform.setRotationDeg(lean, -9 * reach + 9 * bow, 0);
    head.transform.setRotationDeg(16 * bow - 5 * reach, 10 - 8 * bow, -9 * reach + 6 * bow);
    left.transform.setRotationDeg(hip, 0, -4);
    right.transform.setRotationDeg(hip, 0, 4);
    shinL.transform.setRotationDeg(flex * deg, 0, 0);
    shinR.transform.setRotationDeg(flex * deg, 0, 0);
    shoeL.transform.setRotationDeg(-hip - flex * deg, -4, 4);
    shoeR.transform.setRotationDeg(-hip - flex * deg, 4, -4);
    lining.transform.setRotationDeg(hip * 0.48, 5 * reach, 0);
    skirt.transform.setRotationDeg(hip * 0.48, 5 * reach, 0);
    lining.transform.setScale(1 + 0.035 * reach, 1, 1 + 0.15 * bow);
    skirt.transform.setScale(1 + 0.035 * reach, 1, 1 + 0.15 * bow);
    const blink = won ? Math.abs(t - 0.62) : Math.abs(t - 0.78);
    eyes.transform.setScale(1, max(0.04, min(1 - bow * 0.56, (blink - (won ? 0.11 : 0.35)) * 11)), 1);
    mouth.transform.setRotationDeg(0, 0, won ? 0 : 180);
    mouth.transform.setScale(1 + 0.23 * reach, 1 + 1.5 * reach, 1);
    sleeve.transform.setRotationDeg(5 - 105 * reach - 11 * bow, 6 + 17 * bow, -8 - 26 * reach);
    forearm.transform.setRotationDeg(-40 * reach - 29 * bow, 0, 0);
    hand.transform.setRotationDeg(4 - 48 * reach, 28 - 10 * reach, -6 + 14 * reach);
    shoulderR.transform.setRotationDeg(8 - 12 * reach + 8 * bow, 10, 9 + 14 * reach);
    this.parts[5 + b.weapon].transform.setRotationDeg(-7 * reach, 0, 0);
    const lift = this.hairLift.step(5 + 18 * reach + 3 * breath, dt);
    const side = this.hairSide.step(10 * reach - 8 * bow, dt);
    ponytail.transform.setRotationDeg(lift, 0, side);
    ribbons.transform.setRotationDeg(lift * 1.3, 0, this.ribbonSide.step(side * 1.4, dt));
    bowknot.transform.setRotationDeg(-4 * bow, 0, -5 * reach);
    seal.setEnabled(won);
    if (won) {
      const size = 0.47 + 0.16 * reach;
      seal.transform.setPosition(0, 1.65, -0.75);
      seal.transform.setRotationDeg(-16, 0, 8 * breath);
      seal.transform.setScale(size, size, size);
    }
  }
  private chargeWings(b: Battle, phase: number, tuck: number) {
    const visible = b.mode === 'play' && b.readyAt !== null && b.energy >= 100;
    if (visible !== this.wingsVisible) {
      this.wings[0].setEnabled(visible);
      this.wings[1].setEnabled(visible);
      this.wingsVisible = visible;
    }
    if (!visible) return;
    const extension = sample(openWing, phase * 10) * (1 - 0.75 * tuck);
    const lift = 1.37 + 0.24 * extension + 0.055 * sin(this.time * 4) - 0.43 * tuck;
    const roll = 36 * (1 - extension) + 7 * sin(this.time * 4);
    for (let i = 0; i < 2; i++) {
      const wing = this.wings[i].transform, side = i ? 1 : -1;
      wing.setPosition(side * 0.178, lift, -0.38);
      wing.setRotationDeg(-20, side * (48 - 36 * extension), side * roll);
      wing.setScale(extension, extension, extension);
    }
  }
  private draftPose(b: Battle, dt: number) {
    const [root, rig, torso, left, right, , , , seal, head, sleeve, shinL, shinR,
      skirt, eyes, ponytail, ribbons, lining, shoeL, shoeR, mouth, hand, bowknot, forearm, shoulderR] = this.parts;
    this.drape(dt, 0, 0, 0, 0);
    const age = b.previewAge, el = b.previewElement;
    const pulse = sample(attune[el], min(1, age / 0.73) * 10);
    const lift = sample(balance, (this.time * 7.68) % 16) + 86;
    const breath = sin(this.time * 2.5);
    this.heading = this.facing = this.locomotion = this.gait = 0;
    this.lastRunTime = -1;
    root.transform.setPosition(0, 0, 0);
    root.transform.setRotationDeg(0, 0, 0);
    rig.transform.setPosition(0, 0, 0);
    rig.transform.setRotationDeg(0, 0, 0);
    torso.transform.setPosition(0, breath * 0.006, 0);
    torso.transform.setRotationDeg(0, 0, 0);
    left.transform.setRotationDeg(0, 0, -4);
    right.transform.setRotationDeg(0, 0, 4);
    shinL.transform.setRotationDeg(0, 0, 0);
    shinR.transform.setRotationDeg(0, 0, 0);
    shoeL.transform.setRotationDeg(0, -6, 4);
    shoeR.transform.setRotationDeg(0, 6, -4);
    skirt.transform.setRotationDeg(0, 0, 0);
    lining.transform.setRotationDeg(0, 0, 0);
    skirt.transform.setScale(1, 1, 1);
    lining.transform.setScale(1, 1, 1);
    this.sashL.transform.setRotationDeg(2, 0, 0);
    this.sashR.transform.setRotationDeg(2, 0, 0);
    head.transform.setRotationDeg(9 - 5 * pulse, -25 + 2 * breath, 4 + 3 * pulse);
    eyes.transform.setScale(1, min(1, max(0.045, Math.abs((this.time % 3.1) - 1.7) * 12)), 1);
    mouth.transform.setScale(1 + 0.08 * pulse, 1 + 0.52 * pulse, 1);
    mouth.transform.setRotationDeg(0, 0, 0);
    sleeve.transform.setRotationDeg(-32 + lift - 5 * pulse, 0, -27);
    forearm.transform.setRotationDeg(-30 + 4 * pulse, 0, 0);
    hand.transform.setRotationDeg(-33 - 12 * pulse, -72, wristTilt[el] * pulse);
    shoulderR.transform.setRotationDeg(7 + breath, 24, 9);
    this.parts[5 + b.weapon].transform.setRotationDeg(0, 0, 0);
    ponytail.transform.setRotationDeg(this.hairLift.step(7 + 6 * pulse, dt), 0, this.hairSide.step(4 * breath, dt));
    ribbons.transform.setRotationDeg(9 + 5 * pulse, 0, this.ribbonSide.step(6 * breath, dt));
    bowknot.transform.setRotationDeg(-3 * pulse, 0, 2 * breath);
    seal.setEnabled(false);
    const yaw = -9 + 7 * breath;
    const roll = 45 * min(1, age / 0.72) * (el % 2 ? -1 : 1);
    this.astrolabe.transform.setRotationDeg(-8, yaw, 45 * el + roll);
    const scale = 1.13 + 0.16 * pulse;
    this.astrolabe.transform.setScale(scale, scale, scale);
    const glyph = this.glyphs[el].transform;
    const size = scale * (0.65 + 0.35 * min(1, age / 0.16));
    glyph.setScale(size, size, size);
    glyph.setRotationDeg(-8, yaw, el === 0 ? roll : wristTilt[el] * pulse * 0.31);
  }
  private looseHair(dt: number, lift: number, side: number, curl: number, trigger = 0) {
    if (Math.abs(trigger) > 0.45 && this.time - this.shimmerAt > 0.73) {
      this.shimmerAt = this.time;
      this.shimmerSide = trigger < 0 ? 0 : 1;
    }
    for (let i = 0; i < 2; i++) {
      const sign = i ? 1 : -1;
      // The parent already carries the primary pose. Apply just the delayed
      // difference at the same pivot; clamp excursions near the shoulders.
      const pitch = this.strandLift[i].step(lift + 0.31 * curl * sign, dt) - lift;
      const bank = this.strandSide[i].step(side + 0.39 * curl, dt) - side;
      this.wisps[i].transform.setRotationDeg(max(-5, min(14, pitch * 0.72 + 2)),
        max(-7, min(7, -0.26 * bank)), max(-12, min(12, bank * 0.62 + sign * 1.8)));
      const glint = this.hairGlints[i];
      const t = (this.time - this.shimmerAt - (i === this.shimmerSide ? 0 : 0.105)) / 0.47;
      const active = t > 0 && t < 1;
      glint.setEnabled(active);
      if (!active) continue;
      const u = t * t * (3 - 2 * t);
      const size = sample(glintPulse, t * 9) * (i === this.shimmerSide ? 1.5 : 1.1);
      // Follow the outer edge through the bend instead of cutting across it.
      const hook = max(0, (u - 0.68) / 0.32);
      glint.transform.setPosition(0.115 + sign * 0.174 + 0.062 * u + 0.21 * u * u,
        -0.275 - 0.41 * min(1, u / 0.88), -0.337 - 0.079 * sin(u * PI) + 0.085 * hook);
      glint.transform.setScale(size, size, size);
    }
  }
  private hero(b: Battle, dt: number) {
    const h = b.hero,
      title = b.mode === 'title',
      w = b.weapon;
    const [root, rig, torso, left, right, , , , seal, head, sleeve, shinL, shinR,
      skirt, eyes, ponytail, ribbons, lining, shoeL, shoeR, mouth, hand, bowknot, forearm, rightShoulder] = this.parts;
    if (this.current !== w) {
      for (let i = 0; i < 3; i++) this.parts[5 + i].setEnabled(i === w);
      this.current = w;
    }
    // The iris leads the slower head. Keep its surface on the sloping eye
    // white; the parent scales both together during a blink.
    if (title) {
      const quick = 1 - Math.exp(-dt * 28), slow = 1 - Math.exp(-dt * 7);
      this.gazeX += (b.lookX - this.gazeX) * quick;
      this.gazeY += (b.lookY - this.gazeY) * quick;
      this.lookYaw += (b.lookX * 17 - this.lookYaw) * slow;
      this.lookPitch += (b.lookY * 10 - this.lookPitch) * slow;
    } else {
      this.gazeX = this.gazeY = this.lookYaw = this.lookPitch = 0;
    }
    const irisX = this.gazeX * 0.011, irisY = this.gazeY ? -this.gazeY * 0.004 : 0;
    this.irisL.transform.setPosition(-0.082 + irisX, irisY, 0.2 + 0.405 * irisX);
    this.irisR.transform.setPosition(0.082 + irisX, irisY, 0.2 - 0.405 * irisX);
    const low = b.mode === 'play' && b.lowSince != null;
    const elapsedLow = low ? max(0, b.time - b.lowSince!) : 0;
    const pulsePhase = (elapsedLow / pulsePeriod) % 1;
    const throb = low ? sample(heartbeat, pulsePhase * 12) : 0;
    const recovery = b.mode === 'play' && !low && b.recoveredAt >= 0
      ? min(1, max(0, (b.time - b.recoveredAt) / 0.86)) : 1;
    const breatheOut = sample(exhale, recovery * 10);
    this.clasp.setEnabled(!low && recovery === 1);
    this.pulse.setEnabled(low);
    this.renewal.setEnabled(recovery < 1);
    if (recovery < 1) {
      const size = 1 + breatheOut * 0.26;
      this.renewal.transform.setScale(size, size, size);
      this.renewal.transform.setRotationDeg(0, 0, 72 * recovery);
    }
    if (low) {
      const size = 1 + 0.26 * throb;
      this.pulse.transform.setScale(size, size, size);
    }
    if (b.mode !== 'play') this.fatigue = 0;
    if (b.mode !== 'play') {
      this.unwinding = false;
      this.strideRoot.transform.setRotationDeg(0, 0, 0);
    }
    const readyPhase = b.readyAt == null ? 1 : min(1, max(0, (b.time - b.readyAt) / 0.76));
    const glyph = b.mode === 'choose' ? b.previewElement : -1;
    if (this.shownGlyph !== glyph) {
      if (this.shownGlyph >= 0) this.glyphs[this.shownGlyph].setEnabled(false);
      if (glyph >= 0) this.glyphs[glyph].setEnabled(true);
      this.shownGlyph = glyph;
    }
    this.astrolabe.setEnabled(b.mode === 'choose');
    if (!title) this.lastLook = 0;
    if (b.mode === 'choose') {
      this.shimmerAt = -1;
      this.chargeWings(b, 1, 0);
      this.draftPose(b, dt);
      return;
    }
    if (b.mode === 'won' || b.mode === 'lost') {
      this.chargeWings(b, 1, 0);
      this.finish(b, dt);
      return;
    }
    const arm = this.parts[5 + w];
    const phase = h.action < 0 ? 0 : min(1, max(0, 1 - h.remaining / h.duration));
    const roll = h.action === 4,
      attack = h.action >= 0 && !roll;
    const rollPhase = roll ? min(1, max(0, 1 - b.dash / dashTravelTime)) : 0;
    const tuck = sample(rollTuck, rollPhase * 10);
    const kneeFold = sample(rollKnee, rollPhase * 16);
    this.chargeWings(b, readyPhase, tuck);
    // A charge earned during a strike must not snap the free arm to the
    // middle of a gesture as the attack ends. Use only its remaining envelope.
    const ready = b.mode === 'play' && b.energy >= 100 && h.action < 0 && h.speed === 0 && h.flash <= 0
      ? sample(awaken, readyPhase * 10) * min(1, max(0, -h.remaining * 10)) : 0;
    const landing = b.landedAt >= 0 && b.mode === 'play' && !attack ? min(1, max(0, (b.time - b.landedAt) / 0.24)) : 1;
    const settleWeight = sample(settle, landing * 10);
    const swing = attack ? sample(reach, phase * 10) : 0;
    // Restrict the flourish to the selection screen. Never override battle input.
    const welcomeFrame = title ? min(16, (this.time % 8.4) * 16 / 2.9) : 16;
    const pick = title ? b.selectionAge : 1;
    const beat = sample(pickBeat, pick * 10);
    const nodPick = sample(nodBeat, pick * 10);
    const welcome = sample(greeting, welcomeFrame) * (1 - beat);
    const wave = sample(wristWave, welcomeFrame) * (1 - beat);
    const apex = h.action === 3 ? sample(salute, phase * 10) : 0;
    const special = h.action === 2 || h.action === 3;
    const accent = special ? sample(flourish, phase * 10) : 0;
    const anticipation = special ? sample(recoilLean, phase * 10) : 0;
    const reverse = h.action === 0 && b.combo === 1 ? -1 : 1;
    const cut = attack ? reverse * sample(sweep, phase * 10) : 0;
    const spin = w === 0 && (h.action === 2 || (h.action === 0 && b.combo === 2));
    const target = b.mode === 'play' && !roll ? h.speed : 0;
    this.locomotion += (target - this.locomotion) * (1 - Math.exp(-dt * (target ? 19 : 14)));
    const move = this.locomotion * (1 - tuck);
    const stepDt = this.lastRunTime < 0 || b.time < this.lastRunTime ? dt : b.time - this.lastRunTime;
    this.lastRunTime = b.mode === 'play' ? b.time : -1;
    this.gait = (this.gait + stepDt * gaitRate * min(1, move * 2)) % 16;
    const l = this.gait, r = (l + 8) % 16;
    const stride = (sample(shoulder, l) - 38) * move / 42;
    const breath = sin(this.time * 2.5);
    // Keep simulation yaw immediate. Only free-running presentation eases
    // through the shortest arc; attacks and dodge must match the event yaw.
    // A basic attack's input lock expires before the pose does. Hold the
    // release facing for the follow-through and blend it out during recovery.
    const followThrough = h.action === 0 && !spin;
    const movingCast = followThrough && move > 0.01;
    const aimDelta = b.releaseYaw - h.yaw;
    const unwind = min(1, max(0, (phase - 0.54) / 0.46));
    const aimWeight = !followThrough ? 0 : b.primaryHeld ? 1 : 1 - unwind * unwind * (3 - 2 * unwind);
    const facing = h.yaw + Math.atan2(sin(aimDelta), cos(aimDelta)) * aimWeight;
    const desired = title ? -24 + sin(this.time * 0.55) * 7 : facing * deg;
    const difference = (desired - (this.facing ?? desired)) / deg;
    const arc = Math.atan2(sin(difference), cos(difference)) * deg;
    const residual = !title && h.action < 0 && b.mode === 'play' && move > 0.01
      ? arc * Math.exp(-dt * 18) : 0;
    const turn = desired - residual;
    this.facing = turn;
    const corner = min(1, max(-1, residual / 82)) * move;
    // When the last attack ends, keep the legs on the travel line until
    // the visual heading has finished catching up.
    const relative = (movingCast || (this.unwinding && h.action < 0 && h.speed > 0))
      ? b.travelYaw - turn / deg : 0;
    this.unwinding = movingCast || (this.unwinding && h.action < 0 && h.speed > 0 && Math.abs(residual) > 0.5);
    const travelWeight = h.speed > 0 ? 1 : move;
    // A backwards step reverses both horizontal components. For example,
    // travel at +135° needs a -45° hip axis, not +45° with a reversed stride.
    // Transfer the intermediate angles through lateral leg swing rather than
    // snapping the pelvis by 180° at the front/back boundary.
    const sideAngle = Math.atan2(sin(relative), Math.abs(cos(relative))) * deg;
    const rear = min(1, max(0, -cos(relative) * Math.SQRT2));
    const backpedal = rear * rear * (3 - 2 * rear);
    const strideYaw = sideAngle * (1 - 2 * backpedal) * travelWeight;
    const footAxis = relative - strideYaw / deg;
    this.strideRoot.transform.setRotationDeg(0, strideYaw, 0);
    root.transform.setPosition(h.x, 0, h.z);
    root.transform.setRotationDeg(0, turn, 0);
    const pitch = roll && rollPhase < 1 ? sample(somersault, rollPhase * 10) * 2 * PI : 0;
    const combo = w === 0 && h.action === 0;
    const entering = b.mode === 'play' && b.arrivalAt >= 0 && b.time - b.arrivalAt < 0.65;
    const entryPhase = entering ? max(0, (b.time - b.arrivalAt) / 0.65) : 1;
    const fall = max(0, 1 - entryPhase / 0.2);
    const compression = entering ? max(0, 88 - sample(arrivalHeight, max(0, entryPhase - 0.2) * 20)) / 44 : 0;
    const spreadArms = entering ? sample(unfurl, entryPhase * 10) : 0;
    const stopping = b.mode === 'play' && b.brakeAt >= 0 && b.time - b.brakeAt < 0.38
      && h.action < 0 && h.speed === 0;
    const brake = stopping ? min(1, max(0, (b.time - b.brakeAt) / 0.38)) : 1;
    const load = sample(brakeLoad, brake * 10);
    const weight = combo ? sample(advance, phase * 10) * (1 - move) : 0;
    const forward = weight * (spin ? 0 : reverse > 0 ? 0.094 : 0.058) + 0.084 * load;
    const drop = weight * (0.024 + max(0, 78 - sample(pelvis, phase * 16)) * 0.0018) + 0.135 * compression + 0.066 * load;
    // Solve the planted two-link stance in the sagittal plane. The ankle
    // cancels the shin pitch so a knee bend doesn't drive the toe into the floor.
    const height = 0.79 - drop;
    const flex = drop > 0 ? Math.acos(min(1, (height * height + forward * forward - 0.3121) / 0.312)) : 0;
    const crouch = deg * (Math.atan2(forward, height) - Math.atan2(0.39 * sin(flex), 0.4 + 0.39 * cos(flex)));
    const stance = movingCast ? 0 : combo ? move : 1;
    const sprint = move * move;
    const jog = move - sprint;
    let hipL = sample(thigh, l) * 0.48 * jog + sample(sprintHip, l) * 0.59 * sprint - 48 * tuck - 14 * swing * stance + crouch;
    let hipR = sample(thigh, r) * 0.48 * jog + sample(sprintHip, r) * 0.59 * sprint - 54 * tuck + 8 * swing * stance + crouch;
    const bendL = sample(knee, l) * 0.63 * jog + sample(sprintKnee, l) * 0.66 * sprint + (68 + 0.31 * kneeFold) * tuck + 18 * swing * stance + deg * flex;
    const bendR = sample(knee, r) * 0.63 * jog + sample(sprintKnee, r) * 0.66 * sprint + (76 + 0.25 * kneeFold) * tuck + 6 * swing * stance + deg * flex;
    const planting = (!attack || movingCast) && !roll && h.speed > 0 && !entering
      ? max(0, min(1, (move - 0.65) / 0.3)) * max(0, 1 - Math.abs(corner) * 3) : 0;
    hipL = plantHip(l, hipL, bendL, planting);
    hipR = plantHip(r, hipR, bendR, planting);
    const splay = 3 + 6 * swing * stance;
    let rollL = -splay, rollR = splay;
    if (backpedal > 0) {
      const along = cos(footAxis), across = sin(footAxis);
      const zL = 0.39 * sin(bendL / deg), yL = 0.4 + 0.39 * cos(bendL / deg);
      const zR = 0.39 * sin(bendR / deg), yR = 0.4 + 0.39 * cos(bendR / deg);
      const reachL = yL * sin(hipL / deg) + zL * cos(hipL / deg);
      const reachR = yR * sin(hipR / deg) + zR * cos(hipR / deg);
      hipL = deg * (Math.asin(reachL * along / Math.hypot(yL, zL)) - Math.atan2(zL, yL));
      hipR = deg * (Math.asin(reachR * along / Math.hypot(yR, zR)) - Math.atan2(zR, yR));
      // Limit cross-over at intermediate angles to keep the knees apart.
      rollL += min(5, max(-19, -reachL * across * 78));
      rollR += min(19, max(-5, -reachR * across * 78));
    }
    const toeWeight = 1 - 0.78 * backpedal;
    const footL = sample(footPitch, l) * move * toeWeight + 15 * fall * fall;
    const footR = sample(footPitch, r) * move * toeWeight + 9 * fall * fall;
    const depthL = soleDepth(hipL, bendL, footL), depthR = soleDepth(hipR, bendR, footR);
    const support = max(depthL, depthR);
    if (planting > 0.75 && h.flash <= 0 && stepDt > 0 && Math.abs(sin(footAxis)) < 0.15) {
      const side = l < 8 ? 0 : 1;
      const sincePlant = (l % 8) / gaitRate;
      if (l % 8 <= 2.5 && (side ? depthR : depthL) >= support - 0.002) {
        const hip = side ? hipR : hipL, knee = side ? bendR : bendL;
        const offset = soleCenter - 0.4 * sin(hip / deg) - 0.39 * sin((hip + knee) / deg);
        this.stampFoot(b, side, turn + strideYaw, offset, sincePlant);
      } else if (!movingCast && sincePlant < stepDt && sincePlant < 0.12 && h.speed === 1) {
        // A slow frame may skip the entire stance. Stamp the crossed contact,
        // not the airborne shoe, and start part-way through the fade.
        this.stampFoot(b, side, turn, touchdown + soleCenter - runSpeed * sincePlant, sincePlant);
      }
    }
    // The toe can still be below the floor as the gait fades out. Retain
    // positive clearance through the last frame, but ease out downward shifts.
    const clearance = support - 0.898 + drop;
    const gaitWeight = min(1, move * 4);
    const correction = !attack && !roll && clearance > 0 ? clearance : clearance * gaitWeight;
    // Cut the running flight phase on touchdown, including the last few
    // centimetres of negative support correction as the stride fades.
    const plantWeight = stopping ? min(1, brake * 0.38 / 0.05) : 0;
    const runningLift = correction + sample(flight, l % 8) * move * gaitWeight;
    const lift = (runningLift + (clearance - runningLift) * plantWeight) * (1 - tuck);
    rig.transform.setPosition(0, lift - drop + 0.9 * (1 - cos(pitch)) + 0.25 * tuck + 0.32 * fall * fall,
      forward - 0.9 * sin(pitch));
    rig.transform.setRotationDeg(deg * pitch, spin ? -360 * sample(turnThrough, phase * 10) : 0, 0);
    // Rotate the whole upper-body hierarchy about the hips, not the floor.
    const elapsed = b.time - b.impactAt;
    const reacting = b.impactAt >= 0 && elapsed >= 0 && elapsed < 1 / 3;
    const hitPhase = reacting ? elapsed * 3 : 1;
    const brace = sample(guard, hitPhase * 10) * (1 - tuck);
    const jolt = sample(recoil, hitPhase * 10) * (1 - tuck);
    const sideHit = reacting ? sin(b.impactYaw - turn / deg) : 0;
    const frontHit = reacting ? cos(b.impactYaw - turn / deg) : 0;
    const atRest = !attack && !roll && !reacting && !entering && !stopping && !h.speed;
    const resting = low && atRest;
    const targetRest = resting ? 1 - ready : 0;
    const free = atRest ? (1 - ready) * (1 - move) : 0;
    const ease = breatheOut * free;
    const openHand = sample(releaseHand, recovery * 10) * free;
    this.fatigue += (targetRest - this.fatigue) * (1 - Math.exp(-dt * (resting ? 8 : recovery < 1 && atRest ? 9 : 20)));
    if (this.fatigue < 0.001) this.fatigue = 0;
    const guardChest = this.fatigue * (1 - swing) * (1 - tuck) * (1 - brace) * (1 - move);
    const inhale = sample(chestPitch, pulsePhase * 16);
    const lean = guardChest * (13 + 2.2 * inhale) + move * 10 + 6 * swing + 20 * tuck - frontHit * jolt * 17 + breath * 0.7
      + anticipation * (h.action === 3 ? 16 : 12) + 9 * settleWeight + 19 * compression - 5 * fall
      + 12 * sample(brakeLean, brake * 10) - ease * (5 + sample(chestPitch, (recovery * 16) % 16));
    const twist = (w === 0 ? cut * 30 : 12 * swing) - stride * 6 - sideHit * jolt * 11 + 9 * welcome
      + 0.23 * strideYaw
      + (w === 1 ? -24 : w === 2 ? 17 : 6) * beat;
    const bank = sideHit * jolt * 16 - corner * 13 + 3 * welcome - 5 * apex + (w === 2 ? 7 : -3) * nodPick
      - 5 * sin(relative) * swing;
    torso.transform.setRotationDeg(lean, twist, bank);
    // XYZ rotation: subtract the rotated hip offset so side hits don't dislocate the waist.
    const sx = sin(lean / deg), cx = cos(lean / deg), sz = sin(bank / deg), cz = cos(bank / deg);
    const cross = sin(twist / deg) * sz;
    torso.transform.setPosition(0.9 * cos(twist / deg) * sz,
      0.9 * (1 - cx * cz + sx * cross) + 0.006 * breath, -0.9 * (sx * cz + cx * cross));
    const rest = (1 - move) * (1 - swing) * (1 - tuck);
    const idle = (sample(idleArm, (this.time * 6.4) % 16) - 11) * rest;
    const nod = (sample(neckRecovery, hitPhase * 16) - 16) * 0.43 * brace;
    const glance = title ? b.glanceAge : 1;
    const smile = sample(acknowledge, glance * 10);
    head.transform.setRotationDeg(-lean * 0.64 + 16 * tuck + idle * 0.42 + nod + (w === 0 ? 15 : -6) * nodPick
      + this.lookPitch - sample(glancePitch, glance * 16) + guardChest * (10 + 1.6 * inhale) - 9 * ease,
      -twist * 0.64 + (title ? 12 + 4 * sin(this.time * 1.3) : 0) + sideHit * brace * 12 + 22 * corner + this.lookYaw,
      3 * stride + 1.5 * breath + 0.4 * bank - 10 * welcome + 0.09 * wave + 5 * smile);
    // Two blinks with unequal spacing. Pin the lashes to the centre of the eye.
    const clock = this.time % 6.7;
    const blink = min(Math.abs(clock - 1.82), Math.abs(clock - 4.64));
    const open = min(1 - 0.89 * ease, max(0.03, (blink - 0.025) * 12));
    eyes.transform.setScale(1, max(0.03, open * (1 - 0.96 * brace - 0.18 * swing - 0.24 * guardChest)), 1);
    // Pass through a narrow lip line before switching curvature. A continuous
    // roll would turn the mouth vertical halfway through the reaction.
    const lipCurve = 1 - 3.9 * brace - guardChest * (2.5 + 0.55 * throb);
    mouth.transform.setRotationDeg(0, 0, lipCurve < 0 ? 180 : 0);
    mouth.transform.setScale(1 - 0.16 * brace + 0.13 * welcome + 0.14 * smile,
      max(0.16, Math.abs(lipCurve)) + 0.32 * swing + welcome * (0.62 + 0.35 * sin(this.time * 9)) + 0.68 * smile, 1);
    const heading = turn + twist * 0.36;
    const delta = (heading - (this.heading ?? heading)) / deg;
    this.heading = heading;
    const drag = min(24, max(-24, Math.atan2(sin(delta), cos(delta)) * 3 / max(dt, 0.001)));
    const flutterBow = this.bowRoll.step(-0.27 * drag - 0.35 * bank - 2 * stride, dt);
    const liftBow = this.bowLift.step(2 * move + 5 * swing + 4 * brace + 7 * tuck + 3 * beat + 6 * compression, dt);
    bowknot.transform.setRotationDeg(-max(0, liftBow), 0, flutterBow);
    const swingNeck = sample(neckRoll, l) * move;
    const rise = this.hairLift.step(4 + 22 * move + 13 * swing + 21 * tuck + 3 * breath + 28 * compression, dt);
    const side = this.hairSide.step(drag + 8 * stride + 7 * cut + 4 * sin(this.time * 2), dt);
    const flutter = this.ribbonSide.step(side + 6 * stride + 4 * breath, dt);
    ponytail.transform.setRotationDeg(rise, -side * 0.45, side);
    // Measure the smoothed pose, not the number of pointer events delivered.
    const gazeTurn = title ? (this.lookYaw - this.lastLook) / max(0.001, dt * 160) : 0;
    this.lastLook = title ? this.lookYaw : 0;
    const trigger = title ? gazeTurn : Math.abs(corner) > 0.45 ? corner
      : (roll && phase < 0.3) || (stopping && brake < 0.2) ? 1 : 0;
    this.looseHair(dt, rise, side, swingNeck + 9 * load + 5 * cut + 6 * breath, trigger);
    ribbons.transform.setRotationDeg(rise * 1.24 + 4 * sin(this.time * 5), -flutter, flutter * 0.75);
    left.transform.setRotationDeg(hipL, 0, rollL);
    right.transform.setRotationDeg(hipR, 0, rollR);
    shinL.transform.setRotationDeg(bendL, 0, 0);
    shinR.transform.setRotationDeg(bendR, 0, 0);
    const plant = 1 - tuck;
    shoeL.transform.setRotationDeg((footL - hipL - bendL) * plant, -4, -rollL * plant);
    shoeR.transform.setRotationDeg((footR - hipR - bendR) * plant, 4, -rollR * plant);
    // Lining tracks both thighs. Only the plaid shell lags and fans out.
    // During a two-foot landing the pleats open around both knees instead
    // of rotating the entire hem through the full thigh angle.
    const fold = (hipL + hipR) * 0.5 * (1 - 0.64 * compression) * (1 - 0.68 * backpedal);
    const spread = 1 + Math.abs(hipL - hipR) * 0.003 + 0.16 * compression + 0.14 * backpedal;
    // Derive swing from the retargeted hip angles, not an unrelated idle timer.
    const legSwing = min(1, max(-1, (hipL - hipR) / 52));
    this.drape(dt, legSwing, corner, move, compression + load + 0.6 * swing);
    const lag = this.hemTwist.step(0.42 * drag + twist * 0.34 + (spin ? 19 * swing : 0), dt);
    const flare = this.hemFlare.step((spin ? 0.22 : 0.055) * swing + 0.035 * move, dt);
    lining.transform.setRotationDeg(fold, twist * 0.16, stride);
    lining.transform.setScale(1 + 0.085 * swing, 1, spread);
    skirt.transform.setRotationDeg(fold, twist * 0.23 + lag, stride * 2);
    skirt.transform.setScale(1 + 0.09 * swing + flare, 1, spread + flare);
    const casting = w === 2 && attack ? sample(release, phase * 10) : 0;
    const freeArm = 4 + idle + stride * 31 - 32 * tuck - (w === 1 ? 58 : 19) * swing - 38 * brace;
    const normalArm = freeArm * (1 - casting - ready) + load * (sample(walkShoulder, brake * 16) - 21)
      + sample(castArm, phase * 16) * 0.78 * casting
      + sample(torch, readyPhase * 16) * ready;
    const raised = sample(enter, min(1, phase / 0.32) * 16) - (h.action === 3 ? 28 : 6);
    const greetPitch = -137 + (sample(talking, welcomeFrame) + 11) * 0.31;
    const landingBend = (sample(landElbow, landing * 16) - 32) * (1 - landing);
    const runWeight = sprint * (1 - swing);
    const foldArm = (sample(rollElbow, rollPhase * 16) - 40) * tuck;
    const leftBend = (sample(sprintElbow, l) - 40) * runWeight + 0.61 * foldArm
      + 0.8 * landingBend + 24 * brace + 15 * welcome + 11 * beat - 18 * accent + 16 * compression + 21 * ready;
    const rightBend = (sample(sprintElbow, r) - 67) * runWeight + 0.24 * foldArm
      + 0.6 * landingBend + 9 * brace - 12 * swing;
    forearm.transform.setRotationDeg(-leftBend - 83 * guardChest - 32 * openHand, 0, 0);
    arm.transform.setRotationDeg(-rightBend, 0, 0);
    const offer = sample(present, pick * 16) - 18;
    sleeve.transform.setRotationDeg(normalArm + (raised - normalArm) * accent + (greetPitch - normalArm) * welcome - 21 * apex
      + offer * (w === 1 ? 0.76 : 0.5) * (1 - welcome) + 0.52 * leftBend,
      -cut * 21 + 18 * casting + 26 * brace - 15 * accent + 14 * welcome + (w === 0 ? 30 : -12) * beat + 51 * guardChest,
      -7 - 22 * swing + 8 * brace - 19 * accent - 14 * welcome + 0.27 * wave + 16 * apex - 16 * beat - 42 * spreadArms + 14 * guardChest - 21 * openHand);
    // Counter-rotate the lifted sleeve so the palm faces the viewer.
    // Follow the presenting forearm instead of letting the palm hang vertically.
    hand.transform.setRotationDeg(12 + 0.8 * idle - 8 * stride - 26 * casting - 31 * brace - 21 * accent - 67 * welcome
      - (w === 2 ? 49 : 34) * beat - 27 * ready,
      54 + 10 * cut + 18 * casting - 16 * brace - 16 * welcome - 43 * beat - 55 * guardChest - 48 * openHand,
      -9 + 14 * swing + 16 * brace + 16 * welcome + wave + 20 * apex - 6 * nodPick);
    const carry = 7 + breath * 1.6 - stride * 18 * (1 - swing) - 26 * tuck - idle * 0.5 + 12 * jolt
      + 0.68 * rightBend - 18 * spreadArms;
    if (w === 0) rightShoulder.transform.setRotationDeg(carry - 48 * swing - 13 * beat, cut * 78, 8 + 48 * swing + 17 * beat);
    if (w === 1) rightShoulder.transform.setRotationDeg(carry - 24 - 38 * swing - 18 * beat, 7 * cut, -12 + 23 * swing + 23 * beat);
    // Open the resting arm away from the face; converge on the same cast pose at release.
    if (w === 2) rightShoulder.transform.setRotationDeg(carry - 15 - 42 * swing - 19 * cut - 11 * beat,
      28 * (1 - swing) - 33 * swing, 26 * swing + 12 * beat);
    const trail = this.sashLift.step(26 * move + 14 * swing + 11 * tuck + 5 * load, dt);
    const drift = this.sashSwing.step(0.47 * drag + 6 * stride + 7 * cut - 0.08 * strideYaw, dt);
    const opening = max(0, fold) + 18 * (spread - 1);
    this.sashL.transform.setRotationDeg(opening + max(0, trail + 3 * stride), -drift, drift - 3 * swing);
    this.sashR.transform.setRotationDeg(opening + max(0, trail - 3 * stride), -drift, drift + 3 * swing);
    const charged = title || h.action === 3;
    seal.setEnabled(charged);
    if (charged) {
      const size = title ? 0.72 : 0.29;
      seal.transform.setScale(size, size, size);
      seal.transform.setPosition(0, title ? 1.58 : 2.58 + 0.09 * sin(this.time * 4), title ? -0.66 : 0);
      seal.transform.setRotationDeg(title ? -20 : -54, 0, 6 * sin(this.time) + 13 * nodPick);
    }
  }
  update(b: Battle, dt: number) {
    if (b.mode === 'pause') return;
    this.time += dt;
    this.hero(b, dt);
    if (b.mode !== 'play' && b.mode !== 'title') {
      this.shimmerAt = -1;
      this.looseHair(dt, this.hairLift.angle, this.hairSide.angle, 0);
    }
    this.updateFootprints(b);
    this.afterimages(b);
    if (b.mode === 'won' || b.mode === 'lost') {
      for (const [foe, model] of this.active) {
        model.setEnabled(false);
        this.free[foe.kind].push(model);
      }
      this.active.clear();
      for (const missile of this.missiles.values()) missile.handle.dispose();
      this.missiles.clear();
      return;
    }
    this.living.clear();
    for (const f of b.foes) this.living.add(f);
    for (const [f, model] of this.active)
      if (!this.living.has(f)) {
        model.setEnabled(false);
        this.free[f.kind].push(model);
        this.active.delete(f);
      }
    for (const f of b.foes) {
      let model = this.active.get(f);
      if (!model) {
        model = this.free[f.kind].pop();
        if (!model) continue;
        this.active.set(f, model);
        model.setEnabled(true);
      }
      const t = this.time * 10 + f.kind,
        phase = max(0, min(1, 1 - f.remaining / f.duration));
      const swing = f.action === 1 ? sin(PI * phase) : 0,
        prep = f.action === 0 ? phase : 0;
      const hover = f.kind === 6 || f.kind === 13 || f.kind === 12;
      const rise = hover ? 0.15 + 0.12 * sin(t * 0.42) : f.speed * 0.085 * Math.abs(sin(t));
      const lean = f.freeze > 0 ? 0 : 6 * f.speed + 27 * swing - 13 * prep - 15 * f.flash;
      const yaw = f.yaw * deg + (f.kind === 10 ? 125 : 23) * swing - 16 * prep;
      model.transform.setPosition(
        f.x + sin(f.yaw) * swing * 0.33,
        rise + 0.05 * f.flash,
        f.z + cos(f.yaw) * swing * 0.33,
      );
      model.transform.setRotationDeg(lean * cos(f.yaw), yaw, -lean * sin(f.yaw) + sin(t) * f.speed * 4);
      const squish = 1 - 0.09 * prep + 0.075 * swing;
      model.transform.setScale(1 / squish, squish, 1 / squish);
    }
    this.seen.clear();
    for (const shot of b.shots) {
      this.seen.add(shot);
      let missile = this.missiles.get(shot);
      if (!missile || missile.slot !== shot.slot) {
        missile?.handle.dispose();
        const color = shot.slot < 0 ? 0xff1847 : b.color(shot.slot);
        const handle = this.world.vfx.spawn('vfx/Eclipse/missile.dvfx.json', {
          position: [shot.x, 0.92, shot.z],
          rotationDeg: [0, shot.yaw * deg, 0],
          scale: shot.slot < 0 ? 1.65 : 1.25,
          loop: true,
          autoDestroy: false,
          params: { accentColor: '#' + color.toString(16).padStart(6, '0') },
        });
        missile = { handle, slot: shot.slot };
        this.missiles.set(shot, missile);
      } else missile.handle.setPosition(shot.x, 0.92, shot.z);
    }
    for (const [shot, m] of this.missiles)
      if (!this.seen.has(shot)) {
        m.handle.dispose();
        this.missiles.delete(shot);
      }
  }
  dispose() {
    for (const m of this.missiles.values()) m.handle.dispose();
    this.missiles.clear();
  }
}

export default defineScript({
  displayName: '蚀夜 · 月卫动作与敌群',
  state: () => ({ rig: null as EclipseRig | null }),
  onStart({ world, entity, state }) {
    const rig = (state.rig = new EclipseRig(world));
    entity.on<{ battle: Battle; dt: number }>('frame', ({ battle, dt }) => rig.update(battle, dt));
  },
  onDestroy({ state }) {
    state.rig?.dispose();
  },
});
