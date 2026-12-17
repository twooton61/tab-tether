// The extension icon's popup: add a URL wildcard for the current tab to a
// group's rules, and optionally move the tab there now.
const $ = (selector) => document.querySelector(selector);
// Approximate colors of the browser's tab group swatches.
const COLORS = {
  grey: '#9aa0a6', blue: '#8ab4f8', red: '#f28b82', yellow: '#fdd663', green: '#81c995',
  pink: '#ff8bcb', purple: '#c58af9', cyan: '#78d9ec', orange: '#fcad70',
};
let tab;
let url = '';
let rules = [];

function setStatus(text, error = false) {
  $('#status').textContent = text;
  $('#status').dataset.error = String(error);
}
function setHint(text, level = '') {
  $('#hint').textContent = text;
  $('#hint').dataset.level = level;
}
function selectedGroup() {
  const choice = document.querySelector('input[name=group]:checked');
  if (!choice) return '';
  return choice.id === 'new-group' ? $('#new-name').value.trim() : choice.value;
}

function showCurrent() {
  const match = UrlRules.firstMatch(rules, url);
  const text = $('#current-text');
  $('#current').classList.toggle('matched', Boolean(match));
  if (!match) {
    text.textContent = 'No rule matches this URL yet.';
    return;
  }
  const pattern = document.createElement('code');
  pattern.textContent = match.pattern;
  text.replaceChildren(`In “${match.groupName}” via `, pattern);
}

function showPresets(presets) {
  const container = $('#presets');
  const preferred = presets.length > 2 ? 1 : 0;
  presets.forEach((preset, index) => {
    const label = document.createElement('label');
    label.title = preset.pattern;
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'preset', checked: index === preferred });
    input.addEventListener('change', () => {
      $('#pattern').value = preset.pattern;
      validate();
    });
    const name = document.createElement('span');
    name.textContent = preset.label;
    label.append(input, name);
    container.append(label);
  });
  $('#pattern').value = presets[preferred].pattern;
}

function showGroups(openGroups, tabGroupTitle) {
  const container = $('#groups');
  const counts = new Map(rules.map((rule) => [rule.groupName.trim(), UrlRules.parsePatterns(rule.patterns).length]));
  // Rule groups in priority order, then open groups that have no rules yet.
  const names = [...new Set([
    ...rules.map((rule) => rule.groupName.trim()),
    ...openGroups.map((group) => group.title).filter(Boolean),
  ])].filter(Boolean);
  const colorOf = (name) => {
    const open = openGroups.filter((group) => group.title === name);
    const group = open.find((candidate) => candidate.windowId === tab.windowId) ?? open[0];
    return COLORS[group?.color] ?? COLORS.grey;
  };
  for (const name of names) {
    const label = document.createElement('label');
    label.className = 'group';
    label.style.setProperty('--chip', colorOf(name));
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'group', value: name });
    const chip = Object.assign(document.createElement('span'), { className: 'chip', textContent: name, title: name });
    const count = counts.get(name);
    const meta = Object.assign(document.createElement('span'), {
      className: 'meta',
      textContent: count === undefined ? 'No rules yet' : `${count} wildcard${count === 1 ? '' : 's'}`,
    });
    label.append(input, chip, meta);
    container.append(label);
  }
  // Suggest the tab's own group, then the group its URL already routes to.
  const suggested = [tabGroupTitle, UrlRules.firstMatch(rules, url)?.groupName].find((name) => name && names.includes(name));
  const radio = [...container.querySelectorAll('input')].find((input) => input.value === suggested);
  if (radio) {
    radio.checked = true;
    radio.nextElementSibling.nextElementSibling.textContent += ' · suggested';
  }
  if (!names.length) $('#new-group').checked = true;
}

