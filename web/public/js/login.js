// Sign-in page: password + authenticator code -> session cookie (set by the server).
const $ = (id) => document.getElementById(id);

fetch('/api/public', { cache: 'no-store' }).then((r) => r.json()).then((p) => {
  document.documentElement.dataset.profile = p.profile;
  $('title').textContent = p.name;
  document.title = `Sign in · ${p.name}`;
}).catch(() => {});

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('err');
  err.hidden = true;
  $('go').disabled = true;
  $('go').textContent = 'Checking…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password: $('password').value, code: $('code').value.replace(/\s/g, '') }),
    });
    if (res.ok) { location.replace('/'); return; }
    const body = await res.json().catch(() => ({}));
    err.textContent = body.error || `Sign-in failed (${res.status})`;
    err.hidden = false;
    $('code').value = '';
    $('code').focus();
  } catch {
    err.textContent = navigator.onLine ? 'Could not reach PWIS.' : 'You are offline.';
    err.hidden = false;
  } finally {
    $('go').disabled = false;
    $('go').textContent = 'Sign in';
  }
});
