const login = document.querySelector('#login');
const statusLine = document.querySelector('#status');
const identity = document.querySelector('#account');
const section = document.querySelector('section');
const logout = document.querySelector('button');
const list = document.querySelector('ul');
const empty = document.querySelector('#empty');
let timer;
let active;

function showAccount(account) {
  identity.textContent = account ? `Signed in as @${account.login}` : '';
  login.hidden = Boolean(account);
  section.hidden = !account;
}

async function refresh(signOut = false) {
  clearTimeout(timer);
  active?.abort();
  const request = active = new AbortController();
  const deadline = setTimeout(() => request.abort(), 10000);
  try {
    const response = await fetch(`${login.origin}/v1/${signOut ? 'logout' : 'me'}`, {
      credentials: 'include', method: signOut ? 'POST' : 'GET', signal: request.signal, redirect: 'error',
    });
    if (request !== active) return;
    if (response.status === 401 || (signOut && response.ok)) {
      showAccount(null);
      statusLine.textContent = 'Sign in to see your online computers.';
      list.replaceChildren();
      return;
    }
    if (!response.ok && (signOut || response.status !== 429)) throw new Error();
    const { account, computers } = await response.json();
    if (request !== active) return;
    if (account === null || account?.login) showAccount(account);
    if (!response.ok) throw new Error();
    list.replaceChildren(...computers.map(id => {
      const item = document.createElement('li');
      item.textContent = `Computer ${id.slice(0, 8)}`;
      return item;
    }));
    empty.hidden = computers.length !== 0;
    statusLine.textContent = '';
  } catch {
    if (request !== active) return;
    list.replaceChildren();
    empty.hidden = true;
    login.hidden = !section.hidden;
    statusLine.textContent = signOut ? 'Could not confirm sign-out. Try again.' : 'Presence unavailable. Retrying…';
  } finally {
    clearTimeout(deadline);
  }
  timer = setTimeout(refresh, 4000);
}

logout.onclick = () => refresh(true);
window.addEventListener('pageshow', () => refresh());
