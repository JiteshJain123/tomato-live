/*
 * The website. It is a client of the public API and nothing more: the browser plays the
 * customer, the restaurant and six riders, each with their own token. Rider choice, offers,
 * status, ETA and the live position all come from the server.
 */
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rupees = (n) => `₹${n.toLocaleString('en-IN')}`;

// A different city each visit keeps visitors, and the automated tests, out of each other's way.
const CITIES = [
  ['Jaipur', 26.9124, 75.7873], ['Pune', 18.5204, 73.8567], ['Delhi', 28.6315, 77.2167], ['Hyderabad', 17.4065, 78.4772],
  ['Chennai', 13.0604, 80.2496], ['Kolkata', 22.5448, 88.3426], ['Ahmedabad', 23.0225, 72.5714], ['Lucknow', 26.8467, 80.9462],
];
const NAMES = ['Arjun', 'Meera', 'Kabir', 'Divya', 'Imran', 'Tara'];
const last = localStorage.getItem('city');
const options = CITIES.filter(([name]) => name !== last);
const [city, lat, lng] = options[Math.floor(Math.random() * options.length)];
localStorage.setItem('city', city);
const KITCHEN = { lat: lat + (Math.random() - 0.5) * 0.01, lng: lng + (Math.random() - 0.5) * 0.01 };
const HOME = { lat: KITCHEN.lat + 0.011, lng: KITCHEN.lng + 0.017 };

// ------------------------------------------------------------------ API

async function api(path, { token, body, headers, say } = {}) {
  const started = performance.now();
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (say) log(say, `${body ? 'POST' : 'GET'} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}  ${res.status}  ${Math.round(performance.now() - started)} ms`);
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? 'Request failed'), { status: res.status });
  return data;
}

function log(text, code) {
  $('log').querySelector('.empty')?.remove();
  const li = document.createElement('li');
  li.textContent = text;
  if (code) li.appendChild(document.createElement('code')).textContent = code;
  $('log').prepend(li);
}

function showProblem(err) {
  console.error(err);
  $('problem').textContent = `Something went wrong: ${err.message}. Reload the page to try again.`;
  $('problem').hidden = false;
}

// ------------------------------------------------------------------ map

const ICONS = {
  kitchen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M7 3v7a2 2 0 0 0 4 0V3M9 12v9M17 21v-7M17 14c-2 0-3-2-3-5s1.500-6 3-6z"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.200" stroke-linejoin="round"><path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/></svg>',
  rider: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="17.500" r="2.500"/><circle cx="18" cy="17.500" r="2.500"/><path d="M8.500 17.500H13l2.500-6L14 6h2.500M15.500 11.500l2.500 3.500M3.500 14c0-2 1.500-3.500 4-3.500h4"/></svg>',
};
const map = L.map('map', { zoomControl: false, scrollWheelZoom: true });
L.control.zoom({ position: 'topright' }).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
const fit = () => map.fitBounds([[KITCHEN.lat, KITCHEN.lng], [HOME.lat, HOME.lng]], { padding: innerWidth > 1100 ? [90, 90] : [44, 44], maxZoom: 15 });
fit();

function marker(kind, pos, label, size) {
  const icon = L.divIcon({ className: '', html: `<div class="pin ${kind}">${ICONS[kind]}</div>`, iconSize: [size, size] });
  return L.marker(pos, { icon, alt: label, zIndexOffset: kind === 'rider' ? 500 : 0 })
    .bindTooltip(label, { direction: 'top', offset: [0, -size / 2], className: 'tag' }).addTo(map);
}
marker('kitchen', KITCHEN, 'Tomato Kitchen', 46);
marker('home', HOME, 'You', 46);
let route = null;

// Leaflet moves markers with a CSS transform. Animating it makes one update a second look
// continuous, but it has to be off while the map itself is zooming.
map.on('zoomstart', () => riders.forEach((r) => r.marker.getElement()?.classList.remove('glide')));
map.on('zoomend', () => setTimeout(() => riders.forEach((r) => r.marker.getElement()?.classList.add('glide')), 50));

// ------------------------------------------------------------------ riders

let riders = [];
let customer, restaurant;

const pinClass = (rider, extra = '') => { rider.marker.getElement().firstChild.className = `pin rider ${extra}`; };
const ping = (rider) => api(`/api/riders/${rider.id}/location`, { token: rider.token, body: rider.pos });

function wander(rider) {
  setInterval(() => {
    if (rider.busy) return;
    rider.pos = { lat: rider.pos.lat + (Math.random() - 0.5) * 0.0012, lng: rider.pos.lng + (Math.random() - 0.5) * 0.0012 };
    rider.marker.setLatLng(rider.pos);
    ping(rider).catch(() => {}); // the next ping is seconds away
  }, 5000);
}

