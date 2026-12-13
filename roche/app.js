'use strict';

const SHARE_EVERY_FRAMES = 10;
const FRAME_BUDGET_MS = 30;
const CLOSE_VIEW_RADII = 5;
const TILT = 70 * Math.PI / 180;
const VIEW_MARGIN = 1.1;
const VIEW_MAX = 10;
const VIEW_SHARE = 0.9;
const VIEW_EASING = 0.04;
const FLYBY_VIEW = 6.6;
const WHEEL_ZOOM = 1.1;
const INTACT_SHARE = 0.9;
const BROKEN_SHARE = 0.5;
const CLUMP_SHARE = 0.2;
const MIN_ORBITS_TO_RECORD = 0.3;
const SPEED_RANGE = 80;
const CHART_TICKS = [0, 25, 50, 75, 100];
const MODE_DEFAULT_DISTANCE = { satellite: 1.7, ring: 4, flyby: 1.5 };
const MODE_NAME = { satellite: 'Супутник', ring: 'Кільце уламків', flyby: 'Проліт комети' };
const PLANET_COLOR = '#c08a4a';
const BOUNDARY = {
  two: { box: 'lineTwo', factor: Math.cbrt(2), color: '#ffb454', name: 'межа без обертання' },
  three: { box: 'lineThree', factor: Math.cbrt(3), color: '#7ee787', name: 'межа з обертанням' },
  fluid: { box: 'lineFluid', factor: 2.44, color: '#d2a8ff', name: 'межа для рідкого тіла' },
};
const RING_TOO_NARROW = 'Камінці не вміщаються в таке вузьке кільце. '
  + 'Зменш їх кількість чи радіус супутника або розшир кільце.';

const $ = (id) => document.getElementById(id);
const controls = {
  mode: $('mode'), distance: $('distance'), density: $('density'), friction: $('friction'),
  restitution: $('restitution'), size: $('size'), count: $('count'), launch: $('launch'),
  ringWidth: $('ringWidth'), speed: $('speed'), spin: $('spin'), turned: $('turned'), tilt: $('tilt'),
};
// Which control holds each constructor parameter of RocheSim.
const PARAM_CONTROL = {
  mode: 'mode', orbitRadius: 'distance', densityRatio: 'density', friction: 'friction',
  restitution: 'restitution', satRadius: 'size', count: 'count', escapeShare: 'launch',
  ringWidth: 'ringWidth', spin: 'spin', turned: 'turned',
};
const spaceView = $('space').getContext('2d');
const closeView = $('close').getContext('2d');
const chartView = $('chart').getContext('2d');

let sim;
let params;
let running = false;
let frame = 0;
let history = [];
let fragment = { share: 1, members: [] };
let brokenAtOrbit = null;
let lastSteps = 0;
let viewReach = 2.5;
let baseReach = 2.5;
let manualZoom = false;
let changedLive = false;
let boundaries = [];
const measurements = [];

function formatOrbits(value) {
  return value < 100 ? value.toFixed(1) : String(Math.round(value));
}

function wantedSteps() {
  return Math.round(SPEED_RANGE ** (Number(controls.speed.value) / 100));
}

function fragmentDistance() {
  const [x, y, z] = sim.centreOf(fragment.members);
  return Math.hypot(x, y, z);
}

function particleColor(side) {
  const t = Math.min(1, Math.max(0, (side + 1) / 2));
  return `rgb(${Math.round(240 - 150 * t)},${Math.round(90 + 60 * t)},${Math.round(70 + 185 * t)})`;
}

function modeName() {
  if (sim.mode === 'satellite' && !sim.spin) return 'Супутник без обертання';
  return MODE_NAME[sim.mode];
}

function verdict() {
  const share = fragment.share;
  if (sim.mode === 'ring') {
    if (share >= INTACT_SHARE) return 'зібралось в один супутник';
    return share >= CLUMP_SHARE ? 'зібрались грудки' : 'лишилось кільцем';
  }
  if (brokenAtOrbit !== null) return `розпався на оберті ${formatOrbits(brokenAtOrbit)}`;
  return share >= INTACT_SHARE ? 'цілий' : 'втрачає уламки';
}

