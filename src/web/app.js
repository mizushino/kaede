import { listen, mouth, play, unlockAudio } from './audio.js';

const $ = id => document.getElementById(id);
const icon = (button, name) => button.querySelector('use').setAttribute('href', '#' + name);
const output = (id, text) => { $(id).textContent = text; };
let room, avatar, call, playback, busy = false, read = false, hasVoice;
const time = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });

async function api(path, data = {}, signal = room?.signal) {
  const binary = data instanceof ArrayBuffer;
  const response = await fetch('/api/' + path, {
    method: 'POST', signal, headers: { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
    body: binary ? data : JSON.stringify(data),
  });
  if (response.status === 401) {
    if (path === 'join') throw Error('招待コードが違います。もう一度確認してください。');
    if (room) leave('入室の有効期限が切れました。もう一度入室してください。');
    throw Error('入室してください。');
  }
  if (response.status === 429) throw Error('少し時間をおいてから、もう一度お試しください。');
  if (!response.ok) throw Error(path === 'audio' ? '読み上げられませんでした。' :
    path === 'transcribe' ? '音声認識を利用できませんでした。' : '応答を受け取れませんでした。もう一度お試しください。');
  return path === 'audio' ? response.body : response.json();
}
function message(e) {
  return e instanceof TypeError ? '接続が切れました。通信環境を確認してください。' : e.message;
}
function bottom() { $('scroll').scrollTop = $('scroll').scrollHeight; }
function bubble(text, mine = false) {
  const el = document.createElement('div');
  el.className = mine ? 'bubble mine' : 'bubble';
  el.textContent = text;
  $('messages').append(el);
  return el;
}
function append(turn, restored = false) {
  if (restored) bubble(turn.question, true);
  bubble(turn.answer);
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = time.format(turn.time);
  const btn = document.createElement('button');
  if (hasVoice) {
    btn.innerHTML = '<svg><use href="#speaker"/></svg>';
    btn.title = '返事を読み上げる';
    btn.setAttribute('aria-label', btn.title);
    btn.onclick = () => {
      if (playback?.button === btn) return stopPlay();
      if (!busy && !call) void speak(turn, btn);
    };
    meta.append(btn);
  }
  $('messages').append(meta);
  return btn;
}
function enter(data) {
  room = new AbortController();
  const { signal } = room;
  hasVoice = data.voice && !!window.AudioContext;
  $('gate').hidden = true;
  $('room').hidden = false;
  $('join').reset();
  $('code').type = 'password';
  $('reveal').setAttribute('aria-pressed', 'false');
  $('messages').replaceChildren();
  $('suggestions').hidden = !!data.turns.length;
  $('voice').hidden = !hasVoice;
  $('read').hidden = !hasVoice;
  $('hint').hidden = !hasVoice;
  $('loading').hidden = false;
  output('date', new Date().toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' }));
  output('loading', 'わかばを呼んでいます…');
  data.turns.forEach(turn => append(turn, true));
  bottom();
  avatar = import('./avatar.js').then(async ({ mount }) => {
    if (signal.aborted) return;
    const perform = await mount($('stage'), signal, mouth);
    if (signal.aborted) return;
    $('loading').hidden = true;
    return perform;
  }).catch(() => {
    if (!signal.aborted) output('loading', '3D表示には WebGL 2 が必要です');
  });
}
function leave(reason = '') {
  hangup();
  room?.abort();
  room = undefined;
  avatar = undefined;
  $('messages').replaceChildren();
  $('question').value = '';
  update();
  $('room').hidden = true;
  $('gate').hidden = false;
  output('gateError', reason);
  output('error', '');
}
$('reveal').onclick = () => {
  const reveal = $('code').type === 'password';
  $('code').type = reveal ? 'text' : 'password';
  $('reveal').setAttribute('aria-pressed', String(reveal));
};
$('join').onsubmit = async e => {
  e.preventDefault();
  if (!$('code').value.trim()) return;
  $('enter').disabled = true;
  output('gateError', '');
  try { enter(await api('join', { code: $('code').value })); }
  catch (e) { output('gateError', message(e)); }
  finally { $('enter').disabled = false; }
};
function update() {
  const field = $('question');
  field.style.height = 'auto';
  field.style.height = field.scrollHeight + 'px';
  $('submit').disabled = busy || !field.value.trim();
  $('voice').disabled = busy;
}
$('question').oninput = update;
$('question').onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer:fine)').matches) {
    e.preventDefault();
    $('compose').requestSubmit();
  }
};
function status(text) { output('voiceState', text); }
function gesture(motion, speech) {
  // A fast answer may arrive while the GLB is still loading.
  if (motion) avatar?.then(perform => perform?.(motion, performance.now(), speech));
}
function stopPlay() {
  playback?.abort();
}
async function speak(turn, button) {
  stopPlay();
  const action = playback = new AbortController();
  const signal = AbortSignal.any([room.signal, action.signal]);
  action.button = button;
  output('error', '');
  icon(button, 'stop');
  button.setAttribute('aria-label', '再生を停止');
  $('skip').hidden = false;
  if (call) status('声を準備中…');
  let started = false;
  const speech = new AbortController();
  try {
    await unlockAudio();
    const stream = await api('audio', { id: turn.id }, signal);
    signal.throwIfAborted();
    await play(stream, signal, () => {
      started = true;
      gesture(turn.motion, speech.signal);
      if (call) status('わかばが話しています');
    });
  } catch (e) {
    if (!signal.aborted && !started) gesture(turn.motion);
    if (!signal.aborted) output('error', message(e));
  } finally {
    speech.abort();
    icon(button, 'speaker');
    button.setAttribute('aria-label', button.title);
    if (playback === action) {
      playback = undefined;
      $('skip').hidden = true;
      if (call) status('話しかけてください');
    }
  }
}

