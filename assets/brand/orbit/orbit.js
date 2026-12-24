const $ = (selector) => document.querySelector(selector);
const root = document.documentElement;
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let state,
  paused = false,
  visible = true,
  time = 0,
  previous,
  frame;
function draw() {
  paintOrbit(ctx, time, {
    working: state === 'Working' || state === 'Mixed',
    waiting: state === 'Waiting' || state === 'Mixed',
    blocked: state === 'Blocked' || state === 'Mixed',
  }, root.dataset.colorScheme === 'dark');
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
