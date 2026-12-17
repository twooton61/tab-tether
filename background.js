importScripts('rules.js');

// The icon's popup (popup.html) adds URL rules. After saving one, it asks
// the worker to place the tab, so the move follows the same rules as routing.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'route-tab') return;
  serially(async () => {
    const tab = await chrome.tabs.get(message.tabId).catch(() => null);
    if (!tab || tab.pinned) return;
    void log('route-requested', { tabId: tab.id, windowId: tab.windowId, url: destination(tab) });
    await placeTab(tab, () => true, tab.groupId, false);
  }).then(() => sendResponse({ done: true }));
  return true;
});

// A new ungrouped tab joins the expanded (not collapsed) group in its window.
// If several groups are expanded, it joins the group of the tab that was
// active before it appeared, when that group is one of them.
// The active tab per window lives in session storage, so it survives the
// service worker going to sleep.

// Keep at most one group expanded in each window.
const latestExpansion = new Map();

// Serialize storage updates so overlapping events do not overwrite each other.
let queue = Promise.resolve();
async function retryTabEdits(task) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      // Brave/Chrome temporarily lock tab edits during tab-strip interactions.
      // Retry the whole task so it checks the latest tab and group state again.
      if (!error.message?.includes('Tabs cannot be edited right now') || attempt >= 10) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
const serially = (task) => (queue = queue
  .then(() => retryTabEdits(task))
  .catch((error) => console.error('tab-tether:', error)));

// A short activity log in local storage, so surprising tab placement can be
// traced afterward. The Options page shows it. Logging never blocks or fails
// the work it describes.
const LOG_LIMIT = 300;
let logQueue = Promise.resolve();
function log(event, details = {}) {
  const entry = { at: Date.now(), event, ...details };
  logQueue = logQueue.then(async () => {
    const { activityLog = [] } = await chrome.storage.local.get('activityLog');
    await chrome.storage.local.set({ activityLog: [...activityLog, entry].slice(-LOG_LIMIT) });
  }).catch(() => {});
  return logQueue;
}

const key = (windowId) => `window:${windowId}`;
const routeKey = (tabId) => `route:${tabId}`;
const navigationKey = (tabId) => `navigation:${tabId}`;
const destination = (tab) => tab.pendingUrl || tab.url || '';
const isRoutableUrl = (url) => /^(https?|chrome-extension|chrome|brave):\/\//.test(url);
const isWaitingUrl = (url) => !url || /^(about:blank|chrome:\/\/newtab\/|brave:\/\/newtab\/)$/.test(url);

async function collapseOtherGroups(group, isCurrent = () => true) {
  // Events may be queued while a group is collapsed or removed.
  const current = await chrome.tabGroups.get(group.id).catch(() => null);
  if (!current || current.collapsed) return;
  const expanded = await chrome.tabGroups.query({ windowId: current.windowId, collapsed: false });
  for (const other of expanded) {
    if (!isCurrent()) return;
    if (other.id !== current.id) {
      await chrome.tabGroups.update(other.id, { collapsed: true });
    }
  }
}

function onGroupExpanded(group) {
  if (group.collapsed) return;
  const at = Date.now();
  const request = {};
  latestExpansion.set(group.windowId, request);
  return serially(async () => {
    if (await keepClosedTabGroup(group.windowId, at, group.id)) return;
    await collapseOtherGroups(group, () => latestExpansion.get(group.windowId) === request);
  });
}

// Closing the active tab must not switch groups while its group still has
// tabs. If another group opens right after the close, go back to the nearest
// tab in the closed tab's group and collapse the other group again.
const CLOSE_GUARD_MS = 1000;
const recentCloses = new Map();