async function send(question, voice = false) {
  if (busy || !question || !room) return;
  stopPlay();
  const signal = voice ? call.signal : room.signal;
  if (read && !voice) void unlockAudio().catch(() => {});
  busy = true;
  $('suggestions').hidden = true;
  output('error', '');
  if (!voice) $('question').value = '';
  update();
  const pending = bubble(question, true);
  if (voice) status('考えています…');
  else {
    output('progress', 'わかばが考えています…');
    $('progress').hidden = false;
  }
  bottom();
  let turn, button;
  try {
    turn = await api('chat', { question, voice }, signal);
    signal.throwIfAborted();
    button = append(turn);
  } catch (e) {
    pending.remove();
    if (!signal.aborted) {
      if (!voice && !$('question').value) $('question').value = question;
      output('error', message(e));
      if (voice) hangup();
    }
  } finally {
    busy = false;
    $('progress').hidden = true;
    update();
    bottom();
  }
  if (!turn || signal.aborted) return;
  if (voice || read) await speak(turn, button);
  else gesture(turn.motion);
}
$('compose').onsubmit = e => { e.preventDefault(); void send($('question').value.trim()); };
for (const btn of $('suggestions').children) btn.onclick = () => void send(btn.textContent);
$('read').onclick = () => {
  read = !read;
  if (read) void unlockAudio().catch(() => {});
  else if (!call) stopPlay();
  $('read').setAttribute('aria-pressed', String(read));
  icon($('read'), read ? 'speaker' : 'mute');
};

function hangup() {
  call?.abort();
  call = undefined;
  stopPlay();
  $('voicePanel').hidden = true;
  $('compose').hidden = false;
  $('hint').hidden = !hasVoice;
  $('suggestions').hidden = !!$('messages').children.length;
  update();
}
$('voice').onclick = async () => {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
    return output('error', 'マイクに対応したブラウザで HTTPS のページを開いてください。');
  }
  stopPlay();
  output('error', '');
  $('compose').hidden = $('hint').hidden = $('suggestions').hidden = true;
  $('voicePanel').hidden = false;
  status('マイクを準備中…');
  const { signal } = call = new AbortController();
  const fail = () => {
    if (signal.aborted) return;
    hangup();
    output('error', 'マイクを使用できません。ブラウザのマイク許可を確認してください。');
  };
  try {
    await listen(signal, {
      status, fail, ready: () => !busy && !playback,
      async send(bytes) {
        status('聞き取り中…');
        try {
          const { text } = await api('transcribe', bytes, signal);
          if (signal.aborted) return;
          if (text) await send(text, true);
          else status('もう一度どうぞ');
        } catch (e) {
          if (!signal.aborted) { hangup(); output('error', message(e)); }
        }
      },
    });
  } catch { fail(); }
};
$('skip').onclick = stopPlay;
$('hangup').onclick = hangup;
document.addEventListener('visibilitychange', () => { if (document.hidden && call) hangup(); });
window.addEventListener('pagehide', hangup);
function menu(open) {
  $('menu').hidden = !open;
  $('moreBtn').setAttribute('aria-expanded', String(open));
}
$('moreBtn').onclick = () => menu($('menu').hidden);
document.addEventListener('click', e => { if (!$('moreBtn').contains(e.target)) menu(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') menu(false); });
for (const id of ['clear', 'logout']) {
  $(id).onclick = async () => {
    if (!confirm(id === 'clear' ? 'この会話を消去しますか？' : '会話を消去して退室しますか？')) return;
    hangup();
    try {
      await api(id);
      if (id === 'logout') leave();
      else {
        avatar?.then(perform => perform?.(undefined));
        $('messages').replaceChildren(); $('suggestions').hidden = false; output('error', '');
      }
    } catch (e) { if (room) output('error', message(e)); }
  };
}
api('state').then(enter).catch(e => { if (e.message !== '入室してください。') output('gateError', message(e)); });

// On phones the soft keyboard can shrink the visual viewport while the layout
// viewport stays tall. Keep the composer above the keyboard and the last turn in view.
function viewport() {
  const view = window.visualViewport;
  if (!view || view.scale !== 1) return;
  document.body.style.height = view.height + 'px';
  document.body.classList.toggle('compact', view.height < 560 && view.width < 600);
  if (document.activeElement === $('question')) bottom();
}
window.visualViewport?.addEventListener('resize', viewport);
viewport();