/** Streets are not straight lines, so travel in a few right-angled turns. */
function streetPath(a, b) {
  const midLat = a.lat + (b.lat - a.lat) * 0.45;
  return [a, { lat: midLat, lng: a.lng }, { lat: midLat, lng: b.lng }, b];
}

/** Send one ping a second along the path. The map only moves when the server streams it back. */
async function drive(rider, target, seconds) {
  const path = streetPath(rider.pos, target);
  const lengths = path.slice(1).map((p, i) => Math.hypot(p.lat - path[i].lat, p.lng - path[i].lng));
  const total = lengths.reduce((x, y) => x + y, 0) || 1;
  for (let s = 1; s <= seconds; s++) {
    let left = (total * s) / seconds;
    let i = 0;
    while (i < lengths.length - 1 && left > lengths[i]) left -= lengths[i++];
    const f = lengths[i] ? Math.min(1, left / lengths[i]) : 1;
    rider.pos = { lat: path[i].lat + (path[i + 1].lat - path[i].lat) * f, lng: path[i].lng + (path[i + 1].lng - path[i].lng) * f };
    await Promise.all([ping(rider), wait(1000)]);
  }
}

function drawRoute(from, to) {
  route?.remove();
  route = from && L.polyline(streetPath(from, to), { color: '#1f7a4d', weight: 5, opacity: 0.75, dashArray: '2 11', lineCap: 'round' }).addTo(map);
}

/** All riders check for offers, as their apps would. Returns the one who accepts. */
async function findRider(orderId, declineFirst) {
  let declined = !declineFirst;
  for (;;) {
    const lists = await Promise.all(riders.map((r) => api(`/api/riders/${r.id}/offers`, { token: r.token })));
    const i = lists.findIndex((l) => l.offers.some((o) => o.order_id === orderId));
    if (i < 0) { await wait(700); continue; }
    const rider = riders[i];
    const offer = lists[i].offers.find((o) => o.order_id === orderId);
    rider.busy = true;
    pinClass(rider, 'offered');
    rider.marker.openTooltip();
    log(`The server picked ${rider.name}, the nearest free rider, ${offer.distance_m} m from the kitchen. ${rider.name} has 30 seconds to answer.`);
    $('detail').textContent = `Asking ${rider.name}, ${offer.distance_m} m from the kitchen.`;
    await wait(2200);
    const answer = (what, say) => api(`/api/riders/${rider.id}/offers/${offer.offer_id}/${what}`, { token: rider.token, body: {}, say });
    if (!declined) {
      declined = true;
      await answer('decline', `${rider.name} said no. The order goes back to the queue for the next rider.`);
      pinClass(rider);
      rider.marker.closeTooltip();
      rider.busy = false;
      continue;
    }
    await answer('accept', `${rider.name} accepted. The database now refuses this order to anyone else.`);
    pinClass(rider, 'mine');
    return rider;
  }
}

// ------------------------------------------------------------------ menu

const DISHES = {
  'Paneer Butter Masala': '<circle cx="34" cy="34" r="25" fill="#e8772e"/><path d="M14 38c8 9 30 11 40-2" stroke="#f6b36b" stroke-width="4" fill="none" stroke-linecap="round"/><g fill="#fff3d6"><rect x="22" y="20" width="11" height="11" rx="2.500" transform="rotate(12 27 25)"/><rect x="37" y="24" width="11" height="11" rx="2.500" transform="rotate(-18 42 29)"/><rect x="28" y="36" width="11" height="11" rx="2.500" transform="rotate(30 33 41)"/></g><g fill="#2f8f4e"><circle cx="20" cy="33" r="2"/><circle cx="46" cy="41" r="2"/><circle cx="36" cy="18" r="2"/></g>',
  'Veg Biryani': '<circle cx="34" cy="34" r="25" fill="#f2b632"/><g stroke="#fff2c4" stroke-width="3" stroke-linecap="round"><path d="M18 30l7-4M28 20l7 3M42 22l6 5M20 42l7 3M34 48l8-2M46 38l5-5M30 33l7-2M36 40l6-4"/></g><g fill="#d5482a"><circle cx="27" cy="38" r="3.500"/><circle cx="44" cy="31" r="3.500"/></g><g fill="#2f8f4e"><circle cx="35" cy="27" r="3"/><circle cx="29" cy="46" r="2.500"/><circle cx="21" cy="35" r="2.500"/></g>',
  'Masala Dosa': '<path d="M9 40C16 18 44 12 59 22c-3 15-28 28-50 18z" fill="#d98f3d"/><path d="M13 38c11-14 28-18 42-14" stroke="#b86f24" stroke-width="2.500" fill="none"/><path d="M18 40c10-8 20-12 33-12" stroke="#f0b66c" stroke-width="2" fill="none"/><circle cx="25" cy="51" r="7" fill="#f4f7ee"/><circle cx="43" cy="49" r="7" fill="#d5482a"/>',
};
const PLATE = '<circle cx="34" cy="34" r="33" fill="#f7ece8"/><circle cx="34" cy="34" r="28" fill="#fff"/>';
const cart = new Map();

