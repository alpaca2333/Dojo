import * as T from 'three';
import type { Actor } from '../combat';
import { arm, cuirass, leg } from './armor';
import { mask } from './mask';
import { relics } from './relics';
import { silk } from './silk';
import { PI, cos, finish, joint, sin, tau } from './sculpt';

const { min, max, acos, atan2, hypot } = Math;
const clamp = (v: number) => min(1, max(0, v));
function ease(q: number) {
  const x = clamp(q);
  return x * x * (3 - 2 * x);
}
const mix = (x: number, y: number, t: number) => x + (y - x) * t;

export function createHero() {
  const root = new T.Group(),
    material = finish();
  const pivot = joint(root),
    hips = joint(pivot),
    spine = joint(hips, 0, 0.109),
    head = joint(spine, 0, 0.54, 0.021);
  cuirass(hips, spine, material);
  const tail = mask(head, material),
    ribbons = silk(spine, material);
  const legs = [leg(hips, -1, material), leg(hips, 1, material)];
  const right = arm(spine, -1, material),
    arms = [right, arm(spine, 1, material)];
  const { grip, blade, thunder, orbit, wheel } = relics(right.hand, material);
  const rotation = new T.Quaternion(),
    angles = new T.Euler(0, 0, 0, 'YXZ');

  function update(a: Actor, dash: number) {
    const t = a.time,
      phase = t * 14.3,
      step = sin(phase),
      rest = sin(t * 2.62);
    const dodge = sin(PI * clamp(dash / 0.157)) ** 0.65,
      run = clamp(a.move) * (1 - dodge);
    const p = clamp(a.attack),
      release = ease((p - 0.098) / 0.502),
      strike = ease(p / 0.129) * (1 - ease((p - 0.586) / 0.414)) * (1 - dodge);
    const sword = a.weapon === 0,
      gun = a.weapon === 1,
      casting = a.weapon === 2,
      reverse = a.combo === 1,
      finisher = a.combo === 2;
    const cut = sword ? strike : 0,
      cast = casting ? strike : 0,
      fire = gun ? strike : 0;
    const recoil = fire * (1 - release) * (a.combo === 5 ? 1.32 : 1);
    const sweep = (reverse ? -1 : 1) * (2 * release - 1),
      spin = sword && finisher ? ease((p - 0.045) / 0.856) * tau : 0;
    const advance = 0.12 * strike + 0.19 * dodge;
    const lean =
      0.084 + 0.29 * run + 0.87 * dodge + 0.17 * cut + 0.09 * cast - 0.18 * recoil + 0.016 * rest;
    const yaw =
      mix(-0.24 + 0.143 * step * run, finisher ? 0.28 : 0.81 * sweep, cut) +
      0.49 * fire +
      0.63 * cast -
      0.265 * dodge;
    const height =
      0.947 + 0.005 * rest + run * (-0.057 + 0.042 * cos(phase * 2)) - 0.21 * dodge - 0.108 * strike;
    pivot.rotation.y = spin;
    hips.position.set(0.033 * run * step - 0.047 * dodge, height, advance);
    spine.rotation.set(lean, yaw, 0.044 * run * step + 0.24 * dodge + 0.111 * cut * sweep, 'YXZ');
    head.rotation.set(
      -0.64 * lean + 0.018 * sin(3.3 * t) + 0.043 * run * cos(phase * 2),
      -0.73 * yaw + 0.049 * sin(t * 1.63),
      -0.044 - 0.095 * cut * sweep,
    );
    tail.rotation.set(
      0.11 * sin(t * 3.6) + 0.33 * run + 0.39 * dodge - 0.17 * lean,
      0.152 * sin(t * 2.4) - 0.26 * step * run - 0.4 * cut * sweep,
      0.08 * cos(t * 3.1),
    );
    ribbons(t, run + dodge + 0.37 * strike, lean, yaw);

    // Project travel onto the torso axes so strafing and backpedalling keep the aimed upper body.
    const forward = cos(a.strideAngle - a.angle), lateral = -sin(a.strideAngle - a.angle);
    // Solve hip, knee and ankle against a lifted recovery arc on the return step.
    for (const { s, thigh, shin, foot, flap } of legs) {
      const z =
        s * (0.136 * (1 - run) + step * 0.408 * run * forward + 0.178 * strike + 0.29 * dodge) - advance * 0.38;
      const lift = run * max(0, s * cos(phase)) ** 1.55 * 0.231 + (s < 0 ? 0.182 * dodge : 0);
      const spread = 0.109 - 0.053 * run + 0.077 * strike + 0.088 * dodge + 0.225 * lateral * step * run;
      const length = hypot(height - 0.111 - lift, spread, z);
      const bend = acos(clamp(length / 0.862)),
        pitch = -atan2(z, height - 0.111 - lift);
      thigh.rotation.set(pitch - bend, 0, s * atan2(spread, height - 0.111 - lift), 'ZXY');
      shin.rotation.x = 2 * bend;
      foot.rotation.set(-pitch - bend + lift * 2.53, s * (0.15 + 0.114 * (1 - run)), -thigh.rotation.z);
      flap.rotation.set(
        0.097 + 0.224 * run + 0.56 * dodge + 0.53 * pitch + 0.058 * sin(t * 3.4 + s) + 0.196 * cut * s,
        0.047 * s + 0.112 * step * run,
        s * (0.178 + 0.077 * run + 0.244 * strike + 0.23 * dodge),
      );
    }

    for (const { s, upper, elbow, hand, pauldron } of arms) {
      const armed = s < 0;
      let swing = 0.13 + 0.21 * run + 0.83 * step * run * s + 0.05 * sin(2.62 * t + s);
      let spread = 0.293 + 0.104 * run,
        bend = 0.57 + 0.73 * run,
        turn = 0;
      if (armed) {
        swing = 0.139 + 0.37 * run + 0.37 * step * run + 0.044 * rest;
        bend = 0.634 + 0.13 * run;
        if (sword) {
          swing = mix(swing, -1.19 - (reverse ? release : 1 - release) * 0.545, cut);
          spread += cut * (0.046 - 0.36 * sweep);
          turn = cut * (finisher ? -0.41 : 0.493 * sweep);
          bend = mix(bend, 0.244 + 0.298 * Math.abs(sweep), cut);
        } else if (gun) {
          swing = mix(-0.43 + 0.19 * run, -1.314 + 0.31 * recoil, fire);
          turn = 0.177 + 0.081 * fire;
          spread = 0.134;
          bend = mix(0.947, 0.313 + 0.45 * recoil, fire);
        } else {
          swing = mix(-0.128, -1.242, cast);
          spread = 0.48 - 0.41 * cast;
          turn = 0.11 + 0.216 * cast;
          bend = mix(1.37, 0.244, cast);
        }
      } else {
        swing = mix(swing, 0.757 - 0.46 * sweep, cut);
        swing = mix(swing, gun ? -0.854 : 0.515, fire + cast);
        spread += 0.602 * cut + 0.598 * cast - 0.44 * fire;
        turn = -0.327 * fire - 0.451 * cast;
        bend = mix(bend, gun ? 1.037 : 0.396, strike);
      }
      swing = mix(swing, armed ? 0.33 : -1.26, dodge);
      bend = mix(bend, armed ? 0.243 : 1.112, dodge);
      upper.rotation.set(swing, turn, s * spread, 'YZX');
      elbow.rotation.set(-bend, -s * 0.099, 0);
      hand.rotation.x = 0.103 + 0.017 * rest - 0.213 * recoil;
      pauldron.rotation.set(
        0.26 * swing,
        0.37 * turn,
        s * (0.41 * spread + 0.249 * strike + 0.083 * run),
      );
    }
    // Cancel the upstream joint rotations in actor space, never the host's facing.
    rotation
      .copy(spine.quaternion)
      .multiply(right.upper.quaternion)
      .multiply(right.elbow.quaternion)
      .multiply(right.hand.quaternion)
      .invert();
    let pitch = 0.566 + 0.052 * rest - 0.063 * run,
      heading = -1.09 - 0.81 * run,
      roll = -0.32;
    if (sword) {
      pitch = mix(pitch, finisher ? 0.08 : sweep * 0.48, cut) - 0.57 * dodge;
      heading = mix(heading, finisher ? -0.39 : 1.733 * sweep, cut) - 1.34 * dodge;
      roll += cut * (reverse ? 1.7 : -1.1);
    } else if (gun) {
      pitch = 0.412 * (1 - fire) - 0.43 * recoil + 0.37 * dodge;
      heading = -0.397 * (1 - fire) - 0.837 * dodge;
      roll = -0.136 * (1 - fire);
    } else {
      pitch = -0.294 * (1 - cast) + 0.168 * sin(3.9 * t) * (1 - cast);
      heading = -0.593 * (1 - cast);
      roll = 0.16;
    }
    grip.quaternion.copy(rotation).multiply(rotation.setFromEuler(angles.set(pitch, heading, roll)));
    blade.visible = sword;
    thunder.visible = gun;
    orbit.visible = casting;
    wheel.position.set(-0.132 * (1 - cast), 0.213 + 0.063 * sin(t * 3), 0.252 + 0.319 * cast);
    wheel.rotation.set(
      0.28 * cos(t * 1.9) * (1 - cast),
      0.249 * sin(t * 2.1),
      t * 2.35 + release * tau,
    );
    wheel.scale.setScalar(0.91 + 0.29 * cast);
  }
  return { root, update };
}
