import { enrollPasskey, loginCeremony, postJson, requireIdentity, withStepUp } from '../../omnishell/interpreter/signin.js';

const status = document.querySelector('#status');
const entry = document.querySelector('#entry');
const analytics = document.querySelector('#analytics');
const signout = document.querySelector('#signout');
const refresh = document.querySelector('#refresh');
const adopt = (session) => localStorage.setItem('pronto-token', JSON.stringify(session));
let query = null;
let busy = false;
const say = (text, error = false) => { status.textContent = text; status.toggleAttribute('data-error', error); };
const failure = (error) => {
  analytics.hidden = true;
  if (['NotAllowedError', 'AbortError'].includes(error.name)) say('Verification cancelled. Your access has not changed.');
  else if (error.status === 403) say('This account does not have Admin access.', true);
  else say(error.message, true);
  if (!entry.querySelector('[data-retry]')) { button('Try again', enter); entry.lastElementChild.dataset.retry = ''; }
  if ([401, 409].includes(error.status) && !entry.querySelector('a')) emailLink();
};
async function action(work) {
  if (busy) return;
  busy = true;
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  try { await work(); } catch (error) { failure(error); }
  finally { busy = false; for (const button of document.querySelectorAll('button')) button.disabled = false; }
}
function button(label, work) {
  const button = document.createElement('button');
  button.textContent = label;
  button.addEventListener('click', () => action(work));
  entry.append(button);
}
function emailLink() {
  const email = document.createElement('a');
  email.className = 'button'; email.textContent = 'Continue with email';
  email.href = '/auth/oidc/email/start?return=%2Fadmin'; entry.append(email);
}
function login() {
  say('Sign in with the email configured for this app, or an enrolled passkey.');
  emailLink();
  button('Use a passkey', async () => { adopt(await loginCeremony('/auth')); await enter(); });
}
async function load() {
  analytics.hidden = true;
  say('Reading analytics…');
  const access = await postJson('/auth/admin', {});
  query ??= (await import(new URL('./analytics.js', import.meta.url).href)).showAnalytics;
  await query(access.asOf, () => { analytics.hidden = false; });
  analytics.hidden = false;
  say('Analytics ready.');
}
async function enter() {
  entry.replaceChildren(); analytics.hidden = true;
  let facts;
  try { facts = await postJson('/auth/admin/status', {}); }
  catch (error) {
    if (error.status === 401) { signout.hidden = true; login(); return; }
    signout.hidden = false; throw error;
  }
  signout.hidden = false;
  if (!facts.passkey && !facts.setupRecent) {
    say('Sign in again with email before setting up your passkey.');
    emailLink();
  } else if (!facts.enrolled) {
    say('Set up Admin access for this verified account.');
    button('Set up Admin', async () => { await withStepUp('/auth', () => postJson('/auth/admin/enter', {}), adopt); await enter(); });
  } else if (!facts.passkey) {
    say('Create a passkey to protect access to your analytics.');
    button('Create a passkey', async () => { await enrollPasskey('/auth'); await enter(); });
  } else if (!facts.recent) {
    say('Confirm your passkey to open analytics.');
    button('Confirm access', async () => { await requireIdentity('/auth', { level: 'strong', maxAge: '10m' }, adopt); await enter(); });
  } else await load();
}
signout.addEventListener('click', () => action(async () => {
  const response = await fetch('/auth/signout', { method: 'POST' });
  if (!response.ok) throw new Error(`Sign out failed (${response.status}).`);
  localStorage.removeItem('pronto-token'); location.reload();
}));
refresh.addEventListener('click', () => action(enter));
action(enter);