async function keepClosedTabGroup(windowId, at, groupId) {
  const closed = recentCloses.get(windowId);
  if (!closed || at - closed.at > CLOSE_GUARD_MS) return false;
  if (groupId === chrome.tabGroups.TAB_GROUP_ID_NONE || groupId === closed.groupId) return false;
  const remaining = await chrome.tabs.query({ windowId, groupId: closed.groupId });
  if (!remaining.length) {
    recentCloses.delete(windowId);
    return false;
  }
  const [active] = await chrome.tabs.query({ active: true, windowId });
  if (active?.groupId !== closed.groupId) {
    const nearest = remaining.find((tab) => tab.index >= closed.index) ?? remaining[remaining.length - 1];
    await chrome.tabs.update(nearest.id, { active: true });
  }
  await chrome.tabGroups.update(closed.groupId, { collapsed: false });
  await collapseOtherGroups({ id: closed.groupId });
  return true;
}

chrome.tabGroups.onUpdated.addListener(onGroupExpanded);
chrome.tabGroups.onCreated.addListener(onGroupExpanded);
// Position changes are not expansions. In particular, tab-strip changes when
// closing tabs must not make another group collapse the one being used.

async function readEntry(windowId) {
  const stored = await chrome.storage.session.get(key(windowId));
  return stored[key(windowId)] ?? {};
}

// Also remember the active tab's group and position, so closing it can keep
// that group open.
async function rememberActive(tab, entry) {
  await chrome.storage.session.set({ [key(tab.windowId)]: {
    previous: entry.current === tab.id ? entry.previous : entry.current,
    current: tab.id,
    groupId: tab.groupId,
    index: tab.index,
  } });
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const at = Date.now();
  return serially(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && await keepClosedTabGroup(windowId, at, tab.groupId)) return;
    await rememberActive(tab ?? { id: tabId, windowId }, await readEntry(windowId));
  });
});

// Seed the record with each window's active tab, so the first external link
// after install or browser start has a source tab.
async function seed() {
  const active = await chrome.tabs.query({ active: true });
  await chrome.storage.session.set(
    Object.fromEntries(active.map((tab) => [key(tab.windowId), { current: tab.id }])),
  );
  const expanded = await chrome.tabGroups.query({ collapsed: false });
  const windowIds = new Set(expanded.map((group) => group.windowId));
  for (const windowId of windowIds) {
    const groups = expanded.filter((group) => group.windowId === windowId);
    const activeTab = active.find((tab) => tab.windowId === windowId);
    const keep = groups.find((group) => group.id === activeTab?.groupId) ?? groups[0];
    await collapseOtherGroups(keep);
  }
}
chrome.runtime.onInstalled.addListener(() => serially(seed));
chrome.runtime.onStartup.addListener(() => serially(seed));

// The browser, not this extension, decides when an outside link gets a new
// window. Log it so the activity log shows where such tabs came from.
chrome.windows.onCreated.addListener((window) => log('window-created', { windowId: window.id, type: window.type }));
chrome.windows.onRemoved.addListener((windowId) =>
  serially(() => {
    void log('window-removed', { windowId });
    latestExpansion.delete(windowId);
    recentCloses.delete(windowId);
    return chrome.storage.session.remove(key(windowId));
  }),
);

async function pickGroup(tab) {
  const expanded = await chrome.tabGroups.query({ windowId: tab.windowId, collapsed: false });
  if (expanded.length <= 1) return expanded[0];

  const entry = await readEntry(tab.windowId);
  const sourceId = entry.current === tab.id ? entry.previous : entry.current;
  const source = sourceId === undefined ? null : await chrome.tabs.get(sourceId).catch(() => null);
  return expanded.find((group) => group.id === source?.groupId);
}

