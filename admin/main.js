import { showAnalytics } from './analytics.js';

const status = document.querySelector('#status');
const entry = document.querySelector('#entry');
const analytics = document.querySelector('#analytics');
const conversions = document.querySelector('#conversions');
const signout = document.querySelector('#signout');
const refresh = document.querySelector('#refresh');
const windows = document.querySelector('#window');
const controls = document.querySelector('#controls');
let busy = false;
const say = (text, error = false) => { status.textContent = text; status.toggleAttribute('data-error', error); };
const label = (provider) => `Continue with ${provider === 'email' ? 'email' : provider[0].toUpperCase() + provider.slice(1)}`;
function link(text, href) {
  const a = document.createElement('a');
  a.className = 'button'; a.textContent = text; a.href = href;
  entry.append(a);
}
// The app's own sign-in, brought back here: its redirect ways, and the app
// itself for a way that signs in by its own button there.
async function signin() {
  signout.hidden = true;
  controls.hidden = true;
  say('Sign in to this app with your operator account.');
  const response = await fetch('/auth/oidc');
  if (!response.ok) throw new Error(`Sign-in ways unavailable (${response.status}).`);
  const { providers, credential } = await response.json();
  for (const provider of providers) if (!Object.hasOwn(credential, provider)) link(label(provider), `/auth/oidc/${encodeURIComponent(provider)}/start?return=%2Fadmin`);
  link('Sign in from the app', '/');
}
async function failure(error) {
  analytics.hidden = true;
  conversions.hidden = true;
  if (error.status === 401) return signin();
  signout.hidden = false;
  controls.hidden = error.status === 403;
  if (error.status === 403) say('This account does not have Admin access.', true);
  else say(error.message, true);
  const retry = document.createElement('button');
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => action(load));
  entry.append(retry);
}
async function action(work) {
  if (busy) return;
  busy = true;
  for (const button of document.querySelectorAll('button, select')) button.disabled = true;
  try { await work(); } catch (error) {
    try { await failure(error); } catch (fault) { say(fault.message, true); }
  }
  finally { busy = false; for (const button of document.querySelectorAll('button, select')) button.disabled = false; }
}
async function load() {
  entry.replaceChildren();
  analytics.hidden = true;
  conversions.hidden = true;
  document.querySelector('#range').textContent = '';
  say('Reading analytics…');
  await showAnalytics(Number(windows.value), () => { analytics.hidden = false; signout.hidden = false; controls.hidden = false; });
  analytics.hidden = false;
  say('Analytics ready.');
}
signout.addEventListener('click', () => action(async () => {
  const response = await fetch('/auth/signout', { method: 'POST' });
  if (!response.ok) throw new Error(`Sign out failed (${response.status}).`);
  localStorage.removeItem('pronto-token'); location.reload();
}));
refresh.addEventListener('click', () => action(load));
windows.addEventListener('change', () => action(load));
action(load);
