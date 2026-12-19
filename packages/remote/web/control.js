import { seal, validText } from '../src/protocol.ts';

const panel = document.querySelector('#control');
const access = document.querySelector('#access');
const draft = document.querySelector('textarea');
const send = document.querySelector('#send');
const stop = document.querySelector('#stop');
const delivery = document.querySelector('#delivery');
const labels = {
  pending: 'Pending', started: 'Pi started the message.', stopped: 'Run stopped.',
  rejected: 'Refused.', uncertain: 'Delivery uncertain. Check the chat before sending again.',
};
let active;
let expiry;

export function clearControl() {
  clearTimeout(expiry);
  active = undefined;
  draft.value = '';
  panel.hidden = true;
  access.textContent = 'Read only';
  delivery.textContent = '';
}

// Carry IDs only across a transport break, never text or a resend callback.
export function interrupted() {
  if (!active) return;
  const unresolved = receipt => receipt?.status === 'pending' || receipt?.status === 'uncertain' ? receipt.id : undefined;
  const input = unresolved(active.input), halt = unresolved(active.halt);
  if (input || halt) return { input, halt, grant: active.grant.id };
}

function show() {
  const { busy, input, halt, error } = active;
  send.textContent = busy ? 'Steer' : 'Send prompt';
  stop.hidden = !busy;
  stop.disabled = halt?.status === 'pending';
  send.disabled = stop.disabled || input?.status === 'pending';
  const line = (name, receipt) => receipt && `${name}: ${labels[receipt.status]} ${receipt.reason ?? ''}`.trim();
  delivery.textContent = [line('Message', input), line('Stop', halt), error].filter(Boolean).join('\n');
}

export function updateControl(session, grant, busy, channel, keys, key) {
  if (!grant || !session.selected || grant.until <= grant.issued) {
    clearControl();
    return;
  }
  if (active?.grant.id !== grant.id) {
    clearControl();
    active = { session, channel, keys, key };
    if (session.interrupted?.grant === grant.id) {
      for (const slot of ['input', 'halt']) {
        const id = session.interrupted[slot];
        if (id) active[slot] = { id, status: 'uncertain', awaiting: true };
      }
    }
    session.interrupted = undefined;
  }
  active.grant = grant;
  active.busy = busy;
  for (const [slot, receipt] of [['input', grant.input], ['halt', grant.stop]]) {
    const local = active[slot];
    if (local?.awaiting && receipt?.id !== local.id) continue;
    active[slot] = slot === 'halt' && receipt?.id === active.lastStop ? undefined : receipt;
  }
  clearTimeout(expiry);
  expiry = setTimeout(clearControl, grant.until - grant.issued);
  access.textContent = `Control until ${new Date(grant.until).toLocaleString()}`;
  panel.hidden = false;
  show();
}

async function submit(action) {
  const target = active;
  if (!target) return;
  const { session, grant, channel, keys, key } = target;
  const socket = session.socket;
  const online = () => target === active && session.selected && session.valid() && navigator.onLine && document.visibilityState === 'visible'
    && socket.readyState === WebSocket.OPEN && !socket.bufferedAmount && grant.run === target.grant.run;
  const slot = action === 'stop' ? 'halt' : 'input';
  if (target[slot]?.status === 'pending') return;
  const text = action === 'stop' ? undefined : draft.value.trim();
  if (action !== 'stop' && !validText(text)) {
    target.error = 'Enter a short plain text message (up to 998 bytes).';
    return show();
  }
  const id = crypto.randomUUID();
  target.error = '';
  if (slot === 'input' && target.halt) {
    target.lastStop = target.halt.id;
    target.halt = undefined;
  }
  const receipt = target[slot] = { id, status: 'pending', awaiting: true };
  show();
  try {
    if (!online()) throw new Error();
    const box = await seal(keys, key, channel, 'phone', {
      id, action, text, share: session.selected, grant: grant.id, issued: grant.issued, run: grant.run,
    });
    if (!online() || target[slot] !== receipt) throw new Error();
    socket.send(JSON.stringify(box));
    if (text && draft.value.trim() === text) draft.value = '';
    setTimeout(() => {
      if (active !== target || target[slot] !== receipt) return;
      receipt.status = 'uncertain';
      show();
    }, 8000);
  } catch {
    if (active !== target) return;
    receipt.status = 'rejected';
    receipt.reason = 'Not sent. Check the connection and run.';
    show();
  }
}
send.onclick = () => submit(active?.busy ? 'steer' : 'prompt');
stop.onclick = () => submit('stop');
