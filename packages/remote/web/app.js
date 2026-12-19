const login = document.querySelector('#login');
const statusLine = document.querySelector('#status');
const identity = document.querySelector('#account');
const section = document.querySelector('section');
const logout = document.querySelector('button');
const list = document.querySelector('ul');
const empty = document.querySelector('#empty');
let timer;
let active;
let signingOut = false;
let displayedId;

function showAccount(account) {
  window.phone?.loginChanged(account?.id);
  displayedId = account?.id;
  identity.textContent = account ? `Signed in as @${account.login}` : '';
  login.hidden = Boolean(account);
  section.hidden = !account;
}

async function refresh(signOut = false) {
  if (signingOut || (signOut && !Number.isSafeInteger(displayedId))) return;
  signingOut = signOut;
  if (signOut) window.phone?.loginChanged();
  clearTimeout(timer);
  active?.abort();
  const request = active = new AbortController();
  const deadline = setTimeout(() => request.abort(), 10000);
  try {
    const path = signOut ? `logout?account=${displayedId}` : 'me';
    const response = await fetch(`${login.origin}/v1/${path}`, {
      credentials: 'include', method: signOut ? 'POST' : 'GET', signal: request.signal, redirect: 'error',
    });
    if (request !== active) return;
    if (signOut && (response.ok || [401, 409, 429].includes(response.status))) {
      // A different window may have signed in before the logout reply arrived.
      signingOut = false;
      return resume();
    }
    if (response.status === 401) {
      showAccount(null);
      statusLine.textContent = 'Sign in to see your online computers.';
      list.replaceChildren();
      return;
    }
    if (!response.ok && (signOut || response.status !== 429)) throw new Error();
    const { account, computers } = await response.json();
    if (request !== active) return;
    if (account === null || account?.login) showAccount(account);
    if (!response.ok) {
      // A throttled poll can still confirm the account. Keep its authenticated
      // chat alive, but never use stale presence to establish a connection.
      if (!Number.isSafeInteger(account?.id) || account.id !== displayedId) throw new Error();
      list.replaceChildren();
      empty.hidden = true;
      statusLine.textContent = 'Computer list unavailable. Retrying…';
      timer = setTimeout(refresh, 4000);
      return;
    }
    window.phone?.presence(account.id, computers);
    list.replaceChildren(...computers.map(id => {
      const item = document.createElement('li');
      item.textContent = `Computer ${id.slice(0, 8)}`;
      window.phone?.attach(item, account.id, id);
      return item;
    }));
    empty.hidden = computers.length !== 0;
    statusLine.textContent = '';
  } catch {
    if (request !== active) return;
    window.phone?.suspend();
    list.replaceChildren();
    empty.hidden = true;
    login.hidden = !section.hidden;
    statusLine.textContent = signOut ? 'Could not confirm sign-out. Try again.' : 'Offline. Retrying…';
  } finally {
    clearTimeout(deadline);
    if (signOut) signingOut = false;
  }
  timer = setTimeout(refresh, 4000);
}

function resume() {
  // Another tab may have changed the shared session while this page was hidden.
  window.phone?.suspend();
  displayedId = undefined;
  identity.textContent = '';
  section.hidden = login.hidden = true;
  list.replaceChildren();
  statusLine.textContent = signingOut ? 'Signing out…' : 'Checking sign-in…';
  return refresh();
}

login.onclick = () => window.phone?.loginChanged();
logout.onclick = () => refresh(true);
window.addEventListener('pageshow', resume);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') return resume();
  window.phone?.suspend();
});
window.addEventListener('online', resume);
window.addEventListener('offline', () => window.phone?.suspend());
