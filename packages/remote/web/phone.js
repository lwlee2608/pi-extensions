import jsQR from 'jsqr';
import { clearControl, interrupted, updateControl } from './control.js';
import { publicKey, seal, open } from '../src/protocol.ts';

const panel = document.querySelector('#phone');
const note = document.querySelector('#note');
const form = document.querySelector('form');
const code = document.querySelector('#code');
const video = document.querySelector('video');
const shares = document.querySelector('#shares');
const scan = document.querySelector('#scan');
const chat = document.querySelector('#conversation');
const messages = document.querySelector('#messages');
const tools = document.querySelector('#tools');
const waiting = document.querySelector('#waiting');
let resume;
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let current;
let camera;

// Shared by installed app windows, never supplied by the relay. Lose control
// rather than reuse an old epoch if storage disappears or a window signs out.
const loginKey = 'pi-remote-login';
function localLogin() {
  try { return localStorage.getItem(loginKey); } catch { return null; }
}
function loginChanged(account) {
  const previous = localLogin();
  if (Number.isSafeInteger(account)) {
    if (previous?.startsWith(`${account}:`)) return;
    if (!previous && current?.account === account) return; // Storage unavailable: read only.
  }
  reset();
  try {
    localStorage.removeItem(loginKey);
    if (Number.isSafeInteger(account)) localStorage.setItem(loginKey, `${account}:${crypto.randomUUID()}`);
  } catch { /* No local epoch: read only. */ }
}
window.addEventListener('storage', event => {
  if (event.key === loginKey || event.key === null) reset();
});

// IndexedDB structured-clones the non-extractable private CryptoKey, not raw key bytes.
function device(account, key, keys) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('pi-remote', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('devices');
    request.onerror = reject;
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('devices', keys ? 'readwrite' : 'readonly');
        const store = tx.objectStore('devices');
        // A concurrent enrollment must not overwrite a key already shown for approval.
        const result = keys ? store.add(keys, [account, key]) : store.get([account, key]);
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = reject;
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

function stopCamera() {
  clearInterval(camera?.timer);
  camera?.stream?.getTracks().forEach(track => track.stop());
  camera = undefined;
  video.srcObject = null;
  video.hidden = true;
  scan.textContent = 'Scan QR';
}

function reset(message = '') {
  resume = undefined;
  clearControl();
  clearTimeout(current?.timeout);
  current?.socket.close();
  current = undefined;
  stopCamera();
  form.hidden = true;
  code.value = '';
  panel.hidden = !message;
  note.textContent = message;
  shares.replaceChildren();
  chat.hidden = waiting.hidden = true;
  tools.textContent = '';
  messages.replaceChildren();
}

// Remember only the route, never chat or keys. Fresh presence and a fresh
// authenticated channel must agree before anything can be displayed again.
function suspend() {
  const route = current?.selected ? {
    account: current.account, computer: current.computer, selected: current.selected, failures: current.failures,
    interrupted: interrupted() ?? current.interrupted,
  } : resume;
  reset(route ? `Offline. Disconnected. ${route.interrupted ? 'Delivery uncertain. ' : ''}Reconnecting…` : '');
  resume = route;
}

function render(session, list, conversation) {
  if (!list.some(item => item.id === session.selected)) session.selected = undefined;
  const summary = JSON.stringify(list);
  if (session.summary !== summary) shares.replaceChildren(...list.map(item => {
    const button = document.createElement('button');
    button.textContent = `${item.name} · ${item.busy ? 'Running' : 'Idle'} · ${item.id.slice(0, 6)}`;
    button.setAttribute('aria-pressed', String(item.id === session.selected));
    button.onclick = () => {
      if (session === current && session.selected !== item.id) connect(session.account, session.computer, undefined, item.id);
    };
    return button;
  }));
  session.summary = summary;
  if (!session.selected || !conversation) {
    chat.hidden = true;
    messages.replaceChildren();
    tools.textContent = '';
    waiting.hidden = true;
    return;
  }
  const transcript = JSON.stringify([conversation.truncated, conversation.messages]);
  const status = conversation.tools.map(tool => `${tool.name} · ${tool.status}`).join('\n');
  if (status !== tools.textContent) tools.textContent = status;
  waiting.hidden = !conversation.waiting || !!conversation.questionnaire;
  if (session.transcript === transcript) return;
  session.transcript = transcript;
  const follow = chat.hidden || messages.scrollHeight - messages.clientHeight - messages.scrollTop < 32;
  chat.hidden = false;
  messages.replaceChildren(...conversation.messages.map(({ role, text }) => {
    const row = document.createElement('article');
    const label = document.createElement('strong');
    label.textContent = role === 'user' ? 'You' : 'Pi';
    const body = document.createElement('p');
    body.textContent = text;
    row.append(label, body);
    return row;
  }));
  if (conversation.truncated) messages.prepend('Earlier text omitted');
  if (!conversation.messages.length) messages.append('No messages yet.');
  if (follow) messages.scrollTop = messages.scrollHeight;
}

function connect(account, computer, invitation, selected, failures = 0, interrupted) {
  reset('Connecting…');
  if (!installed()) return reset();
  const login = localLogin();
  if (login && !login.startsWith(`${account}:`)) return reset('Check sign-in and open the computer again.');
  const valid = () => login === localLogin();
  const epoch = login?.split(':')[1];
  const url = document.querySelector('#login').origin.replace(/^http/, 'ws');
  const socket = new WebSocket(`${url}/v1/phones/${computer}`);
  const session = current = { account, computer, socket, selected, failures, interrupted, valid, seq: -1 };
  const nonce = crypto.randomUUID();
  const pin = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100000000).padStart(8, '0');
  let challenge, key, keys, pending;
  function retry() {
    if (session.seq < 0 && ++session.failures >= 3) return reset('Offline. Open the computer to retry.');
    suspend();
  }
  function deadline(ms) {
    clearTimeout(session.timeout);
    session.timeout = setTimeout(() => {
      if (session !== current) return;
      if (session.selected) retry();
      else reset('Connection expired. Open the computer again.');
    }, ms);
  }
  deadline(12000);
  async function receive(raw) {
    if (session !== current || !installed()) return;
    const message = JSON.parse(raw);
    if (!challenge) {
      if (typeof message.key !== 'string' || typeof message.challenge !== 'string' || !/^[\w-]{43}$/.test(message.challenge)) throw new Error();
      ({ key, challenge } = message);
      keys = await device(account, key);
      if (invitation && !keys) {
        pending = true;
        keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      }
      if (session !== current) return;
      if (!keys) {
        clearTimeout(session.timeout);
        socket.close();
        session.selected = undefined;
        session.waiting = true;
        form.hidden = false;
        note.textContent = 'Run /remote pair in Pi. Scan the QR here or enter the one-time code.';
        return;
      }
      const box = await seal(keys, key, { account, computer, challenge }, 'phone', { nonce, pin, selected, epoch }, invitation);
      const sender = await publicKey(keys);
      if (session === current && valid()) socket.send(JSON.stringify({ key: sender, pair: !!invitation, box }));
      return;
    }
    const response = await open(keys, key, { account, computer, challenge }, 'computer', message, invitation);
    if (session !== current) return;
    if (!valid()) return reset();
    if (response.nonce !== nonce) throw new Error();
    if (response.confirm && invitation && session.seq < 0) {
      // Save before revealing the PIN. Reopening uses the same key even if the
      // approval reply never arrives. Only the helper decides whether it is trusted.
      if (pending) {
        try { await device(account, key, keys); }
        catch {
          if (session === current) reset('Could not save the phone key. Check storage and open the computer again.');
          return;
        }
        pending = false;
      }
      if (session !== current) return;
      note.textContent = `Enter ${pin} in Pi to confirm this phone.`;
      deadline(120000);
      return;
    }
    if (!Number.isSafeInteger(response.seq) || response.seq <= session.seq) return;
    if (pending) throw new Error();
    session.failures = 0;
    session.seq = response.seq;
    deadline(25000);
    form.hidden = true;
    const title = `Phone ${response.device} · ${response.shares.length ? 'Select a shared terminal' : 'No shared terminals'}`;
    if (note.textContent !== title) note.textContent = title;
    if (response.selected !== undefined && response.selected !== session.selected) throw new Error();
    render(session, response.shares, response.selected ? response.conversation : undefined);
    const share = response.shares.find(item => item.id === session.selected);
    updateControl(session, response.control, share?.busy, { account, computer, challenge }, keys, key, response.conversation?.questionnaire);
  }
  // After enrollment every frame is a full snapshot. Never let an old phone
  // build up an unbounded queue of decryptions behind the current one.
  let reading = false, latest;
  socket.onmessage = async event => {
    if (session !== current) return;
    if (reading) {
      latest = event.data;
      return;
    }
    reading = true;
    try {
      let raw = event.data;
      do {
        latest = undefined;
        await receive(raw);
        raw = latest;
      } while (raw !== undefined && session === current);
    } catch {
      if (session === current) reset('Could not verify this connection. Open the computer to retry.');
    } finally { reading = false; }
  };
  socket.onclose = event => {
    if (session !== current || session.waiting) return;
    const rejected = event.code === 4003;
    if (session.selected && !rejected) return retry();
    reset(rejected ? 'Disconnected. Access denied. Pair again.' : 'Offline. Disconnected. Open the computer to retry, or pair again.');
    current = { account, computer, socket, waiting: true };
    form.hidden = false;
  };
}

