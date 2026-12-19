// ember-striker v3 candidate (LOCAL ONLY, not uploaded) — based on v2.
// Changes vs v2: (1) objective assignment with diminishing returns + centre cap 2
// (v2 sent all 4 hulls to centre and conceded both flanks), centre discounted
// before it opens; (2) sole holder/contester never leaves the objective radius
// to chase/kite; (3) direct fire only with own LOS (seenBy) so MBT ammo is not
// wasted into buildings/ridges; (4) missile lock handling fixed (gun.mode is
// "direct" with lockTicks in the sim, v2's mode==="lock" branch was dead);
// (5) navigation: strict 4-connected BFS path following + local fan avoidance
// (v2 cut building corners diagonally and wedged on city walls for whole
// games); (6) longer preferred ranges (MBT 24 / scout 15), artillery/missile/
// drone target priority, halt-to-shoot only for MBTs; (7) hunt mode only when
// the points lead is mathematically safe against APC-doubled scoring.
// Strategy: precompute BFS distance fields to every objective in hello(),
// assign hulls by capture value/speed, focus fire with target leading,
// fight from a preferred range band, dodge indirect fire, never waste
// orders the engine would refuse.
const FP = 65536;
const FULL = 4096;

let R = null, MAP = null, SIDE = 0, OBJS = [], FIELDS = [], SPAWN = null, ESPAWN = null;
let memory = new Map(); // enemy id -> {x,y,vx,vy,tick,kind,hpFrac}
let unitState = new Map(); // unit id -> {stuckUntil, turnDir, goalIdx, reassignAt}
let lastTick = -1;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] || 0) > 0;
}

// BFS distance (in tiles) from a goal point over passable tiles.
function makeField(gx, gy) {
  const W = MAP.width, H = MAP.height;
  const field = new Int32Array(W * H).fill(-1);
  const queue = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const seed = (tx, ty) => {
    if (passableTile(tx, ty) && field[ty * W + tx] < 0) { field[ty * W + tx] = 0; queue[qt++] = ty * W + tx; }
  };
  const cx = Math.floor(gx / FP), cy = Math.floor(gy / FP);
  for (let r = 0; r <= 6 && qt === 0; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) seed(cx + dx, cy + dy);
  while (qh < qt) {
    const cur = queue[qh++];
    const x = cur % W, y = (cur / W) | 0, d = field[cur] + 1;
    if (x > 0 && field[cur - 1] < 0 && passableTile(x - 1, y)) { field[cur - 1] = d; queue[qt++] = cur - 1; }
    if (x < W - 1 && field[cur + 1] < 0 && passableTile(x + 1, y)) { field[cur + 1] = d; queue[qt++] = cur + 1; }
    if (y > 0 && field[cur - W] < 0 && passableTile(x, y - 1)) { field[cur - W] = d; queue[qt++] = cur - W; }
    if (y < H - 1 && field[cur + W] < 0 && passableTile(x, y + 1)) { field[cur + W] = d; queue[qt++] = cur + W; }
  }
  return field;
}

// Waypoint: follow the BFS path tile by tile (4-connected, so we never cut a
// building corner diagonally), then shortcut to the furthest path tile we can
// drive to in a straight line with hull clearance.
function driveClear(x1, y1, x2, y2) {
  const d = dist(x1, y1, x2, y2), steps = Math.max(1, Math.ceil(d / (FP * 0.4)));
  for (let i = 1; i <= steps; i++) {
    const x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps;
    if (!passableTile(Math.floor(x / FP), Math.floor(y / FP))) return false;
  }
  return true;
}
function fieldWaypoint(field, x, y, goalX, goalY) {
  const W = MAP.width;
  let tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, MAP.height - 1);
  if (field[ty * W + tx] < 0) return [goalX, goalY];
  const path = [];
  for (let step = 0; step < 10; step++) {
    const d = field[ty * W + tx];
    if (d <= 0) break;
    let bx = tx, by = ty, bd = d;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= MAP.height) continue;
      const nd = field[ny * W + nx];
      if (nd >= 0 && nd < bd) { bd = nd; bx = nx; by = ny; }
    }
    if (bx === tx && by === ty) break;
    tx = bx; ty = by;
    path.push([tx * FP + FP / 2, ty * FP + FP / 2]);
  }
  if (!path.length) return [goalX, goalY];
  // furthest reachable path tile wins; always at least the next tile
  let wp = path[0];
  for (const p of path) if (driveClear(x, y, p[0], p[1])) wp = p;
  return wp;
}