function renderMenu(items) {
  $('menu').replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    li.innerHTML = `<svg class="dish" viewBox="0 0 68 68" aria-hidden="true">${PLATE}${DISHES[item.name] ?? ''}</svg>
      <div><b></b><span class="price">${rupees(item.price)}</span></div>
      <div class="qty"><button type="button" class="less">&minus;</button><output>0</output><button type="button" class="more">+</button></div>`;
    li.querySelector('b').textContent = item.name;
    const [less, more, out] = ['.less', '.more', 'output'].map((s) => li.querySelector(s));
    less.setAttribute('aria-label', `Remove one ${item.name}`);
    more.setAttribute('aria-label', `Add one ${item.name}`);
    const change = (by) => {
      const n = Math.max(0, Math.min(9, (cart.get(item)?.n ?? 0) + by));
      cart.set(item, { n });
      out.textContent = n;
      less.classList.toggle('zero', n === 0);
      out.classList.toggle('zero', n === 0);
      const total = [...cart].reduce((sum, [i, c]) => sum + i.price * c.n, 0);
      $('pay').disabled = total === 0;
      $('pay').textContent = total ? `Pay ${rupees(total)} and order` : 'Add a dish to start';
    };
    less.onclick = () => change(-1);
    more.onclick = () => change(1);
    change(0);
    return li;
  }));
}

// ------------------------------------------------------------------ one order

const ORDER = ['PLACED', 'ACCEPTED', 'READY', 'ASSIGNED', 'PICKED_UP', 'DELIVERED'];
let current = null;

function mark(step) {
  const at = ORDER.indexOf(step);
  for (const li of $('steps').children) {
    const i = ORDER.indexOf(li.dataset.step);
    li.className = i < at || step === 'DELIVERED' ? 'done' : i === at ? 'done now' : '';
    const time = li.querySelector('time');
    if (i <= at && !time.textContent) time.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  }
}

/** Everything the customer sees comes from here: events streamed by the server. */
function onEvent(e) {
  const rider = riders.find((r) => r.id === e.rider_id);
  const step = e.status === 'READY' && rider ? 'ASSIGNED' : e.status;
  if (e.eta_minutes) $('eta').textContent = e.eta_minutes;
  if (rider && e.rider_location) rider.marker.setLatLng(e.rider_location);
  if (step === current.step) return;
  current.step = step;
  mark(step);
  const text = {
    PLACED: ['Confirming your payment', 'The kitchen starts only after the payment is verified.'],
    ACCEPTED: ['The kitchen is cooking', 'Your payment went through.'],
    READY: ['Finding the nearest rider', 'Your food is packed.'],
    ASSIGNED: [`${rider?.name} is riding to the kitchen`, 'Follow the green scooter on the map.'],
    PICKED_UP: [`${rider?.name} has your food`, 'On the way to you now. This demo ride is sped up.'],
    DELIVERED: ['Enjoy your meal', `${rider?.name ?? 'Your rider'} has delivered your order.`],
    CANCELLED: ['Your order was cancelled', 'You will be refunded.'],
  }[step];
  [$('headline').textContent, $('detail').textContent] = text;
  if (step === 'DELIVERED') {
    $('eta-box').classList.add('done');
    $('eta').textContent = 'Here!';
    $('eta-unit').hidden = true;
    $('again').hidden = false;
    log('Delivered. The rider has a free slot again and can take another order.');
  }
}