function recordMeasurement() {
  if (!sim || sim.orbits() < MIN_ORBITS_TO_RECORD) return;
  measurements.push([
    modeName(),
    sim.orbitRadius.toFixed(2),
    sim.densityRatio.toFixed(1),
    sim.friction.toFixed(2),
    sim.restitution.toFixed(2),
    sim.satRadius.toFixed(2),
    sim.count,
    formatOrbits(sim.orbits()),
    `${Math.round(100 * fragment.share)} %`,
    fragmentDistance().toFixed(2),
    changedLive ? `${verdict()} (параметри змінено на ходу)` : verdict(),
  ]);
  $('measurements').replaceChildren(...measurements.map((values) => {
    const row = document.createElement('tr');
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
}

function readParams() {
  const values = {};
  for (const [key, id] of Object.entries(PARAM_CONTROL)) {
    const input = controls[id];
    if (input.type === 'checkbox') values[key] = input.checked;
    else if (input.type === 'range') values[key] = Number(input.value);
    else values[key] = input.value;
  }
  return values;
}

function writeParams(values) {
  for (const [key, id] of Object.entries(PARAM_CONTROL)) {
    const input = controls[id];
    if (input.type === 'checkbox') input.checked = values[key];
    else input.value = values[key];
  }
  showModeControls();
}

function showModeControls() {
  for (const label of document.querySelectorAll('[data-mode]')) {
    label.hidden = !label.dataset.mode.split(' ').includes(controls.mode.value);
  }
}

// A ring too narrow for its particles cannot be built: the previous settings come back.
function reset() {
  const wanted = readParams();
  try {
    sim = new RocheSim(wanted);
  } catch (error) {
    if (!(error instanceof RangeError) || !params) throw error;
    $('notice').textContent = RING_TOO_NARROW;
    $('notice').hidden = false;
    writeParams(params);
    return;
  }
  params = wanted;
  $('notice').hidden = true;
  changedLive = false;
  fragment = sim.largestFragment();
  baseReach = sim.mode === 'flyby' ? FLYBY_VIEW : Math.max(2.5, 1.25 * sim.orbitRadius);
  if (!manualZoom) viewReach = baseReach;
  history = [[0, fragment.share]];
  brokenAtOrbit = null;
  frame = 0;
  updateLabels();
}

function restart() {
  recordMeasurement();
  running = false;
  reset();
}

function updateSliderLabels() {
  $('dValue').textContent = `${Number(controls.distance.value).toFixed(2)} R`;
  $('rhoValue').textContent = Number(controls.density.value).toFixed(1);
  $('muValue').textContent = Number(controls.friction.value).toFixed(2);
  $('restitutionValue').textContent = Number(controls.restitution.value).toFixed(2);
  $('sizeValue').textContent = `${Number(controls.size.value).toFixed(2)} R`;
  $('ringWidthValue').textContent = `${Number(controls.ringWidth.value).toFixed(2)} R`;
  const share = Number(controls.launch.value);
  const orbitKind = share < 0.995 ? 'еліпс' : share <= 1.005 ? 'парабола' : 'гіпербола';
  $('launchValue').textContent = `${share.toFixed(2)} · ${orbitKind}`;
  $('speedValue').textContent = running && lastSteps < wantedSteps()
    ? `${wantedSteps()} (встигає ${lastSteps})`
    : String(wantedSteps());
}

function updateLabels() {
  $('distanceLabel').textContent = sim.mode === 'flyby' ? 'Найближча відстань' : 'Відстань орбіти';
  updateSliderLabels();
  $('countValue').textContent = sim.count;
  $('orbits').textContent = formatOrbits(sim.orbits());
  $('share').textContent = `${Math.round(100 * fragment.share)} %`;
  $('fragDistance').textContent = `${fragmentDistance().toFixed(2)} R`;
  $('fallen').textContent = `${sim.fallenCount()} з ${sim.count}`;
  $('run').textContent = running ? 'Пауза' : 'Старт';
}

function fitCanvas(ctx) {
  const dpr = window.devicePixelRatio || 1;
  ctx.canvas.width = Math.round(ctx.canvas.clientWidth * dpr);
  ctx.canvas.height = Math.round(ctx.canvas.clientHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function cssSize(ctx) {
  return { width: ctx.canvas.clientWidth, height: ctx.canvas.clientHeight };
}

// Distance that holds VIEW_SHARE of the live particles, never closer than the starting view.
function cloudReach() {
  const { pos, alive } = sim;
  const dist = [];
  for (let i = 0; i < sim.count; i++) {
    if (alive[i]) dist.push(Math.hypot(pos[3 * i], pos[3 * i + 1]));
  }
  if (dist.length === 0) return baseReach;
  dist.sort((a, b) => a - b);
  const far = dist[Math.floor(VIEW_SHARE * (dist.length - 1))];
  return Math.min(VIEW_MAX, Math.max(baseReach, VIEW_MARGIN * far + 2 * sim.satRadius));
}

// Camera above the orbit plane, tilted when the box is checked.
function project(x, y, z) {
  if (!controls.tilt.checked) return { sx: x, sy: y, depth: z };
  return {
    sx: x,
    sy: y * Math.cos(TILT) + z * Math.sin(TILT),
    depth: -y * Math.sin(TILT) + z * Math.cos(TILT),
  };
}

function drawBoundaries(ctx, cx, cy, scale) {
  const squash = controls.tilt.checked ? Math.cos(TILT) : 1;
  const base = Math.cbrt(sim.densityRatio) * scale;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([7, 7]);
  for (const key of boundaries) {
    const radius = BOUNDARY[key].factor * base;
    ctx.strokeStyle = BOUNDARY[key].color;
    ctx.beginPath();
    ctx.ellipse(cx, cy, radius, radius * squash, 0, 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

function drawSpace() {
  const ctx = spaceView;
  const { width, height } = cssSize(ctx);
  if (!manualZoom) viewReach += (cloudReach() - viewReach) * VIEW_EASING;
  const scale = Math.min(width, height) / 2 / viewReach;
  const cx = width / 2, cy = height / 2;
  ctx.clearRect(0, 0, width, height);

  const visible = [];
  const { pos, alive, side } = sim;
  for (let i = 0; i < sim.count; i++) {
    if (!alive[i]) continue;
    const p = project(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]);
    const behind = p.depth < 0 && p.sx * p.sx + p.sy * p.sy < PLANET_RADIUS * PLANET_RADIUS;
    if (!behind) visible.push([cx + p.sx * scale, cy - p.sy * scale, side[i], p.depth]);
  }

  drawBoundaries(ctx, cx, cy, scale);

  const radiusPx = Math.max(1.2, sim.radius * scale);
  const drawDots = (keep) => {
    for (const [sx, sy, s, depth] of visible) {
      if (!keep(depth)) continue;
      ctx.fillStyle = particleColor(s);
      ctx.beginPath();
      ctx.arc(sx, sy, radiusPx, 0, 2 * Math.PI);
      ctx.fill();
    }
  };
  drawDots((depth) => depth < 0);
  ctx.fillStyle = PLANET_COLOR;
  ctx.beginPath();
  ctx.arc(cx, cy, PLANET_RADIUS * scale, 0, 2 * Math.PI);
  ctx.fill();
  drawDots((depth) => depth >= 0);
}

function drawClose() {
  const ctx = closeView;
  const { width, height } = cssSize(ctx);
  const scale = Math.min(width, height) / 2 / (CLOSE_VIEW_RADII * sim.satRadius);
  const [fx, fy] = sim.centreOf(fragment.members);
  const dist = Math.hypot(fx, fy);
  const angle = Math.atan2(fy, fx);
  const cos = Math.cos(-angle), sin = Math.sin(-angle);
  ctx.clearRect(0, 0, width, height);

  ctx.fillStyle = PLANET_COLOR;
  ctx.beginPath();
  ctx.arc(width / 2 - dist * scale, height / 2, PLANET_RADIUS * scale, 0, 2 * Math.PI);
  ctx.fill();

  const { pos, alive, side } = sim;
  for (let i = 0; i < sim.count; i++) {
    if (!alive[i]) continue;
    const x = pos[3 * i], y = pos[3 * i + 1];
    const u = x * cos - y * sin - dist;
    const v = x * sin + y * cos;
    ctx.fillStyle = particleColor(side[i]);
    ctx.beginPath();
    ctx.arc(width / 2 + u * scale, height / 2 - v * scale, sim.radius * scale, 0, 2 * Math.PI);
    ctx.fill();
  }
}

function drawChart() {
  const ctx = chartView;
  const { width, height } = cssSize(ctx);
  const left = 34, top = 28, bottom = 24, right = 12;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const maxOrbit = Math.max(1, history[history.length - 1][0]);
  ctx.clearRect(0, 0, width, height);
  ctx.font = '12px system-ui';
  ctx.fillStyle = '#9aa6b4';
  ctx.fillText('Найбільший уламок, % маси', left, 17);

  for (const tick of CHART_TICKS) {
    const y = top + (1 - tick / 100) * plotH;
    ctx.strokeStyle = '#1a222d';
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(left + plotW, y);
    ctx.stroke();
    ctx.fillText(String(tick), 6, y + 4);
  }
  const orbitStep = Math.max(1, Math.ceil(maxOrbit / 5));
  for (let t = 0; t <= maxOrbit; t += orbitStep) {
    ctx.fillText(String(t), left + (t / maxOrbit) * plotW - 3, height - 7);
  }

  ctx.strokeStyle = '#4f9dff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  history.forEach(([t, s], k) => {
    const x = left + (t / maxOrbit) * plotW;
    const y = top + (1 - s) * plotH;
    if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.lineWidth = 1;
}

function advance() {
  const wanted = wantedSteps();
  const started = performance.now();
  let done = 0;
  while (done < wanted && performance.now() - started < FRAME_BUDGET_MS) {
    sim.step();
    done++;
  }
  lastSteps = done;
  frame++;
  if (frame % SHARE_EVERY_FRAMES !== 0) return;
  fragment = sim.largestFragment();
  history.push([sim.orbits(), fragment.share]);
  if (sim.mode !== 'ring' && brokenAtOrbit === null && fragment.share < BROKEN_SHARE) {
    brokenAtOrbit = sim.orbits();
  }
}

function tick() {
  if (running) advance();
  drawSpace();
  drawClose();
  drawChart();
  updateLabels();
  requestAnimationFrame(tick);
}

function renderLegend() {
  boundaries = Object.keys(BOUNDARY).filter((key) => $(BOUNDARY[key].box).checked);
  $('legend').replaceChildren(...boundaries.map((key) => {
    const item = document.createElement('span');
    item.style.color = BOUNDARY[key].color;
    item.innerHTML = '<i></i>';
    item.append(BOUNDARY[key].name);
    return item;
  }));
}

function toggleRun() {
  running = !running;
}

function toggleTable() {
  $('tableDrawer').hidden = !$('tableDrawer').hidden;
}

// Values that only touch forces change the running simulation; the rest rebuild it.
function changeLive(key, apply) {
  const value = Number(controls[PARAM_CONTROL[key]].value);
  apply(value);
  params[key] = value;
  changedLive = changedLive || sim.time > 0;
}

$('run').addEventListener('click', toggleRun);
$('reset').addEventListener('click', restart);
$('table').addEventListener('click', toggleTable);
$('space').addEventListener('wheel', (event) => {
  event.preventDefault();
  manualZoom = true;
  viewReach *= event.deltaY > 0 ? WHEEL_ZOOM : 1 / WHEEL_ZOOM;
}, { passive: false });
$('space').addEventListener('dblclick', () => { manualZoom = false; });

// Two-finger pinch on the space view zooms like the mouse wheel.
const fingers = new Map();
let pinchSpread = 0;

function fingerSpread() {
  const [a, b] = fingers.values();
  return Math.hypot(a.x - b.x, a.y - b.y);
}

$('space').addEventListener('pointerdown', (event) => {
  if (event.pointerType !== 'touch') return;
  fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (fingers.size === 2) pinchSpread = fingerSpread();
});
$('space').addEventListener('pointermove', (event) => {
  if (!fingers.has(event.pointerId)) return;
  fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (fingers.size !== 2) return;
  const spread = fingerSpread();
  if (spread === 0 || pinchSpread === 0) return;
  manualZoom = true;
  viewReach *= pinchSpread / spread;
  pinchSpread = spread;
});
for (const type of ['pointerup', 'pointercancel']) {
  $('space').addEventListener(type, (event) => fingers.delete(event.pointerId));
}
controls.mode.addEventListener('change', () => {
  controls.distance.value = MODE_DEFAULT_DISTANCE[controls.mode.value];
  showModeControls();
  restart();
});
const REBUILDING = ['distance', 'size', 'count', 'launch', 'ringWidth', 'spin', 'turned'];
for (const id of REBUILDING) controls[id].addEventListener('change', restart);
// Before the run starts the simulation is rebuilt, so orbital speeds match the new planet mass.
controls.density.addEventListener('input', () => {
  if (sim.time === 0) {
    reset();
    return;
  }
  changeLive('densityRatio', (value) => sim.setDensityRatio(value));
});
controls.friction.addEventListener('input', () => {
  changeLive('friction', (value) => { sim.friction = value; });
});
controls.restitution.addEventListener('input', () => {
  changeLive('restitution', (value) => sim.setRestitution(value));
});
for (const key of Object.keys(BOUNDARY)) $(BOUNDARY[key].box).addEventListener('change', renderLegend);

const KEY_ACTIONS = { Space: toggleRun, KeyR: restart, KeyT: toggleTable };
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const action = KEY_ACTIONS[event.code];
  if (!action) return;
  event.preventDefault();
  // A focused button or checkbox would also react to Space on key release.
  if (document.activeElement.matches('button, input[type=checkbox]')) document.activeElement.blur();
  action();
});

for (const ctx of [spaceView, closeView, chartView]) {
  new ResizeObserver(() => fitCanvas(ctx)).observe(ctx.canvas);
}

showModeControls();
renderLegend();
reset();
requestAnimationFrame(tick);