function fieldDist(field, x, y) {
  const tx = clamp(Math.floor(x / FP), 0, MAP.width - 1), ty = clamp(Math.floor(y / FP), 0, MAP.height - 1);
  const d = field[ty * MAP.width + tx];
  return d < 0 ? 999 : d;
}

// Segment-point distance (tiles), for friendly-fire lane checks.
function laneClear(x1, y1, x2, y2, friends, selfId) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return true;
  for (const f of friends) {
    if (!f.alive || f.id === selfId || f.kind === "drone") continue;
    let t = ((f.x - x1) * dx + (f.y - y1) * dy) / len2;
    if (t < 0.05 || t > 0.98) continue;
    const px = x1 + t * dx - f.x, py = y1 + t * dy - f.y;
    if (px * px + py * py < (1.1 * FP) * (1.1 * FP)) return false;
  }
  return true;
}

const DRAFT = ["mbt", "mbt", "scout", "scout"];

globalThis.controller = {
  draft(h) {
    if (!h.draft) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (h.draft.costs[k] ?? 99), 0);
    return cost <= h.draft.budget && DRAFT.every(k => h.draft.roster.includes(k)) ? DRAFT.slice() : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    OBJS = h.objectives || [];
    memory = new Map(); unitState = new Map(); lastTick = -1;
    const sp = MAP.spawns[SIDE], es = MAP.spawns[1 - SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    ESPAWN = [es[0] * FP + FP / 2, es[1] * FP + FP / 2];
    FIELDS = OBJS.map(o => makeField(o.x, o.y));
    FIELDS.push(makeField(ESPAWN[0], ESPAWN[1])); // hunt field, last index
    FIELDS.push(makeField(SPAWN[0], SPAWN[1]));   // home field
  },

  tick(o) {
    const orders = [];
    // --- contact memory with velocity estimates ---
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      const m = memory.get(c.id);
      if (m && o.tick > m.tick) {
        const dt = o.tick - m.tick;
        m.vx = (c.x - m.x) / dt; m.vy = (c.y - m.y) / dt;
      }
      memory.set(c.id, { x: c.x, y: c.y, vx: m ? m.vx : 0, vy: m ? m.vy : 0, tick: o.tick, kind: c.kind, hpFrac: c.hpFrac });
    }
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);

    const alive = o.units.filter(u => u.alive);
    const scoreDiff = o.score[SIDE] - o.score[1 - SIDE];
    const totalWeight = OBJS.reduce((s, x) => s + x.weight, 0) || 1;
    const ticksLeft = Math.max(0, (R.maxTicks || 4800) - o.tick);

    // --- objective assignment, refreshed periodically ---
    const needAssign = alive.some(u => {
      const st = unitState.get(u.id);
      return !st || o.tick >= st.reassignAt;
    });
    if (needAssign && OBJS.length) {
      // value of an objective: weight, discounted if we already hold it alone,
      // boosted if the enemy holds it (denying their income counts double-ish)
      const centreOpensAt = (R.objectives && R.objectives.centreOpensAt) || 0;
      const values = OBJS.map((obj, i) => {
        let v = obj.weight;
        // centre scores nothing before it opens; flanks score from tick 0
        if (obj.weight >= 3 && o.tick < centreOpensAt) v *= 0.4;
        const cur = o.objectives[i];
        if (cur) {
          if (cur.owner === SIDE && cur.state === "held") v *= 0.18;
          else if (cur.owner === 1 - SIDE) v *= 1.5;
          else if (cur.state === "contested") v *= 1.25;
        }
        return v;
      });
      // greedy: fastest capturers first claim the best value-per-distance point,
      // but keep at most 2 hulls per objective unless it is the heavy centre
      const counts = OBJS.map(() => 0);
      const sorted = alive.slice().sort((a, b) => {
        const cap = u => (u.kind === "apc" ? 2 : u.kind === "drone" ? 0.3 : 1) * R.units[u.kind].maxSpeed;
        return cap(b) - cap(a);
      });
      for (const u of sorted) {
        let bestI = 0, bestS = -Infinity;
        for (let i = 0; i < OBJS.length; i++) {
          // at most 2 hulls on the centre, 1 per flank: extra hulls earn nothing
          // on a point already held/contested, they belong on another point
          const cap = OBJS[i].weight >= 3 ? (alive.length <= 2 ? 1 : 2) : 1;
          if (counts[i] >= cap && u.kind !== "drone") continue;
          const d = u.kind === "drone" ? dist(u.x, u.y, OBJS[i].x, OBJS[i].y) / FP : fieldDist(FIELDS[i], u.x, u.y);
          // diminishing returns: 2nd hull on a point is worth ~1/4 of the 1st
          let s = values[i] / (6 + d) / (1 + counts[i] * 3);
          if (u.kind === "apc" && counts[i] === 0) s *= 1.7; // APC scores 2x on a point
          if (u.kind === "drone") s = values[i] / (10 + d);   // spotter, cannot capture in s3
          // hysteresis: a hull already inside a point prefers to stay its keeper
          if (dist(u.x, u.y, OBJS[i].x, OBJS[i].y) <= OBJS[i].radius) s *= 2.2;
          if (s > bestS) { bestS = s; bestI = i; }
        }
        if (u.kind !== "drone") counts[bestI]++;
        const st = unitState.get(u.id) || { stuckUntil: 0, turnDir: 1 };
        st.goalIdx = bestI; st.reassignAt = o.tick + 120;
        unitState.set(u.id, st);
      }
    }

    for (const u of alive) {
      const spec = R.units[u.kind];
      const gun = spec.gun || {};
      const order = { id: u.id };
      const st = unitState.get(u.id) || { stuckUntil: 0, turnDir: 1, goalIdx: 0, reassignAt: 0 };
      unitState.set(u.id, st);

      // --- pick target: focus fire, prefer low hp and in-range ---
      let target = null, targetScore = -Infinity, targetDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const air = c.kind === "drone";
        if (air && gun.antiAir === false && !(spec.secondary && spec.secondary.antiAir)) continue;
        let s = -d / FP;
        s += (1 - c.hpFrac / FP) * 26;                 // finish wounded hulls
        if (gun.maxRange && d <= gun.maxRange) s += 18; // already shootable
        if (c.kind === "artillery" || c.kind === "missile") s += 14;
        if (c.kind === "drone") s += (u.kind === "scout" || u.kind === "apc") ? 10 : -8;
        if (s > targetScore) { targetScore = s; target = c; targetDist = d; }
      }
      const tm = target ? memory.get(target.id) : null;

      // --- decide where to drive ---
      let goal = null, goalField = null, arriveR = 0;
      const objIdx = st.goalIdx ?? 0;
      const obj = OBJS[objIdx];
      if (obj) { goal = [obj.x, obj.y]; goalField = FIELDS[objIdx]; arriveR = obj.radius * 0.55; }

      // late game: if ahead and points are locked-ish, hunt; if behind, push objectives harder
      // only hunt when the points lead is mathematically safe even if an enemy
      // APC doubles the heaviest point for every remaining tick; otherwise
      // holding points wins and chasing throws the lead away
      const huntMode = o.tick > 2400 && scoreDiff > ticksLeft * totalWeight * 2 && o.contacts.length === 0;
      if (huntMode) { goal = ESPAWN; goalField = FIELDS[OBJS.length]; arriveR = 4 * FP; }

      // artillery / missile keep their distance; drone spots from standoff
      const prefRange = { mbt: 24, scout: 15, apc: 8, artillery: 34, missile: 26, engineer: 7, drone: 24 }[u.kind] || 12;
      let combatMove = null, kiteReverse = false;
      if (target) {
        const dTiles = targetDist / FP;
        if (u.kind === "drone") {
          // orbit the contact at spotting range
          const a = angleTo(target.x, target.y, u.x, u.y) + 500;
          combatMove = [target.x + Math.cos(a / FULL * 2 * Math.PI) * prefRange * FP,
                        target.y + Math.sin(a / FULL * 2 * Math.PI) * prefRange * FP];
        } else if (dTiles < prefRange * 0.72 && u.kind !== "apc" && u.kind !== "engineer") {
          // reverse away while keeping front armor (and the gun) on the threat
          kiteReverse = true;
          combatMove = [u.x * 2 - target.x, u.y * 2 - target.y];
        } else if (dTiles > prefRange * 1.25 && gun.maxRange && targetDist > gun.maxRange * 0.92) {
          combatMove = [target.x, target.y]; // close to shooting range
        }
      }
      // holding an objective beats chasing: if inside our point and it scores, stay
      let holding = false;
      if (obj && u.kind !== "drone") {
        const cur = o.objectives[objIdx];
        const inside = dist(u.x, u.y, obj.x, obj.y) <= obj.radius;
        const friendsInside = alive.filter(f => f.kind !== "drone" && dist(f.x, f.y, obj.x, obj.y) <= obj.radius).length;
        // sole friendly hull inside: leaving hands the point (or its denial) away,
        // whether we hold it, contest it, or are denying an enemy-held point
        if (inside && cur && friendsInside <= 1) holding = true;
        else if (inside && cur && cur.owner === SIDE && cur.state === "held") holding = true;
      }
      if (combatMove && !holding) { goal = combatMove; goalField = null; arriveR = 1.5 * FP; }
      if (kiteReverse && holding) kiteReverse = false;

      // dodge incoming indirect fire
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP) {
          const a = angleTo(inc.x, inc.y, u.x, u.y) + 1024;
          dodge = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 8 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 8 * FP];
          break;
        }
      }
      if (dodge && u.kind !== "drone") { goal = dodge; goalField = null; arriveR = 0; }

      // low-hp preservation when not holding a scoring point
      if (!holding && u.hp < u.maxHp * 0.18 && target && targetDist < 16 * FP && u.kind !== "drone") {
        goal = SPAWN; goalField = FIELDS[OBJS.length + 1]; arriveR = 3 * FP;
      }

      // --- steering ---
      if (o.canMove && kiteReverse && target && !dodge) {
        const want = angleTo(u.x, u.y, target.x, target.y);
        const d = angDiff(u.heading, want);
        order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
        // only reverse if the tile behind is drivable
        const backA = (u.heading + FULL / 2) & (FULL - 1);
        const bx = u.x + Math.cos(backA / FULL * 2 * Math.PI) * 2 * FP;
        const by = u.y + Math.sin(backA / FULL * 2 * Math.PI) * 2 * FP;
        order.throttle = passableTile(Math.floor(bx / FP), Math.floor(by / FP)) ? -FP : 0;
      } else if (o.canMove && goal) {
        const dGoal = dist(u.x, u.y, goal[0], goal[1]);
        if (dGoal > arriveR) {
          const wp = (goalField && u.kind !== "drone") ? fieldWaypoint(goalField, u.x, u.y, goal[0], goal[1]) : goal;
          if (u.blocked && o.tick >= st.stuckUntil) {
            st.stuckUntil = o.tick + 18;
            const toWp = angDiff(u.heading, angleTo(u.x, u.y, wp[0], wp[1]));
            st.turnDir = toWp >= 0 ? 1 : -1;
          }
          if (o.tick < st.stuckUntil) {
            order.throttle = -FP;
            order.steer = st.turnDir * FP;
          } else {
            let want = angleTo(u.x, u.y, wp[0], wp[1]);
            // local avoidance: if the road ahead is a wall, fan out to the
            // nearest heading with clear ground 2 tiles ahead (city streets)
            if (u.kind !== "drone") {
              const probe = (a, r) => passableTile(
                Math.floor((u.x + Math.cos(a / FULL * 2 * Math.PI) * r * FP) / FP),
                Math.floor((u.y + Math.sin(a / FULL * 2 * Math.PI) * r * FP) / FP));
              if (!probe(want, 2.0) || !probe(want, 1.2)) {
                for (const off of [341, -341, 683, -683, 1024, -1024, 1365, -1365]) {
                  const a = (want + off) & (FULL - 1);
                  if (probe(a, 2.0) && probe(a, 1.2)) { want = a; break; }
                }
              }
            }
            const d = angDiff(u.heading, want);
            order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
            order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.15)
              : Math.abs(d) > 340 ? Math.round(FP * 0.55) : FP;
          }
        } else if (target && u.kind !== "drone") {
          // parked on the point: face the threat (front armor + scout fixed gun)
          const want = angleTo(u.x, u.y, target.x, target.y);
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
          order.throttle = 0;
        }
      }
      // halt to shoot straight (Season 3 move dispersion) when a shot is imminent
      if (target && u.kind === "mbt" && gun.mode === "direct" && u.reload <= 3 && targetDist <= (gun.maxRange || 0) && !dodge && !kiteReverse) {
        order.throttle = 0;
      }

      // --- weapons ---
      if (target && tm) {
        // lead the target by shell flight time
        let aimX = target.x, aimY = target.y;
        if (gun.shellSpeed) {
          const flight = targetDist / gun.shellSpeed;
          aimX = Math.round(target.x + tm.vx * flight);
          aimY = Math.round(target.y + tm.vy * flight);
        }
        if (gun.lockTicks) {
          // missile: mode is "direct" but fire needs a maintained lock
          order.target = target.id;
          order.aimAt = [aimX, aimY];
          if (u.reload === 0 && u.ammo !== 0 && u.lockTarget === target.id &&
              u.lockTicks >= gun.lockTicks &&
              targetDist >= (gun.minRange || 0) && targetDist <= gun.maxRange) {
            order.fire = true;
          }
        } else if (gun.mode === "direct") {
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= (gun.aimTolerance || 100);
          const inRange = targetDist <= gun.maxRange && targetDist >= (gun.minRange || 0);
          // only shoot what this hull itself can see: a contact spotted by a
          // teammate may be behind a building/ridge from here, and an MBT has
          // just 18 rounds to waste into cover
          const ownLos = !target.seenBy || target.seenBy.includes(u.id);
          if (u.reload === 0 && aimed && inRange && (u.ammo !== 0) && ownLos &&
              laneClear(u.x, u.y, aimX, aimY, alive, u.id)) {
            order.fire = [aimX, aimY];
          }
        } else if (gun.mode === "indirect") {
          if (u.reload === 0 && u.ammo !== 0 && targetDist >= gun.minRange && targetDist <= gun.maxRange) {
            // shell flight ~2s + 0.05s/tile; lead accordingly, only at slow/stopped targets
            const flightTicks = 40 + targetDist / FP;
            const px = Math.round(target.x + tm.vx * flightTicks);
            const py = Math.round(target.y + tm.vy * flightTicks);
            if (Math.hypot(tm.vx, tm.vy) < FP * 0.09) order.fire = [px, py];
          } else if (spec.secondary && u.reload2 === 0 && targetDist <= spec.secondary.maxRange) {
            order.fire = true;
          }
        } else if (gun.mode === "lock") {
          order.target = target.id;
          if (u.reload === 0 && u.ammo !== 0 && u.lockTarget === target.id &&
              u.lockTicks >= (gun.lockTicks || 40) &&
              targetDist >= gun.minRange && targetDist <= gun.maxRange) {
            order.fire = true;
          }
        } else if (spec.secondary) {
          // engineer MG fires along hull; only when roughly facing the target
          const facing = Math.abs(angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y))) < 220;
          if (u.reload2 === 0 && targetDist <= spec.secondary.maxRange && facing) order.fire = true;
        }
      }

      // --- engineer abilities ---
      if (u.kind === "engineer" && u.charges) {
        if (target && targetDist < 13 * FP && u.charges.smoke > 0 && o.tick % 300 === 0) order.ability = "smoke";
        else if (holding && u.charges.mine > 0 && o.tick % 400 === 0) order.ability = "mine";
      }

      orders.push(order);
    }
    lastTick = o.tick;
    return { units: orders };
  },
};