async function placeOrder() {
  $('pay').disabled = true;
  const items = [...cart].filter(([, c]) => c.n).map(([i, c]) => ({ menu_item_id: i.id, quantity: c.n }));
  const order = await api('/api/orders', {
    token: customer.token, headers: { 'Idempotency-Key': crypto.randomUUID?.() ?? String(Math.random()) },
    body: { restaurant_id: restaurant.id, items, drop: HOME },
    say: 'Order saved. Pressing the button twice would still create only one.',
  });
  current = { id: order.id, step: null };
  $('order-view').hidden = true;
  $('track-view').hidden = false;
  document.querySelector('.panel').scrollTop = 0;

  const stream = new EventSource(`/api/orders/${order.id}/track?token=${customer.token}`);
  for (const type of ['snapshot', 'status', 'location', 'eta']) stream.addEventListener(type, (m) => onEvent(JSON.parse(m.data)));
  stream.addEventListener('end', () => stream.close());
  log('Live connection opened. The server now pushes every change to this page.', 'GET /api/orders/:id/track  (SSE)');

  const setStatus = (who, status, say) => api(`/api/orders/${order.id}/status`, { token: who.token, body: { status }, say });
  await wait(1500);
  await api(`/api/orders/${order.id}/pay`, { token: customer.token, body: {}, say: 'Payment provider sent a signed message. The signature was checked, so the order is accepted.' });
  await wait(4500);
  await setStatus(restaurant, 'READY', 'Food is ready. The order joined the dispatch queue.');
  const rider = await findRider(order.id, $('decline').checked);
  drawRoute(rider.pos, KITCHEN);
  await drive(rider, KITCHEN, 9);
  await setStatus(rider, 'PICKED_UP', `${rider.name} picked up the food.`);
  drawRoute(KITCHEN, HOME);
  await drive(rider, HOME, 18);
  await setStatus(rider, 'DELIVERED', `${rider.name} reached your address.`);
  drawRoute(null);
  pinClass(rider);
  rider.marker.closeTooltip();
  rider.busy = false;
}

$('pay').onclick = () => placeOrder().catch(showProblem);

$('again').onclick = () => {
  $('track-view').hidden = true;
  $('order-view').hidden = false;
  $('again').hidden = true;
  $('chat').replaceChildren();
  $('eta-box').classList.remove('done');
  $('eta-unit').hidden = false;
  $('eta').textContent = '–';
  $('steps').querySelectorAll('time').forEach((t) => { t.textContent = ''; });
  $('pay').disabled = false;
};

// ------------------------------------------------------------------ AI support

const SOURCES = { gemini: '✨ Answered by Gemini AI', claude: '✨ Answered by Claude AI', data: 'Answered from your order data' };

function bubble(kind, text) {
  const p = document.createElement('p');
  p.className = `msg ${kind}`;
  p.textContent = text;
  $('chat').appendChild(p);
  p.scrollIntoView({ block: 'nearest' });
  return p;
}

let asking = false;
async function ask(question) {
  if (asking || !current || !question.trim()) return;
  asking = true;
  const order = current;
  bubble('you', question);
  const reply = bubble('bot thinking', 'Thinking…');
  try {
    const res = await api('/api/support/ask', { token: customer.token, body: { question, order_id: order.id } });
    reply.textContent = res.answer;
    reply.appendChild(document.createElement('small')).textContent = SOURCES[res.source] ?? '';
    log(res.source === 'data' ? 'Support answered from the real order.' : 'The AI read the real order through tools, and the server checked its answer.',
      `POST /api/support/ask  tools: ${res.tools_used.join(', ')}`);
  } catch (err) {
    reply.textContent = err.status === 429 ? 'Too many questions at once. Try again in a minute.' : 'Support is not reachable right now. Try again.';
  }
  reply.classList.remove('thinking');
  reply.scrollIntoView({ block: 'nearest' });
  asking = false;
}

for (const button of document.querySelectorAll('[data-ask]')) button.onclick = () => ask(button.dataset.ask);
$('ask-form').onsubmit = (event) => {
  event.preventDefault();
  if (asking) return;
  ask($('question').value);
  $('question').value = '';
};

$('log-toggle').onclick = () => {
  const open = $('log').hidden;
  $('log').hidden = !open;
  $('log-toggle').setAttribute('aria-expanded', String(open));
};

// ------------------------------------------------------------------ start

try {
  const cast = await api('/api/eval/actors', { body: { riders: NAMES.length, restaurants: 1, customers: 1, near: KITCHEN } });
  [customer] = cast.customers;
  [restaurant] = cast.restaurants;
  riders = cast.riders.map((r, i) => {
    const angle = (i / NAMES.length) * 2 * Math.PI + Math.random();
    const far = 0.005 + Math.random() * 0.008;
    const pos = { lat: KITCHEN.lat + far * Math.cos(angle), lng: KITCHEN.lng + far * Math.sin(angle) };
    return { ...r, name: NAMES[i], pos, busy: false, marker: marker('rider', pos, NAMES[i], 36) };
  });
  await Promise.all(riders.map(ping));
  riders.forEach((r) => { wander(r); r.marker.getElement().classList.add('glide'); });
  renderMenu((await api(`/api/restaurants/${restaurant.id}/menu`)).items);
  $('place').textContent = `Tomato Kitchen in ${city} is open, with ${riders.length} riders nearby.`;
} catch (err) {
  if (err.status === 404) {
    $('place').textContent = 'The live demo is switched off on this server. The API still works; see the API docs.';
  } else showProblem(err);
}
