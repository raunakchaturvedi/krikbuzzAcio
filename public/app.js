const MATCH = 'demo';
const $ = (id) => document.getElementById(id);
const API = `/api/matches/${MATCH}`;

const storage = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let session = storage.get('session'); // { token, user }
let lastSeq = 0;
let latest = null;
let socket = null;
let retry = 0;
let watchdog, reconnectTimer, cardTimer;
const picks = new Map(); // "game-innings-over" -> prediction

/** Build DOM with textContent only, so chat and names can never inject markup. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, body) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (session) headers.authorization = `Bearer ${session.token}`;
  let res;
  try {
    res = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
  } catch {
    throw new Error('You appear to be offline. Try again when you reconnect.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && session && !path.startsWith('/api/auth')) setSession(null);
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

const announce = (text) => { $('announce').textContent = text; };
const ballClass = (b) => (b.wicket ? 'out' : b.runsBat === 6 ? 'six' : b.runsBat === 4 ? 'four' : '');
const labelClass = (l) => (l === 'W' ? 'out' : /^6/.test(l) ? 'six' : /^4(nb)?$/.test(l) ? 'four' : '');

/* ---------- scoreboard and feed ---------- */
function renderScore(b) {
  latest = b;
  const s = b.score;
  $('skeleton').hidden = true;
  $('score').hidden = false;
  $('team').textContent = s.short;
  $('runs').textContent = `${s.runs}/${s.wickets}`;
  $('overs').textContent = `(${s.overs} ov)`;
  let rates = `Run rate ${s.runRate.toFixed(2)}`;
  if (s.target !== null) rates += b.result ? ` · ${b.result}` : ` · Need ${s.required} off ${s.ballsLeft} (RRR ${s.requiredRunRate ?? '-'})`;
  else if (b.inningsEnd) rates += ' · Innings over';
  $('rates').textContent = rates;
  $('batters').replaceChildren(...b.batters.map((p) => el('li', { textContent: `${p.name}${p.onStrike ? '*' : ''} ${p.runs} (${p.balls})` })));
  const f = b.bowlerFigures;
  $('bowler').textContent = `Bowling: ${f.name} ${f.wickets}/${f.runs} (${f.overs})`;
  $('this-over').replaceChildren(...b.thisOver.map((l) => el('li', { textContent: l, className: labelClass(l) })));
  renderOpen();
}

function feedItem(b) {
  return el('li', { id: `ball-${b.seq}` },
    el('span', { className: 'no', textContent: b.ballLabel }),
    el('span', { className: `dot ${ballClass(b)}`, textContent: b.label }),
    el('span', { textContent: b.commentary || `${b.bowler} to ${b.striker}` }));
}

function addBall(b, live) {
  lastSeq = b.seq;
  $('feed').prepend(feedItem(b));
  while ($('feed').children.length > 60) $('feed').lastChild.remove();
  $('feed-empty').hidden = true;
  renderScore(b);
  if (!live) return;
  if (b.result) announce(b.result);
  else if (b.wicket) announce(`Wicket! ${b.wicket.player} out. ${b.score.runs} for ${b.score.wickets}.`);
  else if (b.runsBat >= 4) announce(`${b.runsBat === 6 ? 'Six' : 'Four'} by ${b.striker}.`);
  else if (b.overComplete) announce(`End of over ${b.over}. ${b.score.runs} for ${b.score.wickets}.`);
  if (b.wicket) notifyWicket(b);
  scheduleCard();
}

/* ---------- connection ---------- */
function setConn(state, text) {
  $('conn').className = `conn ${state}`;
  $('conn').textContent = text;
}

async function loadSnapshot() {
  const data = await api(API);
  storage.set('snapshot', data);
  applySnapshot(data);
}

function applySnapshot(data) {
  $('feed').replaceChildren();
  lastSeq = 0;
  data.balls.forEach((b) => addBall(b, false));
  lastSeq = data.latestSeq;
  if (!data.balls.length) { $('skeleton').textContent = 'The match is about to start.'; }
  $('messages').replaceChildren();
  data.chat.forEach(addChat);
  renderCard(data.scorecard);
  if (data.summaries[0]) renderSummary(data.summaries[0]);
}