// Chrome may emit onCreated before assigning restored tabs to their saved
// group. Let that operation settle before considering an ungrouped tab ours.
// Wait outside the queue so group and activation events can still run.
const NEW_TAB_SETTLE_MS = 500;
const pendingTabs = new Set();
const placementVersions = new Map();
// Once the browser or user has assigned a group, this is no longer our tab
// to place, even if it becomes ungrouped again before a queued edit runs.
// Remember each tab's URL so initial restore notifications and duplicate URL
// events do not move saved groups. Later navigation can follow explicit rules.
chrome.tabs.onUpdated.addListener((tabId, changes) => {
  if (changes.groupId !== undefined || changes.pinned !== undefined) {
    placementVersions.set(tabId, (placementVersions.get(tabId) ?? 0) + 1);
  }
  const assignedDuringPlacement = pendingTabs.has(tabId)
    && changes.groupId !== undefined && changes.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;
  if (assignedDuringPlacement) {
    pendingTabs.delete(tabId);
  }
  if (changes.url === undefined && changes.groupId === undefined && changes.pinned === undefined) return;
  const version = placementVersions.get(tabId);
  const update = serially(async () => {
    const entry = (await chrome.storage.session.get(routeKey(tabId)))[routeKey(tabId)];
    const previous = (await chrome.storage.session.get(navigationKey(tabId)))[navigationKey(tabId)];
    const manuallyPlaced = entry && (changes.pinned
      || (changes.groupId !== undefined && changes.groupId !== entry.groupId));
    if (manuallyPlaced) {
      await chrome.storage.session.remove(routeKey(tabId));
    }
    if (changes.groupId !== undefined) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const active = tab && await readEntry(tab.windowId);
      if (active?.current === tabId) await rememberActive(tab, active);
    }
    if (changes.url === undefined) {
      // A restored or manually placed blank tab keeps its initial destination.
      if (((assignedDuringPlacement && !entry) || manuallyPlaced) && isWaitingUrl(previous?.url)) {
        await chrome.storage.session.set({ [navigationKey(tabId)]: { ...previous, ignoreFirstUrl: true } });
      }
      return;
    }
    const next = {
      url: changes.url,
      ignoreFirstUrl: isWaitingUrl(changes.url) && Boolean(previous?.ignoreFirstUrl),
    };
    if (!changes.url || !isRoutableUrl(changes.url) || isWaitingUrl(changes.url)
      || pendingTabs.has(tabId) || (previous?.ignoreFirstUrl && !entry) || previous?.url === changes.url || manuallyPlaced) {
      await chrome.storage.session.set({ [navigationKey(tabId)]: next });
      return;
    }
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (current && !current.pinned) {
      await placeTab(current, () => placementVersions.get(tabId) === version, current.groupId, false);
    }
    await chrome.storage.session.remove(routeKey(tabId));
    // Record success after tab edits, so a locked tab strip can retry this URL.
    await chrome.storage.session.set({ [navigationKey(tabId)]: next });
  });
  if (changes.url) return update;
});
chrome.tabs.onRemoved.addListener((tabId, { windowId, isWindowClosing } = {}) => {
  const at = Date.now();
  pendingTabs.delete(tabId);
  placementVersions.delete(tabId);
  return serially(async () => {
    await chrome.storage.session.remove(routeKey(tabId));
    await chrome.storage.session.remove(navigationKey(tabId));
    if (isWindowClosing || windowId === undefined) return;
    const entry = await readEntry(windowId);
    if (entry.current === tabId && entry.groupId !== undefined
      && entry.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
      recentCloses.set(windowId, { groupId: entry.groupId, index: entry.index, at });
    }
  });
});

chrome.tabGroups.onCreated.addListener((group) =>
  log('group-created', { groupId: group.id, windowId: group.windowId, title: group.title }),
);
chrome.tabGroups.onRemoved.addListener((group) =>
  log('group-removed', { groupId: group.id, windowId: group.windowId, title: group.title }),
);

// Move a tab into a group that is open in another window, and follow it there
// when it is the active tab. Close the window it leaves if nothing is left.
async function moveToGroupElsewhere(tab, target) {
  const { id, windowId, active } = tab;
  const moved = await chrome.tabs.move(id, { windowId: target.windowId, index: -1 });
  const joined = await retryTabEdits(async () => {
    const current = await chrome.tabs.get(id).catch(() => null);
    if (current?.windowId !== target.windowId || current.pinned || current.groupId !== moved.groupId) return false;
    await chrome.tabs.group({ groupId: target.id, tabIds: id });
    return true;
  });
  if (joined) {
    if (active) {
      await chrome.windows.update(target.windowId, { focused: true });
      await retryTabEdits(() => chrome.tabs.update(id, { active: true }));
      await retryTabEdits(() => chrome.tabGroups.update(target.id, { collapsed: false }));
    }
  }
  if (!(await chrome.tabs.query({ windowId })).length) {
    // Browsers usually close an emptied window themselves.
    await chrome.windows.remove(windowId).catch(() => {});
  }
  return joined;
}

