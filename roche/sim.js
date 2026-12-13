'use strict';

// Units: G = 1, planet radius = 1, satellite bulk density = 1.
// Every particle obeys only Newton's law of gravitation, F = ma
// and Hooke's law with damping and friction for contacts; the planet is a fixed point mass.

const G = 1;
const PLANET_RADIUS = 1;
const SAT_RADIUS = 0.12;
const SAT_DENSITY = 1;
const RING_WIDTH = 0.3;
const RING_SPEED_SPREAD = 0.002;
const FLYBY_APOCENTER = 6;
const CONTACT_TIME = 0.06;
const RESTITUTION = 0.3;
const TANGENTIAL_SHARE = 0.5;
const SHEAR_STIFFNESS_SHARE = 0.5;
const MAX_CONTACTS = 16;
// Mutual gravity of the particles changes far slower than contacts, so it is
// refreshed every few steps (dynamical time ~1, refresh interval ~0.075);
// scans with refresh every 5 and 10 steps gave the same breakup distances.
const NUMERICS = { stepsPerContact: 8, gravityEvery: 10 };
// Friction is the school coefficient mu in F <= mu * N, rock on rock is about 0.6.
const FRICTION = 0.6;
// Random placement gives up after this many tries per particle: the ring is too narrow.
const RING_TRIES_PER_PARTICLE = 50;
const LINK_SLACK = 1.15;
const LATTICE_FIT_ROUNDS = 4;
const LATTICE_TURN = [0.61, 0.93, 0.37];
const HASH_SIZE = 1 << 14;

function sphereMass(density, radius) {
  return density * 4 / 3 * Math.PI * radius ** 3;
}

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashCell(x, y, z) {
  return (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791))
    & (HASH_SIZE - 1);
}

function fccInsideSphere(radius, particleRadius) {
  const cell = 2 * Math.SQRT2 * particleRadius;
  const basis = [[0, 0, 0], [0.5, 0.5, 0], [0.5, 0, 0.5], [0, 0.5, 0.5]];
  const limit2 = (radius - particleRadius) ** 2;
  const n = Math.ceil(radius / cell) + 1;
  const points = [];
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      for (let k = -n; k <= n; k++) {
        for (const [bx, by, bz] of basis) {
          const x = (i + bx) * cell;
          const y = (j + by) * cell;
          const z = (k + bz) * cell;
          if (x * x + y * y + z * z <= limit2) points.push([x, y, z]);
        }
      }
    }
  }
  return points;
}

// Turns the lattice off the coordinate axes. Aligned with them, rows of balls along a cube
// face diagonal can break off as straight sticks standing across the orbit plane.
// Off by default: turning shifts the breakup distance by about 0.1 R.
function turnLattice(points) {
  const [a, b, c] = LATTICE_TURN;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cc = Math.cos(c), sc = Math.sin(c);
  return points.map(([x, y, z]) => {
    const y1 = ca * y - sa * z, z1 = sa * y + ca * z;
    const x2 = cb * x + sb * z1, z2 = -sb * x + cb * z1;
    return [cc * x2 - sc * y1, sc * x2 + cc * y1, z2];
  });
}

// Picks the particle radius so that the clipped lattice holds about `count` balls.
function fitLattice(count, turned, satRadius) {
  let radius = satRadius * Math.cbrt(0.74 / count);
  let points = fccInsideSphere(satRadius, radius);
  for (let round = 0; round < LATTICE_FIT_ROUNDS; round++) {
    radius *= Math.cbrt(points.length / count);
    points = fccInsideSphere(satRadius, radius);
  }
  return { radius, points: turned ? turnLattice(points) : points };
}