function connect() {
  clearTimeout(reconnectTimer);
  socket?.close();
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?matchId=${MATCH}&since=${lastSeq}`);
  socket = ws;
  // Server sends a heartbeat every 5s; silence means a dead link even if the socket looks open.
  const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => drop(ws), 12_000); };
  alive();
  ws.onopen = () => { if (ws === socket) { retry = 0; setConn('live', 'Live'); } };
  ws.onclose = () => drop(ws);
  ws.onmessage = (event) => {
    if (ws !== socket) return;
    alive();
    const msg = JSON.parse(event.data);
    if (msg.type === 'hello') {
      // Server data was reset, or we are so far behind that a fresh snapshot is cheaper than a replay.
      if (msg.latestSeq < lastSeq || msg.latestSeq - lastSeq > 500) {
        socket = null;
        ws.close();
        loadSnapshot().then(connect).catch(() => { socket = ws; drop(ws); });
      }
    } else if (msg.type === 'ball') {
      if (msg.seq <= lastSeq) return; // duplicate
      if (msg.seq > lastSeq + 1) return drop(ws, true); // gap: resume from our last seq
      addBall(msg, true);
    } else if (msg.type === 'commentary') {
      const row = $(`ball-${msg.ballSeq}`);
      if (row) row.lastChild.textContent = msg.text;
    } else if (msg.type === 'chat') addChat(msg);
    else if (msg.type === 'scored') { renderLeaders(msg.leaderboard); if (session && picks.size) setTimeout(refreshPredictions, Math.random() * 3000); }
    else if (msg.type === 'summary') renderSummary(msg);
  };
}

function drop(ws, immediately = false) {
  if (ws !== socket) return;
  socket = null;
  clearTimeout(watchdog);
  ws.close();
  setConn('down', navigator.onLine ? 'Reconnecting…' : 'Offline');
  // Jittered backoff so a server restart is not followed by a reconnect stampede.
  const delay = immediately ? 0 : Math.min(8000, 500 * 2 ** retry++) * (0.5 + Math.random());
  reconnectTimer = setTimeout(connect, delay);
}

addEventListener('online', connect);
addEventListener('offline', () => socket && drop(socket));
document.addEventListener('visibilitychange', () => { if (!document.hidden && !socket) connect(); });

/* ---------- predictions ---------- */
const openKey = (o) => `${o.game}-${o.innings}-${o.over}`;

function renderOpen() {
  const open = latest?.openOver;
  if (!open) return;
  $('open-title').textContent = `Predict innings ${open.innings}, over ${open.over}`;
  const mine = picks.get(openKey(open));
  for (const btn of document.querySelectorAll('[data-bucket]')) {
    btn.disabled = Boolean(mine);
    btn.setAttribute('aria-pressed', String(mine?.bucket === btn.dataset.bucket));
  }
  const status = mine ? `Locked in: ${mine.bucket} runs.` : session ? '' : 'Log in to play.';
  if ($('pick-status').dataset.key !== openKey(open) || mine) $('pick-status').textContent = status;
  $('pick-status').dataset.key = openKey(open);
}

function renderLeaders(rows) {
  $('board-empty').hidden = rows.length > 0;
  $('leaders').hidden = rows.length === 0;
  $('leaders').tBodies[0].replaceChildren(...rows.slice(0, 20).map((r) =>
    el('tr', { className: r.userId === session?.user.id ? 'me' : '' },
      el('td', { textContent: r.rank }), el('td', { textContent: r.name }), el('td', { textContent: r.points }))));
}

async function refreshPredictions() {
  try {
    const data = await api(`${API}/leaderboard`);
    picks.clear();
    for (const p of data.predictions) picks.set(openKey(p), p);
    renderLeaders(data.leaderboard);
    $('mine').replaceChildren(...data.predictions.slice(0, 5).map((p) => el('li', {
      textContent: `Innings ${p.innings}, over ${p.over}: ${p.bucket} → ${p.status === 'scored' ? `${p.actualRuns} runs, +${p.points}` : p.status === 'void' ? 'not bowled' : 'waiting'}`,
    })));
    if (!data.predictions.length) $('mine').replaceChildren(el('li', { className: 'muted', textContent: 'No picks yet.' }));
    renderOpen();
  } catch (err) {
    $('pick-status').textContent = err.message;
  }
}

for (const btn of document.querySelectorAll('[data-bucket]')) {
  btn.onclick = async () => {
    if (!session) return openAuth();
    const { innings, over } = latest.openOver;
    try {
      const { prediction } = await api(`${API}/predictions`, { innings, over, bucket: btn.dataset.bucket });
      picks.set(openKey(prediction), prediction);
      await refreshPredictions();
    } catch (err) {
      $('pick-status').textContent = err.message;
    }
  };
}

/* ---------- chat ---------- */
function addChat(m) {
  if ($(`chat-${m.id}`)) return;
  const list = $('messages');
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  list.append(el('li', { id: `chat-${m.id}` }, el('strong', { textContent: `${m.name}: ` }), m.text));
  while (list.children.length > 100) list.firstChild.remove();
  if (atEnd) list.scrollTop = list.scrollHeight;
  $('chat-empty').hidden = true;
}

$('chat-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!session) return openAuth();
  const input = $('chat-text');
  const button = e.submitter;
  button.disabled = true;
  $('chat-status').textContent = '';
  try {
    const { message } = await api(`${API}/chat`, { text: input.value });
    addChat(message);
    input.value = '';
  } catch (err) {
    $('chat-status').textContent = err.message;
  } finally {
    button.disabled = false;
    input.focus();
  }
};

/* ---------- ask, with optional voice ---------- */
async function askMatch(question) {
  if (!session) return openAuth();
  const reply = el('span', { textContent: 'Checking the scorebook…' });
  $('answers').prepend(el('li', {}, el('strong', { textContent: question }), el('br'), reply));
  try {
    reply.textContent = (await api(`${API}/ask`, { question })).answer;
  } catch (err) {
    reply.textContent = err.message;
    reply.className = 'error';
  }
  return reply.textContent;
}
$('ask-form').onsubmit = (e) => {
  e.preventDefault();
  askMatch($('ask-text').value);
  $('ask-text').value = '';
};
for (const chip of document.querySelectorAll('.chips button')) chip.onclick = () => askMatch(chip.textContent);

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  $('voice').hidden = false;
  $('voice').onclick = () => {
    if (!session) return openAuth();
    const rec = new Recognition();
    rec.lang = 'en-IN';
    $('voice').textContent = 'Listening';
    rec.onresult = async (e) => {
      const answer = await askMatch(e.results[0][0].transcript);
      if (answer && window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(answer));
    };
    rec.onend = () => { $('voice').textContent = 'Mic'; };
    rec.start();
  };
}

/* ---------- scorecard and summary ---------- */
function table(headers, rows) {
  return el('div', { className: 'scroll' }, el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', { scope: 'col', textContent: h })))),
    el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => el('td', { textContent: c })))))));
}

/** Runs in each over as bars; red bars are overs where a wicket fell. */
function overChart(innings) {
  const max = Math.max(12, ...innings.overRuns);
  return el('ol', { className: 'chart', ariaLabel: `${innings.team}, runs in each over` },
    ...innings.overRuns.map((runs, i) => {
      const wickets = innings.fallOfWickets.filter((w) => w.over === i + 1).length;
      const bar = el('span', { className: wickets ? 'bar out' : 'bar' });
      bar.style.height = `${Math.round((runs / max) * 80)}px`;
      const label = `Over ${i + 1}: ${runs} runs${wickets ? `, ${wickets} wicket${wickets > 1 ? 's' : ''}` : ''}`;
      return el('li', { title: label },
        el('span', { className: 'sr', textContent: label }),
        el('span', { ariaHidden: 'true', textContent: wickets ? `${runs} W` : runs }),
        bar,
        el('small', { ariaHidden: 'true', textContent: i + 1 }));
    }));
}

function renderCard(card) {
  if (!card.innings.length) return;
  $('scorecard').replaceChildren(...card.innings.flatMap((i) => [
    el('h3', { textContent: `${i.team} ${i.runs}/${i.wickets} (${i.overs} ov)` }),
    overChart(i),
    table(['Batter', 'R', 'B', '4s', '6s'], i.batters.map((b) => [`${b.name}, ${b.out ? b.how : 'not out'}`, b.runs, b.balls, b.fours, b.sixes])),
    table(['Bowler', 'O', 'R', 'W'], i.bowlers.map((b) => [b.name, `${Math.floor(b.balls / 6)}.${b.balls % 6}`, b.runs, b.wickets])),
    el('p', { className: 'muted', textContent: `Extras: wides ${i.extras.wide}, no-balls ${i.extras.noball}, byes ${i.extras.bye}, leg byes ${i.extras.legbye}` }),
  ]));
}

/** Refresh the full card only while it is on screen, spread over a second. */
function scheduleCard() {
  if ($('card').hidden || cardTimer) return;
  cardTimer = setTimeout(() => { cardTimer = null; refreshCard(); }, Math.random() * 500);
}
async function refreshCard() {
  try {
    const data = await api(API);
    storage.set('snapshot', data);
    renderCard(data.scorecard);
    $('card-note').textContent = '';
  } catch {
    $('card-note').textContent = 'Offline: showing the last saved scorecard.';
  }
}

function renderSummary(s) {
  $('summary').hidden = false;
  $('summary').replaceChildren(
    el('strong', { textContent: `Innings ${s.innings} summary${s.source === 'ai' ? ' (AI)' : ''}` }),
    el('p', { textContent: s.text }),
    el('ul', {}, ...s.highlights.map((h) => el('li', { textContent: h }))));
}

/* ---------- wicket alerts (while the app is open or installed in background) ---------- */
let alertsOn = storage.get('alerts') === true && window.Notification?.permission === 'granted';
function renderAlerts() {
  $('alerts').textContent = `Wicket alerts: ${alertsOn ? 'on' : 'off'}`;
  $('alerts').setAttribute('aria-pressed', String(alertsOn));
}
$('alerts').hidden = !window.Notification;
$('alerts').onclick = async () => {
  alertsOn = !alertsOn && (await Notification.requestPermission()) === 'granted';
  storage.set('alerts', alertsOn);
  renderAlerts();
};
async function notifyWicket(b) {
  if (!alertsOn || !document.hidden) return;
  const reg = await navigator.serviceWorker?.ready;
  reg?.showNotification('Wicket!', { body: `${b.wicket.player} out. ${b.score.short} ${b.score.runs}/${b.score.wickets}`, tag: 'wicket', icon: '/icon.svg' });
}

/* ---------- auth ---------- */
let signingUp = false;
function setSession(value) {
  session = value;
  storage.set('session', value);
  $('account').textContent = value ? 'Log out' : 'Log in';
  $('account').title = value ? `Signed in as ${value.user.name}` : '';
  $('simulate').hidden = value?.user.role !== 'admin';
  if (!value) { picks.clear(); $('mine').replaceChildren(); $('pick-status').textContent = ''; }
  renderOpen();
}
function setMode(signup) {
  signingUp = signup;
  $('auth-title').textContent = signup ? 'Create your account' : 'Log in';
  $('auth-form').querySelector('[type=submit]').textContent = signup ? 'Sign up' : 'Log in';
  $('auth-switch').textContent = signup ? 'Have an account? Log in' : 'New here? Create an account';
  $('name-field').hidden = !signup;
  $('auth-error').textContent = '';
}
function openAuth() { setMode(false); $('auth').showModal(); }
$('account').onclick = () => (session ? setSession(null) : openAuth());
$('auth-switch').onclick = () => setMode(!signingUp);
$('auth-close').onclick = () => $('auth').close();
$('auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    setSession(await api(`/api/auth/${signingUp ? 'signup' : 'login'}`, data));
    $('auth').close();
    e.target.reset();
    refreshPredictions();
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
};
$('simulate').onclick = () => api(`${API}/simulate`, {}).catch((err) => announce(err.message));

/* ---------- tabs ---------- */
const tabs = [...document.querySelectorAll('[role=tab]')];
function selectTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (tab.id === 'tab-predict') refreshPredictions();
  if (tab.id === 'tab-card') refreshCard();
  if (tab.id === 'tab-chat') $('messages').scrollTop = $('messages').scrollHeight;
}
tabs.forEach((tab, i) => {
  tab.onclick = () => selectTab(tab);
  tab.onkeydown = (e) => {
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    selectTab(target);
    target.focus();
  };
});

/* ---------- start ---------- */
async function start() {
  try {
    await loadSnapshot();
    connect();
    if (session) refreshPredictions();
  } catch (err) {
    const saved = storage.get('snapshot');
    if (saved) {
      applySnapshot(saved);
      $('card-note').textContent = 'Offline: showing the last saved scorecard.';
    } else $('skeleton').textContent = `Could not load the match. ${err.message} Retrying…`;
    setConn('down', 'Offline');
    setTimeout(start, 3000);
  }
}
setSession(session);
renderAlerts();
navigator.serviceWorker?.register('/sw.js').catch(() => {});
start();