async function placeTab(tab, isCurrent, expectedGroupId, fallback = true) {
  const version = placementVersions.get(tab.id);
  const url = destination(tab);
  const { urlRules = [] } = await chrome.storage.sync.get('urlRules');
  const rule = UrlRules.firstMatch(urlRules, url);
  const groups = rule ? await chrome.tabGroups.query({}) : [];
  let group = groups.find((candidate) => candidate.windowId === tab.windowId && candidate.title === rule.groupName);
  // Do not duplicate a group that is open in another window either. Browsers
  // save each new group, so a duplicate also adds another saved group.
  const named = rule && !group ? groups.filter((candidate) => candidate.title === rule.groupName) : [];
  const elsewhere = named.find((candidate) => !candidate.collapsed) ?? named[0];
  if (!rule) group = fallback ? await pickGroup(tab) : null;
  // Picking a destination uses async APIs; respect changes during it too.
  const latest = await chrome.tabs.get(tab.id).catch(() => null);
  if (!isCurrent() || !latest || latest.pinned || latest.groupId !== expectedGroupId || placementVersions.get(tab.id) !== version) return;
  if (destination(latest) !== url || latest.windowId !== tab.windowId) {
    return placeTab(latest, isCurrent, expectedGroupId, fallback);
  }
  if (isWaitingUrl(url)) {
    await chrome.storage.session.set({ [routeKey(tab.id)]: { groupId: group?.id ?? expectedGroupId } });
  }
  if (!group && !rule) return;
  const details = { tabId: tab.id, windowId: tab.windowId, groupName: rule?.groupName ?? group.title, url };
  if (!group && elsewhere) {
    const target = await chrome.tabGroups.get(elsewhere.id).catch(() => null);
    if (target?.title === rule.groupName && target.windowId !== tab.windowId) {
      if (await moveToGroupElsewhere(latest, target)) {
        void log('moved-to-other-window', { ...details, groupId: target.id, toWindowId: target.windowId });
      }
      return;
    }
  }
  let groupId = group?.id;
  if (groupId === undefined) {
    groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
    // Once creation succeeds, retry naming separately to avoid creating an
    // extra group if the tab strip temporarily locks between these edits.
    await retryTabEdits(() => chrome.tabGroups.update(groupId, { title: rule.groupName, collapsed: !latest.active }));
    void log('created-group', { ...details, groupId });
  } else if (latest.groupId !== groupId) {
    await chrome.tabs.group({ groupId, tabIds: tab.id });
    void log(rule ? 'joined-rule-group' : 'joined-expanded-group', { ...details, groupId });
  }
  if (rule && latest.active) {
    await retryTabEdits(() => chrome.tabGroups.update(groupId, { collapsed: false }));
  }
}

chrome.tabs.onCreated.addListener(async (tab) => {
  const url = destination(tab);
  void log('tab-created', {
    tabId: tab.id, windowId: tab.windowId, groupId: tab.groupId, openerTabId: tab.openerTabId, url,
  });
  const recorded = serially(() => chrome.storage.session.set({ [navigationKey(tab.id)]: {
    url,
    ignoreFirstUrl: tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && isWaitingUrl(url),
  } }));
  // A link opened from a grouped tab can inherit that group before onCreated.
  // Keep tabs without an opener protected, including reopened saved groups.
  if (tab.pinned || (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && tab.openerTabId === undefined)) return recorded;
  pendingTabs.add(tab.id);
  try {
    await new Promise((resolve) => setTimeout(resolve, NEW_TAB_SETTLE_MS));
    return await serially(async () => {
      if (!pendingTabs.has(tab.id)) return;
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current || current.pinned || current.groupId !== tab.groupId) return;
      const inherited = tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;
      if (inherited) {
        const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
        if (!opener || opener.windowId !== current.windowId || opener.groupId !== current.groupId) return;
      }
      await placeTab(current, () => pendingTabs.has(tab.id), tab.groupId, !inherited);
    });
  } finally {
    pendingTabs.delete(tab.id);
  }
});
