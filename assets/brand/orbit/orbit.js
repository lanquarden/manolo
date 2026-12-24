const $ = (selector) => document.querySelector(selector);
const root = document.documentElement;
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const { sin, cos, PI } = Math;
const tau = PI * 2;
let state,
  paused = false,
  visible = true,
  time = 0,
  previous,
  frame;
let paper, ink, accent, amber, red;

// Model coordinates: +z towards the viewer. Shallow yaw and pitch keep
// the hand-ordered surfaces valid; this isn't a general-purpose mesh viewer.
function portrait(t) {
  const yaw = 0.17 * sin(t * 0.55),
    pitch = 0.07 * cos(t * 0.75);
  function project([x, y, z]) {
    const depth = z * cos(yaw) - x * sin(yaw);
    const scale = 350 / (350 - depth * cos(pitch) - y * sin(pitch));
    return [(x * cos(yaw) + z * sin(yaw)) * scale, (y * cos(pitch) - depth * sin(pitch)) * scale];
  }
  function path(points, color = ink, width = 1.6, fill = null, alpha = 1) {
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    for (const p of points) ctx.lineTo(...project(p));
    if (fill) {
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  function mesh(rim, peak, color, tint) {
    path(rim, color, 1.9, paper);
    rim.forEach((v, i) => {
      path([v, peak, rim[(i + 1) % rim.length]], color, 0.85, color, tint * (1 + (i % 3)));
      path([v, peak], color, 1, null, 0.55);
    });
  }
  const sides = [-1, 1];
  for (const s of sides) {
    mesh(
      [
        [32 * s, -10, 0],
        [42 * s, -13, -2],
        [47 * s, -6, -3],
        [44 * s, 5, 0],
        [34 * s, 10, 2],
      ],
      [40 * s, -3, 6],
      ink,
      0.04,
    );
  }
  const chin = [0, 55, 7];
  const face = [
    [-33, -25, 0],
    [0, -32, 7],
    [33, -28, 0],
    [35, 0, 4],
    [30, 25, 4],
    [16, 42, 6],
    [17, 51, 2],
    chin,
    [-17, 51, 2],
    [-16, 42, 6],
    [-30, 25, 4],
    [-35, 0, 4],
  ];
  path(face, ink, 2, paper);
  for (const s of sides) {
    const cheek = [s * 25, 6, 16],
      jaw = [s * 16, 42, 6],
      lip = [s * 10, 26, 21];
    for (const v of [[s * 33, -26, 0], [s * 35, 0, 4], [s * 30, 25, 4], jaw, lip, [0, 0, 24]]) {
      path([v, cheek], ink, 0.95, null, 0.45);
    }
    path([lip, jaw, chin, lip], ink, 1, ink, 0.12);
    path([jaw, [s * 7, 46, 16], [0, 43, 17]], ink, 1.3);
    path(
      [
        [s * 27, -17, 13],
        [s * 18, -21, 18],
        [s * 9, -18, 20],
      ],
      ink,
      3.4,
    );
  }
  // Sloping beret and its little stem.
  path(
    [
      [-20, -44, 0],
      [-24, -55, 0],
      [-18, -57, 0],
      [-14, -48, 0],
    ],
    accent,
    2,
    accent,
  );
  mesh(
    [
      [-40, -24, 0],
      [-34, -38, 3],
      [-16, -50, 4],
      [10, -56, 3],
      [30, -53, 0],
      [39, -44, -1],
      [38, -35, 1],
      [32, -30, 6],
      [3, -29, 15],
      [-32, -20, 4],
    ],
    [-5, -40, 24],
    accent,
    0.085,
  );
  path(
    [
      [-33, -21, 6],
      [3, -30, 16],
      [33, -31, 6],
      [33, -27, 6],
      [3, -26, 16],
      [-33, -17, 6],
    ],
    accent,
    1,
    accent,
  );
  // Twelve-sided monocle with a small cut of reflected light.
  const lens = Array.from({ length: 12 }, (_, i) => [
    18 + 12 * cos((i * tau) / 12),
    -6 + 12 * sin((i * tau) / 12),
    22,
  ]);
  path(lens, accent, 2.7, paper);
  path(lens, accent, 1, accent, 0.11);
  path(
    [
      [21, 2, 23],
      [26, -4, 23],
    ],
    accent,
    1.5,
  );
  for (const s of sides) {
    const x = s * 16;
    path(
      [
        [x - 3, -8, 24],
        [x, -12, 24],
        [x + 3, -9, 24],
        [x + 3, -3, 24],
        [x, -1, 24],
        [x - 3, -4, 24],
      ],
      ink,
      1,
      ink,
    );
    path(
      [
        [x - 1, -9, 25],
        [x, -8, 25],
      ],
      paper,
      1.6,
    );
    const curl = [
      [0, 12, 24],
      [9 * s, 6, 24],
      [23 * s, 14, 18],
      [30 * s, 12, 14],
      [31 * s, 7, 13],
      [27 * s, 5, 15],
      [26 * s, 9, 16],
      [24 * s, 6, 16],
      [27 * s, 2, 15],
      [33 * s, 4, 12],
      [35 * s, 12, 9],
      [30 * s, 20, 12],
      [20 * s, 23, 16],
      [10 * s, 21, 21],
      [0, 16, 24],
    ];
    path(curl, ink, 1.2, ink);
    path(
      [
        [2 * s, 13, 25],
        [18 * s, 18, 21],
        [30 * s, 16, 15],
      ],
      paper,
      1,
      null,
      0.65,
    );
  }
  path(
    [
      [-10, 23, 21],
      [0, 26, 22],
      [10, 23, 21],
      [5, 30, 20],
      [-4, 30, 20],
    ],
    ink,
    1.8,
    paper,
  );
  mesh(
    [
      [-4, -9, 21],
      [4, -9, 21],
      [7, 6, 28],
      [0, 11, 30],
      [-7, 6, 28],
    ],
    [0, 4, 37],
    amber,
    0.09,
  );
}

// Each half is drawn in its own pass: the opaque portrait masks the far arc.
function orbits(front, t) {
  const working = state === 'Working' || state === 'Mixed';
  const waiting = state === 'Waiting' || state === 'Mixed';
  const blocked = state === 'Blocked' || state === 'Mixed';
  for (const [radius, tilt, phase, speed, color] of [
    [90, -0.35, 0.35, 0.47, working ? amber : accent],
    [80, 0.52, 3.45, -0.39, accent],
    [90, -0.35, 2.43, 0.47, accent],
  ]) {
    ctx.save();
    ctx.rotate(tilt);
    const minor = radius * 0.39;
    if (phase !== 2.43) {
      ctx.beginPath();
      ctx.ellipse(0, 0, radius, minor, 0, front ? 0 : PI, front ? PI : tau);
      ctx.globalAlpha = front ? 0.29 : 0.18;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    const a = phase + t * speed,
      z = sin(a);
    if (z >= 0 === front) {
      ctx.globalAlpha = front ? 1 : 0.75;
      ctx.beginPath();
      ctx.arc(radius * cos(a), minor * z, 3.8 + z, 0, tau);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = paper;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }
  if (!front) return;
  ctx.lineWidth = 2.6;
  if (waiting) {
    ctx.strokeStyle = accent;
    ctx.beginPath();
    ctx.arc(-55, -52, 6, 0, tau);
    ctx.stroke();
  }
  if (blocked) {
    ctx.fillStyle = red;
    ctx.beginPath();
    ctx.moveTo(55, -61);
    ctx.lineTo(62, -52);
    ctx.lineTo(55, -43);
    ctx.lineTo(48, -52);
    ctx.fill();
  }
}
function draw() {
  const scale = canvas.width / 210;
  ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.clearRect(-105, -105, 210, 210);
  orbits(false, time);
  portrait(time);
  orbits(true, time);
}
function tick(now) {
  const elapsed = now - previous;
  if (elapsed >= 1000 / 25) {
    time += (Math.min(elapsed, 100) / 1000) * (state === 'Idle' ? 0.34 : 1);
    previous = now;
    draw();
  }
  frame = requestAnimationFrame(tick);
}
function refresh() {
  cancelAnimationFrame(frame);
  const still = paused || reduced.matches || document.hidden || !visible;
  root.classList.toggle('paused', still);
  $('#pause').disabled = reduced.matches;
  $('#pause').textContent = reduced.matches ? 'Reduced motion' : paused ? 'Resume both' : 'Pause both';
  draw();
  previous = performance.now();
  if (!still && ['Idle', 'Working', 'Mixed'].includes(state)) frame = requestAnimationFrame(tick);
}
const notes = {
  Idle: 'Slow drift. The three points are decorative, not a task count.',
  Working: '3 working · The orbits pick up speed and one point turns gold.',
  Waiting: '1 waiting · Motion settles. A hollow ring marks a request for attention.',
  Blocked: '1 blocked · A fixed diamond replaces motion rather than flashing an alert.',
  Mixed: '3 working · 1 waiting · 1 blocked. Work continues; both attention markers stay fixed.',
};
for (const name of Object.keys(notes)) {
  const button = document.createElement('button');
  button.textContent = name;
  $('nav').append(button);
  button.onclick = () => {
    state = name;
    $('#current').replaceChildren(document.getElementById(name).content.cloneNode(true));
    for (const b of $('nav').children) b.setAttribute('aria-pressed', String(b === button));
    $('p').textContent = notes[name];
    refresh();
  };
}
function theme(dark) {
  root.dataset.colorScheme = dark ? 'dark' : 'light';
  $('#theme').textContent = dark ? 'Light theme' : 'Dark theme';
  const style = getComputedStyle(root);
  [paper, ink, accent, amber, red] = ['paper', 'ink', 'accent', 'amber', 'red'].map((k) =>
    style.getPropertyValue('--' + k),
  );
  draw();
}
$('#theme').onclick = () => theme(root.dataset.colorScheme !== 'dark');
$('#pause').onclick = () => {
  paused = !paused;
  refresh();
};
$('#size').onclick = () => {
  $('#size').textContent = root.classList.toggle('large') ? 'Actual size' : 'Enlarge';
};
new ResizeObserver(() => {
  canvas.width = canvas.height = Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2));
  draw();
}).observe(canvas);
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  refresh();
}).observe(canvas);
reduced.onchange = refresh;
document.addEventListener('visibilitychange', refresh);
theme(matchMedia('(prefers-color-scheme: dark)').matches);
$('nav button:nth-child(2)').click();