form.onsubmit = event => {
  event.preventDefault();
  const value = code.value.toUpperCase().replace(/[\s-]/g, '');
  if (!/^[0-9A-F]{32}$/.test(value)) {
    note.textContent = 'Enter all eight groups of four characters.';
    return;
  }
  if (current?.waiting) connect(current.account, current.computer, value);
};
scan.onclick = async () => {
  if (camera) return stopCamera();
  const session = current;
  const attempt = camera = {};
  video.hidden = false;
  scan.textContent = 'Stop camera';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    if (camera !== attempt) return stream.getTracks().forEach(track => track.stop());
    attempt.stream = stream;
    video.srcObject = stream;
    await video.play();
    if (camera !== attempt) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    attempt.timer = setInterval(() => {
      ctx.drawImage(video, 0, 0);
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const value = jsQR(image.data, image.width, image.height)?.data;
      if (/^PIREMOTE:[0-9A-F]{32}$/.test(value)) connect(session.account, session.computer, value.slice(9));
    }, 250);
  } catch {
    if (camera !== attempt) return;
    stopCamera();
    note.textContent = 'Camera unavailable. Enter the code instead.';
  }
};
document.querySelector('#install').hidden = installed();
window.addEventListener('pagehide', suspend);
window.phone = {
  reset, suspend, loginChanged,
  presence(account, ids) {
    const route = current ?? resume;
    if (!route) return;
    if (route.account !== account) return reset();
    if (!ids.includes(route.computer)) return reset('Computer offline.');
    if (resume && document.visibilityState === 'visible') connect(account, resume.computer, undefined, resume.selected, resume.failures, resume.interrupted);
  },
  attach(item, account, computer) {
    if (!installed() || !/^[\w-]{43}$/.test(computer)) return;
    const button = document.createElement('button');
    button.textContent = 'Open';
    button.onclick = () => connect(account, computer);
    item.append(button);
  },
};