// Check the choice before saving, and explain anything that would stop the
// new wildcard from working.
function validate() {
  const name = selectedGroup();
  const pattern = $('#pattern').value.trim();
  const save = $('#save');
  const move = $('#move');
  save.textContent = name ? `Add to ${name}` : 'Add';
  $('#move-label').textContent = name ? `Move this tab into ${name} now` : 'Move this tab now';
  save.disabled = true;
  move.disabled = true;
  setStatus('');
  if (!pattern) return setHint('Enter a URL wildcard.', 'error');
  let matches;
  try {
    matches = UrlRules.compile(pattern);
  } catch (error) {
    return setHint(error.message, 'error');
  }
  if (!name) return setHint('Pick a group or name a new one.');
  const group = rules.find((rule) => rule.groupName.trim() === name);
  if (group && UrlRules.parsePatterns(group.patterns).some((entry) => entry.enabled && entry.pattern === pattern)) {
    return setHint(`“${name}” already has this wildcard.`, 'warn');
  }
  const coversTab = matches(url);
  if (coversTab) {
    const winner = UrlRules.firstMatch(UrlRules.addPattern(rules, name, pattern, 'new'), url);
    if (winner?.groupName !== name) {
      return setHint(`“${winner.groupName}” is higher in the list and ${winner.pattern} also matches this tab. Reorder groups in All rules.`, 'warn');
    }
  }
  save.disabled = false;
  move.disabled = !coversTab || tab.pinned;
  if (!coversTab) return setHint('This wildcard does not match this tab, so the tab stays put.', 'warn');
  setHint(tab.pinned ? 'Pinned tabs stay put.' : '');
}

async function save(event) {
  event.preventDefault();
  const name = selectedGroup();
  const pattern = $('#pattern').value.trim();
  const move = !$('#move').disabled && $('#move').checked;
  $('#save').disabled = true;
  try {
    // Read again in case the rules changed while the popup was open.
    const { urlRules = [] } = await chrome.storage.sync.get('urlRules');
    await chrome.storage.sync.set({ urlRules: UrlRules.addPattern(urlRules, name, pattern, crypto.randomUUID()) });
  } catch (error) {
    setStatus(`Could not save the rule: ${error.message}`, true);
    $('#save').disabled = false;
    return;
  }
  if (move) {
    // The tab may move to another window, which closes this popup.
    await chrome.runtime.sendMessage({ type: 'route-tab', tabId: tab.id }).catch(() => {});
  }
  $('#done-title').textContent = `Added to ${name}`;
  $('#done-pattern').textContent = pattern;
  $('#done-text').textContent = move
    ? `Tab moved. Future matches join ${name} automatically.`
    : `Future matches join ${name} automatically.`;
  $('#add').hidden = true;
  $('#done').hidden = false;
  $('#close').focus();
}

document.querySelectorAll('[data-open-rules]').forEach((button) => button.addEventListener('click', () => {
  chrome.runtime.openOptionsPage().finally(() => window.close());
}));
$('#close').addEventListener('click', () => window.close());
$('#add').addEventListener('submit', save);
$('#add').addEventListener('change', validate);
$('#pattern').addEventListener('input', () => {
  document.querySelectorAll('input[name=preset]').forEach((input) => { input.checked = false; });
  validate();
});
$('#new-name').addEventListener('input', () => {
  $('#new-group').checked = true;
  validate();
});

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  url = tab ? tab.pendingUrl || tab.url || '' : '';
  const presets = UrlRules.suggest(url);
  if (!presets.length) {
    $('#unsupported').hidden = false;
    return;
  }
  const [{ urlRules = [] }, openGroups, tabGroup] = await Promise.all([
    chrome.storage.sync.get('urlRules'),
    chrome.tabGroups.query({}),
    tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE ? null : chrome.tabGroups.get(tab.groupId).catch(() => null),
  ]);
  rules = UrlRules.toGroups(urlRules);
  showCurrent();
  showPresets(presets);
  showGroups(openGroups, tabGroup?.title);
  $('#add').hidden = false;
  validate();
})().catch((error) => {
  $('#add').hidden = false;
  setStatus(`Could not load: ${error.message}`, true);
});
