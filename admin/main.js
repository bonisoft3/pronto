import { showAnalytics } from './analytics.js';

const status = document.querySelector('#status');
const entry = document.querySelector('#entry');
const analytics = document.querySelector('#analytics');
const flags = document.querySelector('#flags');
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
  flags.hidden = true;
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
  for (const button of document.querySelectorAll('button, select, textarea')) button.disabled = true;
  try { await work(); } catch (error) {
    try { await failure(error); } catch (fault) { say(fault.message, true); }
  }
  finally { busy = false; for (const button of document.querySelectorAll('button, select, textarea')) button.disabled = false; }
}
function variantEditor(flag, variant) {
  const form = document.createElement('form');
  const group = document.createElement('fieldset');
  const legend = document.createElement('legend');
  legend.textContent = `${flag.key} · ${variant}`;
  group.append(legend);
  form.append(group);

  const overridden = Object.hasOwn(flag.value_overrides, variant);
  const value = overridden ? flag.value_overrides[variant] : flag.declared_values[variant];
  const fields = typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0
    ? Object.entries(value) : null;
  const inputs = (fields ?? [['Value', value]]).map(([name, initial]) => {
    const label = document.createElement('label');
    label.textContent = name;
    const input = document.createElement('textarea');
    input.rows = 1;
    input.value = typeof initial === 'string' ? initial : JSON.stringify(initial);
    input.addEventListener('input', () => input.setCustomValidity(''));
    label.append(input);
    group.append(label);
    return { name, initial, input };
  });

  const update = value => saveFlag(form, { key: flag.key, variant, value });
  const save = document.createElement('button');
  save.textContent = 'Save value';
  group.append(save);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const entries = [];
    for (const { name, initial, input } of inputs) {
      let edited = input.value;
      if (typeof initial !== 'string') {
        try { edited = JSON.parse(input.value); }
        catch (error) {
          input.setCustomValidity(error.message);
          input.reportValidity();
          return;
        }
      }
      if (!fields && edited === null) {
        input.setCustomValidity('Use Restore release value to clear an override.');
        input.reportValidity();
        return;
      }
      entries.push([name, edited]);
    }
    action(() => update(fields ? Object.fromEntries(entries) : entries[0][1]));
  });
  if (overridden) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Restore release value';
    clear.addEventListener('click', () => action(() => update(null)));
    group.append(clear);
  }
  return form;
}
function selectionEditor(flag) {
  const form = document.createElement('form');
  const label = document.createElement('label');
  label.textContent = flag.key;
  const select = document.createElement('select');
  select.add(new Option(`Deployment default (${flag.deployment_default})`));
  for (const variant of flag.variants) select.add(new Option(variant, variant));
  select.selectedIndex = flag.override_variant === null ? 0 : flag.variants.indexOf(flag.override_variant) + 1;
  label.append(select);
  const detail = document.createElement('span');
  detail.textContent = `File: ${flag.declared} · Live: ${flag.override_variant ?? flag.deployment_default}`;
  const save = document.createElement('button');
  save.textContent = 'Apply';
  form.append(label, detail, save);
  form.addEventListener('submit', event => {
    event.preventDefault();
    action(() => saveFlag(form, { key: flag.key, variant: select.selectedIndex === 0 ? null : select.value }));
  });
  return form;
}
async function flagRows(change) {
  const response = await fetch('/auth/admin/flags', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
  });
  if (response.status === 400) throw Object.assign(new Error((await response.json()).error), { status: 400 });
  if (!response.ok) throw Object.assign(new Error(`Feature flags unavailable (${response.status}).`), { status: response.status });
  return (await response.json()).rows;
}
async function saveFlag(form, change) {
  let rows;
  try { rows = await flagRows(change); }
  catch (error) {
    if (error.status !== 400) throw error;
    say(error.message, true);
    return;
  }
  const flag = rows.find(row => row.key === change.key);
  form.replaceWith(Object.hasOwn(change, 'value') ? variantEditor(flag, change.variant) : selectionEditor(flag));
  say('Flag saved.');
}
async function showFlags() {
  const rows = await flagRows({});
  const list = document.querySelector('#flag-list');
  list.replaceChildren();
  for (const flag of rows) {
    list.append(selectionEditor(flag));
    for (const variant of flag.variants) list.append(variantEditor(flag, variant));
  }
  flags.hidden = false;
}
async function load() {
  entry.replaceChildren();
  analytics.hidden = true;
  conversions.hidden = true;
  flags.hidden = true;
  document.querySelector('#range').textContent = '';
  say('Reading analytics…');
  if (document.body.hasAttribute('data-flags')) await showFlags();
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
