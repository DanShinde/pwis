// /setup: makes the three sign-in secrets in the browser (nothing is sent).
import { hashPassword, toBase32, totpAt } from './otp.js';

const $ = (id) => document.getElementById(id);
let secret = '';

$('make').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('err');
  err.hidden = true;
  const pw = $('pw1').value;
  if (pw.length < 12) { err.textContent = 'Use at least 12 characters.'; err.hidden = false; return; }
  if (pw !== $('pw2').value) { err.textContent = 'The two passwords differ.'; err.hidden = false; return; }
  const profile = new FormData($('make')).get('profile');
  $('go').disabled = true;
  $('go').textContent = 'Working…';
  const hash = await hashPassword(pw);
  secret = toBase32(crypto.getRandomValues(new Uint8Array(20)));
  const session = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const label = encodeURIComponent(`PWIS ${profile === 'work' ? 'Work' : 'Personal'}`);
  $('otpauth').href = `otpauth://totp/${label}?secret=${secret}&issuer=PWIS&algorithm=SHA1&digits=6&period=30`;
  $('key').textContent = secret.match(/.{1,4}/g).join(' ');
  $('o-hash').textContent = hash;
  $('o-totp').textContent = secret;
  $('o-session').textContent = session;
  $('env-name').textContent = profile;
  document.documentElement.dataset.profile = profile;
  $('step2').hidden = false;
  $('step3').hidden = false;
  $('pw1').value = '';
  $('pw2').value = '';
  $('go').disabled = false;
  $('go').textContent = 'Create new keys';
  $('step2').scrollIntoView({ behavior: 'smooth' });
});

$('code').addEventListener('input', async () => {
  const c = $('code').value.replace(/\s/g, '');
  const out = $('test-out');
  if (c.length < 6) { out.textContent = ''; return; }
  const step = Math.floor(Date.now() / 30000);
  const ok = (await Promise.all([step - 1, step, step + 1].map((s) => totpAt(secret, s)))).includes(c);
  out.textContent = ok ? 'That code matches. The app is set up.' : 'That code does not match. Check the phone clock and the key.';
  out.style.color = ok ? 'var(--ok)' : '#ffb3b3';
});
$('test').addEventListener('submit', (e) => e.preventDefault());

$('copy-all').addEventListener('click', async () => {
  const text = ['WEB_PASSWORD_HASH', 'WEB_TOTP_SECRET', 'WEB_SESSION_SECRET']
    .map((k, i) => `${k}=${[$('o-hash'), $('o-totp'), $('o-session')][i].textContent}`).join('\n');
  try { await navigator.clipboard.writeText(text); $('copy-all').textContent = 'Copied'; } catch { $('copy-all').textContent = 'Select and copy each value instead'; }
});

fetch('/api/public').then((r) => r.json()).then((p) => {
  const radio = document.querySelector(`input[name=profile][value=${p.profile}]`);
  if (radio) radio.checked = true;
  document.documentElement.dataset.profile = p.profile;
}).catch(() => {});