// Particles spread round the whole orbit in a thin band, positions in absolute coordinates.
// Throws RangeError when the band has no room for `count` particles.
function ringPoints(count, orbitRadius, ringWidth, particleRadius, random) {
  const points = [];
  const minDist2 = (2.1 * particleRadius) ** 2;
  for (let tries = 0; points.length < count; tries++) {
    if (tries > RING_TRIES_PER_PARTICLE * count) throw new RangeError('ring is too narrow');
    const r = orbitRadius + (random() - 0.5) * ringWidth;
    const angle = 2 * Math.PI * random();
    const x = r * Math.cos(angle);
    const y = r * Math.sin(angle);
    const z = (random() - 0.5) * 4 * particleRadius;
    const free = points.every(([px, py, pz]) =>
      (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2 > minDist2);
    if (free) points.push([x, y, z]);
  }
  return points;
}

class RocheSim {
  // mode: 'satellite' | 'ring' | 'flyby'; orbitRadius is the pericentre for 'flyby'.
  // spin: the satellite starts tidally locked (turns once per orbit) or not turning at all.
  constructor({
    mode = 'satellite', orbitRadius, densityRatio, count = 600, escapeShare = 0.91, turned = false,
    friction = FRICTION, restitution = RESTITUTION, satRadius = SAT_RADIUS, ringWidth = RING_WIDTH,
    spin = true,
  }) {
    this.mode = mode;
    this.orbitRadius = orbitRadius;
    this.densityRatio = densityRatio;
    this.friction = friction;
    this.satRadius = satRadius;
    this.ringWidth = ringWidth;
    this.spin = spin;
    this.planetMass = sphereMass(SAT_DENSITY * densityRatio, PLANET_RADIUS);
    const gmPlanet = G * this.planetMass;

    const lattice = fitLattice(count, turned, satRadius);
    this.radius = lattice.radius;
    const n = lattice.points.length;
    this.count = n;
    this.mass = sphereMass(SAT_DENSITY, satRadius) / n;
    this.pos = new Float64Array(3 * n);
    this.vel = new Float64Array(3 * n);
    this.acc = new Float64Array(3 * n);
    this.grav = new Float64Array(3 * n);
    this.alive = new Uint8Array(n).fill(1);
    this.side = new Float64Array(n);
    this.hashHead = new Int32Array(HASH_SIZE);
    this.hashNext = new Int32Array(n);
    this.cells = new Int32Array(3 * n);
    // Contact slots of particle i hold partners j > i and the stretch of the friction spring.
    this.slotPartner = new Int32Array(n * MAX_CONTACTS).fill(-1);
    this.slotShear = new Float64Array(3 * n * MAX_CONTACTS);
    this.slotTouched = new Uint8Array(n * MAX_CONTACTS);

    if (mode === 'flyby') this.placeFlyby(lattice.points, gmPlanet, escapeShare);
    else if (mode === 'ring') this.placeRing(gmPlanet);
    else this.placeSatellite(lattice.points, gmPlanet);

    this.stiffness = this.mass / 2 * (Math.PI / CONTACT_TIME) ** 2;
    this.setRestitution(restitution);
    this.dt = CONTACT_TIME / NUMERICS.stepsPerContact;
    this.softening2 = (0.5 * this.radius) ** 2;
    this.time = 0;
    this.stepCount = 0;
    this.computeSelfGravity();
    this.computeForces();
  }

  // Tidally locked start turns the whole body once per orbit; without spin
  // every particle gets the speed of the centre.
  placeSatellite(points, gmPlanet) {
    const d = this.orbitRadius;
    const omega = Math.sqrt(gmPlanet / d ** 3);
    this.period = 2 * Math.PI / omega;
    points.forEach(([x, y, z], i) => {
      this.pos.set([d + x, y, z], 3 * i);
      if (this.spin) this.vel.set([-omega * y, omega * (d + x), 0], 3 * i);
      else this.vel.set([0, omega * d, 0], 3 * i);
      this.side[i] = x / this.satRadius;
    });
  }

  // Every particle gets its own circular orbital speed.
  placeRing(gmPlanet) {
    const d = this.orbitRadius;
    const random = seededRandom(7);
    this.period = 2 * Math.PI * Math.sqrt(d ** 3 / gmPlanet);
    ringPoints(this.count, d, this.ringWidth, this.radius, random).forEach(([x, y, z], i) => {
      const r = Math.hypot(x, y);
      const speed = Math.sqrt(gmPlanet / r);
      const jitter = () => (random() - 0.5) * 2 * RING_SPEED_SPREAD * speed;
      this.pos.set([x, y, z], 3 * i);
      this.vel.set([-speed * y / r + jitter(), speed * x / r + jitter(), jitter()], 3 * i);
      this.side[i] = (r - d) / (this.ringWidth / 2);
    });
  }

  // Speed at pericentre is escapeShare times the escape speed there:
  // below 1 the orbit is an ellipse, 1 a parabola, above 1 a hyperbola.
  // The comet starts on the incoming branch at FLYBY_APOCENTER or at its apocentre.
  placeFlyby(points, gmPlanet, escapeShare) {
    const q = this.orbitRadius;
    const e = Math.max(0, 2 * escapeShare ** 2 - 1);
    const p = q * (1 + e);
    let start = FLYBY_APOCENTER;
    if (e < 1) start = Math.min(start, p / (1 - e));
    const cosF = e > 0 ? Math.min(1, Math.max(-1, (p / start - 1) / e)) : -1;
    const f = -Math.acos(cosF);
    const r = p / (1 + e * Math.cos(f));
    const unit = Math.sqrt(gmPlanet / p);
    const vr = unit * e * Math.sin(f);
    const vt = unit * (1 + e * Math.cos(f));
    const cx = r * Math.cos(f), cy = r * Math.sin(f);
    const vx = vr * Math.cos(f) - vt * Math.sin(f);
    const vy = vr * Math.sin(f) + vt * Math.cos(f);
    const reference = e < 1 ? p / (1 - e * e) : start;
    this.period = 2 * Math.PI * Math.sqrt(reference ** 3 / gmPlanet);
    const toPlanet = Math.hypot(cx, cy);
    points.forEach(([x, y, z], i) => {
      this.pos.set([cx + x, cy + y, z], 3 * i);
      this.vel.set([vx, vy, 0], 3 * i);
      this.side[i] = (x * cx + y * cy) / (toPlanet * this.satRadius);
    });
  }

  // Restitution only sets the contact damping, so it can change mid-run.
  setRestitution(restitution) {
    this.restitution = restitution;
    const reduced = this.mass / 2;
    const lnE = Math.log(restitution);
    const zeta = -lnE / Math.sqrt(Math.PI ** 2 + lnE ** 2);
    this.damping = 2 * zeta * Math.sqrt(this.stiffness * reduced);
  }

  // Changing the planet's density mid-run changes its mass, nothing else.
  setDensityRatio(densityRatio) {
    this.densityRatio = densityRatio;
    this.planetMass = sphereMass(SAT_DENSITY * densityRatio, PLANET_RADIUS);
  }

  orbits() {
    return this.time / this.period;
  }

  computeSelfGravity() {
    const { pos, grav, alive } = this;
    const n = this.count;
    const gm = G * this.mass;
    const soft2 = this.softening2;
    grav.fill(0);
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const ix = 3 * i;
      const xi = pos[ix], yi = pos[ix + 1], zi = pos[ix + 2];
      let gx = 0, gy = 0, gz = 0;
      for (let j = i + 1; j < n; j++) {
        if (!alive[j]) continue;
        const jx = 3 * j;
        const dx = pos[jx] - xi, dy = pos[jx + 1] - yi, dz = pos[jx + 2] - zi;
        const s2 = dx * dx + dy * dy + dz * dz + soft2;
        const g = gm / (s2 * Math.sqrt(s2));
        gx += g * dx; gy += g * dy; gz += g * dz;
        grav[jx] -= g * dx; grav[jx + 1] -= g * dy; grav[jx + 2] -= g * dz;
      }
      grav[ix] += gx; grav[ix + 1] += gy; grav[ix + 2] += gz;
    }
  }

  fillCellGrid() {
    const { pos, alive, cells, hashHead, hashNext } = this;
    const inv = 1 / (2 * this.radius);
    hashHead.fill(-1);
    for (let i = 0; i < this.count; i++) {
      if (!alive[i]) continue;
      const cx = Math.floor(pos[3 * i] * inv);
      const cy = Math.floor(pos[3 * i + 1] * inv);
      const cz = Math.floor(pos[3 * i + 2] * inv);
      cells[3 * i] = cx; cells[3 * i + 1] = cy; cells[3 * i + 2] = cz;
      const h = hashCell(cx, cy, cz);
      hashNext[i] = hashHead[h];
      hashHead[h] = i;
    }
  }

  // Calls visit(i, j) once for every pair of live particles in neighbouring cells.
  // The exact cell check keeps a pair from being visited twice when two cells share a bucket.
  forEachNeighbourPair(visit) {
    const { alive, cells, hashHead, hashNext } = this;
    for (let i = 0; i < this.count; i++) {
      if (!alive[i]) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = cells[3 * i] + dx;
        for (let dy = -1; dy <= 1; dy++) {
          const cy = cells[3 * i + 1] + dy;
          for (let dz = -1; dz <= 1; dz++) {
            const cz = cells[3 * i + 2] + dz;
            for (let j = hashHead[hashCell(cx, cy, cz)]; j !== -1; j = hashNext[j]) {
              if (j > i && cells[3 * j] === cx && cells[3 * j + 1] === cy && cells[3 * j + 2] === cz) {
                visit(i, j);
              }
            }
          }
        }
      }
    }
  }

  computeForces() {
    const { pos, vel, acc, grav, alive } = this;
    const gmPlanet = G * this.planetMass;
    const contact = 2 * this.radius;
    const contact2 = contact * contact;
    const kPerMass = this.stiffness / this.mass;
    const cPerMass = this.damping / this.mass;
    const ctPerMass = cPerMass * TANGENTIAL_SHARE;
    acc.set(grav);

    for (let i = 0; i < this.count; i++) {
      if (!alive[i]) continue;
      const ix = 3 * i;
      const x = pos[ix], y = pos[ix + 1], z = pos[ix + 2];
      const r2 = x * x + y * y + z * z;
      const pull = gmPlanet / (r2 * Math.sqrt(r2));
      acc[ix] -= pull * x; acc[ix + 1] -= pull * y; acc[ix + 2] -= pull * z;
    }

    const { slotPartner, slotShear, slotTouched } = this;
    const ktPerMass = kPerMass * SHEAR_STIFFNESS_SHARE;
    const mu = this.friction;
    const dt = this.dt;
    slotTouched.fill(0);

    this.fillCellGrid();
    this.forEachNeighbourPair((i, j) => {
      const ix = 3 * i, jx = 3 * j;
      const dx = pos[jx] - pos[ix], dy = pos[jx + 1] - pos[ix + 1], dz = pos[jx + 2] - pos[ix + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= contact2) return;
      const d = Math.sqrt(d2);
      const nx = dx / d, ny = dy / d, nz = dz / d;
      const dvx = vel[jx] - vel[ix], dvy = vel[jx + 1] - vel[ix + 1], dvz = vel[jx + 2] - vel[ix + 2];
      const vn = dvx * nx + dvy * ny + dvz * nz;
      const push = Math.max(0, kPerMass * (contact - d) - cPerMass * vn);
      const tx = dvx - vn * nx, ty = dvy - vn * ny, tz = dvz - vn * nz;
      let fx = ctPerMass * tx, fy = ctPerMass * ty, fz = ctPerMass * tz;

      const slot = this.contactSlot(i, j);
      if (slot !== -1) {
        slotTouched[slot] = 1;
        const s = 3 * slot;
        let sx = slotShear[s] + tx * dt, sy = slotShear[s + 1] + ty * dt, sz = slotShear[s + 2] + tz * dt;
        const along = sx * nx + sy * ny + sz * nz;
        sx -= along * nx; sy -= along * ny; sz -= along * nz;
        fx += ktPerMass * sx; fy += ktPerMass * sy; fz += ktPerMass * sz;
        const size = Math.hypot(fx, fy, fz);
        const limit = mu * push;
        if (size > limit) {
          const k = size > 0 ? limit / size : 0;
          fx *= k; fy *= k; fz *= k;
          sx *= k; sy *= k; sz *= k;
        }
        slotShear[s] = sx; slotShear[s + 1] = sy; slotShear[s + 2] = sz;
      }

      const ax = -push * nx + fx, ay = -push * ny + fy, az = -push * nz + fz;
      acc[ix] += ax; acc[ix + 1] += ay; acc[ix + 2] += az;
      acc[jx] -= ax; acc[jx + 1] -= ay; acc[jx + 2] -= az;
    });

    for (let k = 0; k < slotPartner.length; k++) {
      if (slotPartner[k] !== -1 && !slotTouched[k]) slotPartner[k] = -1;
    }
  }

  // Slot that keeps the friction spring of pair (i, j), i < j; -1 if all slots are busy.
  contactSlot(i, j) {
    const partner = this.slotPartner;
    const base = i * MAX_CONTACTS;
    let free = -1;
    for (let k = base; k < base + MAX_CONTACTS; k++) {
      if (partner[k] === j) return k;
      if (partner[k] === -1 && free === -1) free = k;
    }
    if (free !== -1) {
      partner[free] = j;
      this.slotShear.fill(0, 3 * free, 3 * free + 3);
    }
    return free;
  }

  step() {
    const { pos, vel, acc, alive } = this;
    const dt = this.dt;
    const half = dt / 2;
    for (let i = 0; i < pos.length; i++) {
      vel[i] += acc[i] * half;
      pos[i] += vel[i] * dt;
    }
    this.stepCount++;
    if (this.stepCount % NUMERICS.gravityEvery === 0) this.computeSelfGravity();
    this.computeForces();
    for (let i = 0; i < vel.length; i++) vel[i] += acc[i] * half;

    for (let i = 0; i < this.count; i++) {
      if (!alive[i]) continue;
      const ix = 3 * i;
      const r2 = pos[ix] ** 2 + pos[ix + 1] ** 2 + pos[ix + 2] ** 2;
      if (r2 < PLANET_RADIUS * PLANET_RADIUS) {
        alive[i] = 0;
        vel.fill(0, ix, ix + 3);
      }
    }
    this.time += dt;
  }

  fallenCount() {
    return this.alive.reduce((sum, a) => sum + (1 - a), 0);
  }

  // Largest group of touching particles: its share of all particles and its members.
  largestFragment() {
    const n = this.count;
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    const find = (i) => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const link2 = (2 * this.radius * LINK_SLACK) ** 2;
    const { pos, alive } = this;
    this.fillCellGrid();
    this.forEachNeighbourPair((i, j) => {
      const dx = pos[3 * j] - pos[3 * i];
      const dy = pos[3 * j + 1] - pos[3 * i + 1];
      const dz = pos[3 * j + 2] - pos[3 * i + 2];
      if (dx * dx + dy * dy + dz * dz < link2) parent[find(i)] = find(j);
    });
    const sizes = new Map();
    let bestRoot = -1;
    let best = 0;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const root = find(i);
      const size = (sizes.get(root) || 0) + 1;
      sizes.set(root, size);
      if (size > best) { best = size; bestRoot = root; }
    }
    const members = [];
    for (let i = 0; i < n; i++) if (alive[i] && find(i) === bestRoot) members.push(i);
    return { share: best / n, members };
  }

  centreOf(members) {
    let x = 0, y = 0, z = 0;
    for (const i of members) {
      x += this.pos[3 * i]; y += this.pos[3 * i + 1]; z += this.pos[3 * i + 2];
    }
    const k = Math.max(1, members.length);
    return [x / k, y / k, z / k];
  }
}

if (typeof module !== 'undefined') {
  module.exports = { RocheSim, NUMERICS, PLANET_RADIUS, SAT_RADIUS };
}
