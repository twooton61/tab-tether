const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../background.js'), 'utf8');

function setup(initialGroups, activeTabs = [], { editFailures = 0, holdSettling = false, rules = [], session = {}, known = [] } = {}) {
  const groups = new Map(initialGroups.map((group) => [group.id, { ...group }]));
  const tabs = new Map();
  const tabsInWindow = (windowId) => [...tabs.values()].filter((tab) => tab.windowId === windowId);
  const insertTab = (tab, windowId, index) => {
    const existing = tabs.get(tab.id) === tab;
    for (const other of tabs.values()) {
      if (other === tab) continue;
      if (existing && other.windowId === tab.windowId && other.index > tab.index) other.index--;
      if (other.windowId === windowId && other.index >= index) other.index++;
    }
    Object.assign(tab, { windowId, index });
    tabs.set(tab.id, tab);
  };
  const addTab = (tab) => insertTab({ ...tab }, tab.windowId, tab.index ?? tabsInWindow(tab.windowId).length);
  activeTabs.forEach(addTab);
  const storage = { ...session };
  const synced = { urlRules: rules };
  const local = { knownGroups: known };
  const badges = new Map();
  const popups = [];
  const joined = [];
  const errors = [];
  const settling = [];
  const clock = { now: 0 };
  const windowChanges = [];
  const removedWindows = [];
  const edit = () => {
    if (editFailures-- > 0) {
      throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    }
  };
  const event = (before = () => {}) => {
    const listeners = [];
    return {
      addListener: (listener) => listeners.push(listener),
      emit: (...args) => {
        before(...args);
        return Promise.all(listeners.map((listener) => listener(...args)));
      },
    };
  };
  const chrome = {
    storage: { sync: {
      get: async (key) => ({ [key]: synced[key] }),
      set: async (entries) => Object.assign(synced, entries),
    }, local: {
      get: async (key) => ({ [key]: local[key] }),
      set: async (entries) => Object.assign(local, entries),
    }, session: {
      get: async (key) => ({ [key]: storage[key] }),
      set: async (entries) => Object.assign(storage, entries),
      remove: async (key) => { delete storage[key]; },
    } },
    tabs: {
      onActivated: event(), onCreated: event(addTab),
      onUpdated: event((id, changes) => {
        const tab = tabs.get(id);
        if (changes.url !== undefined) delete tab.pendingUrl;
        Object.assign(tab, changes);
      }),
      onRemoved: event((id) => tabs.delete(id)),
      query: async (filter) => {
        const matches = (tab) => Object.entries(filter).every(([key, value]) => tab[key] === value);
        const live = [...tabs.values()].filter(matches).sort((a, b) => a.index - b.index);
        if (!filter.active) return live;
        // Tests that track activation through tabs.update use live tab state.
        return live.length ? live : activeTabs;
      },
      update: async (id, changes) => {
        edit();
        const tab = tabs.get(id);
        if (changes.active) {
          for (const other of tabs.values()) {
            if (other.windowId === tab.windowId) other.active = false;
          }
        }
        Object.assign(tab, changes);
        if (changes.active) {
          // The browser expands a collapsed group when one of its tabs becomes active.
          const owner = groups.get(tab.groupId);
          if (owner?.collapsed) {
            owner.collapsed = false;
            void chrome.tabGroups.onUpdated.emit({ ...owner });
          }
          void chrome.tabs.onActivated.emit({ tabId: id, windowId: tab.windowId });
        }
        return { ...tab };
      },
      get: async (id) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('Tab removed');
        return tab;
      },
      move: async (id, { windowId = tabs.get(id).windowId, index }) => {
        edit();
        const tab = tabs.get(id);
        const crossWindow = windowId !== tab.windowId;
        if (index === -1) index = tabsInWindow(windowId).filter((other) => other !== tab).length;
        insertTab(tab, windowId, index);
        if (crossWindow) Object.assign(tab, { groupId: -1, active: false });
        return { ...tab };
      },
      group: async (args) => {
        edit();
        joined.push(JSON.parse(JSON.stringify(args)));
        const groupId = args.groupId ?? Math.max(0, ...groups.keys()) + 1;
        if (!groups.has(groupId)) {
          groups.set(groupId, { id: groupId, windowId: args.createProperties.windowId, collapsed: false });
          void chrome.tabGroups.onCreated.emit({ ...groups.get(groupId) });
        }
        const tab = tabs.get(args.tabIds);
        const members = tabsInWindow(tab.windowId).filter((other) => other.groupId === groupId);
        if (members.length && tab.groupId !== groupId) {
          // Chromium adds from the left at the start and from the right at the end.
          const first = Math.min(...members.map((other) => other.index));
          const last = Math.max(...members.map((other) => other.index));
          insertTab(tab, tab.windowId, tab.index < first ? first - 1 : last + 1);
        }
        tab.groupId = groupId;
        void chrome.tabs.onUpdated.emit(args.tabIds, { groupId });
        return groupId;
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      onUpdated: event(), onCreated: event(), onMoved: event(), onRemoved: event(),
      get: async (id) => {
        if (!groups.has(id)) throw new Error('Group removed');
        return { ...groups.get(id) };
      },
      query: async (filter) => [...groups.values()]
        .filter((group) => Object.entries(filter).every(([key, value]) => group[key] === value))
        .map((group) => ({ ...group })),
      update: async (id, changes) => {
        edit();
        const group = groups.get(id);
        Object.assign(group, changes);
        // Browser events are dispatched without waiting for listener promises.
        void chrome.tabGroups.onUpdated.emit({ ...group });
        return { ...group };
      },
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async ({ tabId, text }) => { badges.set(tabId, { ...badges.get(tabId), text }); },
      setTitle: async ({ tabId, title }) => { badges.set(tabId, { ...badges.get(tabId), title }); },
      setPopup: async ({ tabId, popup }) => { badges.set(tabId, { ...badges.get(tabId), popup }); },
      openPopup: async ({ windowId }) => { popups.push(windowId); },
    },
    runtime: {
      onInstalled: event(), onStartup: event(), openOptionsPage: async () => {},
      getManifest: () => ({ action: { default_title: 'Open URL rules', default_popup: 'popup.html' } }),
      onMessage: event(),
    },
    windows: {
      onCreated: event(), onRemoved: event(),
      update: async (id, changes) => { windowChanges.push({ id, ...changes }); },
      remove: async (id) => {
        if ([...tabs.values()].some((tab) => tab.windowId === id)) throw new Error('Window has tabs');
        removedWindows.push(id);
      },
    },

  };
  const context = vm.createContext({
    chrome, URL, Date: { now: () => clock.now },
    importScripts: () => vm.runInContext(fs.readFileSync(require.resolve('../rules.js'), 'utf8'), context),
    setTimeout: (callback, delay) => {
      if (holdSettling && delay === 500) {
        settling.push(callback);
        return;
      }
      return setTimeout(callback, 0);
    },
    console: { error: (...args) => errors.push(args) },
  });
  vm.runInContext(source, context);
  return {
    chrome, groups, tabs, joined, errors, settling, synced, local, badges, popups, clock,
    windowChanges, removedWindows,
    expanded: (windowId) => [...groups.values()]
      .filter((group) => group.windowId === windowId && !group.collapsed).map((group) => group.id),
  };
}

const group = (id, windowId = 1, collapsed = false) => ({ id, windowId, collapsed });

test('expanding a group collapses peers only in its own window', async () => {
  const app = setup([group(1), group(2), group(3, 2)]);
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.expanded(2), [3]);
});

test('creating an expanded group collapses its peers', async () => {
  const app = setup([group(1), group(2)]);
  await app.chrome.tabGroups.onCreated.emit(group(2));
  assert.deepEqual(app.expanded(1), [2]);
});

test('group position changes leave expansion states alone', async () => {
  // Even if multiple groups are expanded, rearranging the tab strip does not
  // express an intent to switch groups.
  const app = setup([group(1), group(2), group(3, 1, true), group(4, 2)]);
  for (const moved of [group(2), group(3, 1, true), group(1)]) {
    await app.chrome.tabGroups.onMoved.emit(moved);
  }
  assert.deepEqual(app.expanded(1), [1, 2]);
  assert.deepEqual(app.expanded(2), [4]);
  assert.deepEqual(app.errors, []);
});

test('group movement cannot supersede an expansion waiting for a tab edit', async () => {
  const app = setup([group(1), group(2)], [], { editFailures: 1 });
  const expansion = app.chrome.tabGroups.onUpdated.emit(group(2));
  await new Promise(setImmediate);
  await app.chrome.tabGroups.onMoved.emit(group(1));
  await expansion;
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('rapid expansions keep the most recently expanded group', async () => {
  const app = setup([group(1), group(2), group(3)]);
  await Promise.all([
    app.chrome.tabGroups.onUpdated.emit(group(2)),
    app.chrome.tabGroups.onUpdated.emit(group(3)),
  ]);
  assert.deepEqual(app.expanded(1), [3]);
});

test('collapsed and removed groups do not collapse other groups', async () => {
  const app = setup([group(1), group(2, 1, true)]);
  await app.chrome.tabGroups.onUpdated.emit(group(2, 1, true));
  await app.chrome.tabGroups.onUpdated.emit(group(99));
  assert.deepEqual(app.expanded(1), [1]);
  app.groups.get(1).collapsed = true;
  await app.chrome.tabGroups.onUpdated.emit(group(1, 1, true));
  assert.deepEqual(app.expanded(1), []);
});

test('stale expansion events do not reopen a group that is now collapsed', async () => {
  const app = setup([group(1), group(2, 1, true)]);
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.deepEqual(app.expanded(1), [1]);
});

test('install and startup normalize windows, preferring the active tab group', async () => {
  for (const name of ['onInstalled', 'onStartup']) {
    const app = setup(
      [group(1), group(2), group(3, 2), group(4, 2), group(5, 3, true)],
      [{ id: 10, windowId: 1, groupId: 2 }, { id: 20, windowId: 2, groupId: -1 }],
    );
    await app.chrome.runtime[name].emit();
    assert.deepEqual(app.expanded(1), [2]);
    assert.deepEqual(app.expanded(2), [3]);
    assert.deepEqual(app.expanded(3), []);
  }
});

test('new tabs join the sole expanded group after switching groups', async () => {
  for (const url of ['chrome://newtab/', 'brave://newtab/', 'https://example.com', '']) {
    const app = setup([group(1), group(2)]);
    await app.chrome.tabGroups.onUpdated.emit(group(2));
    await app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1, url });
    assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
  }
});

test('already grouped tabs and tabs in windows without an expanded group stay put', async () => {
  const app = setup([group(1), group(2, 2, true)]);
  await app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: 1 });
  await app.chrome.tabs.onCreated.emit({ id: 11, windowId: 2, groupId: -1 });
  assert.deepEqual(app.joined, []);
});

test('saved groups restored after tab creation keep all their tabs', async () => {
  // Also cover a saved group containing just one tab and a collapsed group.
  for (const count of [1, 3]) {
    for (const collapsed of [false, true]) {
      const app = setup([group(1)], [], { holdSettling: true });
      const pending = Array.from({ length: count }, (_, index) =>
        app.chrome.tabs.onCreated.emit({ id: 10 + index, windowId: 1, groupId: -1 }));
      await new Promise(setImmediate);
      assert.deepEqual(app.joined, []);
      assert.equal(app.settling.length, count);

      // The browser creates the group and assigns membership in a later turn.
      app.groups.set(2, group(2, 1, collapsed));
      for (let index = 0; index < count; index++) app.tabs.get(10 + index).groupId = 2;
      await app.chrome.tabGroups.onCreated.emit(group(2, 1, collapsed));
      for (const resume of app.settling) resume();
      await Promise.all(pending);

      assert.deepEqual(app.joined, []);
      assert.equal(app.groups.has(2), true);
      assert.deepEqual(app.expanded(1), collapsed ? [1] : [2]);
      assert.deepEqual(app.errors, []);
    }
  }
});

test('group assignment cancels pending placement even if the tab is later ungrouped', async () => {
  const app = setup([group(1)], [], { holdSettling: true });
  const pending = app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  await app.chrome.tabs.onUpdated.emit(10, { groupId: 2 });
  await app.chrome.tabs.onUpdated.emit(10, { groupId: -1 });
  app.settling[0]();
  await pending;
  assert.deepEqual(app.joined, []);
  assert.deepEqual(app.errors, []);
});

test('a saved group restored during a tab-edit retry keeps both groups', async () => {
  const app = setup([group(1, 1, false)], [], { holdSettling: true });
  const original = app.chrome.tabs.group;
  let attempts = 0;
  app.chrome.tabs.group = async (args) => {
    if (attempts++ === 0) {
      // The browser finishes restoring SmartPath while Oodle's attempted
      // edit is locked. The retry must not take SmartPath's restored tab.
      app.groups.set(2, group(2));
      await app.chrome.tabs.onUpdated.emit(10, { groupId: 2 });
      void app.chrome.tabGroups.onCreated.emit(group(2));
      throw new Error('Tabs cannot be edited right now');
    }
    return original(args);
  };
  const pending = app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  app.settling[0]();
  await pending;
  // Drain the queued group-created handler.
  await app.chrome.tabs.onActivated.emit({ tabId: 10, windowId: 1 });
  assert.deepEqual([...app.groups.keys()], [1, 2]);
  assert.equal(app.tabs.get(10).groupId, 2);
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.joined, []);
  assert.equal(attempts, 1);
  assert.deepEqual(app.errors, []);
});

test('ordinary new tabs settle without blocking group switching or activation', async () => {
  const app = setup([group(1), group(2, 1, true)], [], { holdSettling: true });
  const pending = app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  await new Promise(setImmediate);
  assert.deepEqual(app.joined, []);
  assert.equal(app.settling.length, 1);
  app.groups.get(2).collapsed = false;
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  await app.chrome.tabs.onActivated.emit({ tabId: 10, windowId: 1 });
  assert.deepEqual(app.expanded(1), [2]);
  app.settling[0]();
  await pending;
  assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
});

test('membership assigned while choosing a destination is respected', async () => {
  const app = setup([group(1)]);
  const original = app.chrome.tabGroups.query;
  app.chrome.tabGroups.query = async (filter) => {
    const result = await original(filter);
    app.tabs.get(10).groupId = 2;
    return result;
  };
  await app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  assert.deepEqual(app.joined, []);
});

test('auto collapse retries while Brave temporarily blocks tab edits', async () => {
  const app = setup([group(1), group(2)], [], { editFailures: 2 });
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('new tab grouping retries while Brave temporarily blocks tab edits', async () => {
  const app = setup([group(1)], [], { editFailures: 2 });
  await app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  assert.deepEqual(app.joined, [{ groupId: 1, tabIds: 10 }]);
  assert.deepEqual(app.errors, []);
});

test('exhausted retries report the error and let later events run', async () => {
  const app = setup([group(1), group(2)], [], { editFailures: 11 });
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.equal(app.errors.length, 1);
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.deepEqual(app.expanded(1), [2]);
});

test('a newer group expansion supersedes a retry waiting for the tab strip', async () => {
  const app = setup([group(1), group(2), group(3)], [], { editFailures: 1 });
  const first = app.chrome.tabGroups.onUpdated.emit(group(2));
  // Let the first edit fail and reach its retry timer.
  await new Promise(setImmediate);
  const second = app.chrome.tabGroups.onUpdated.emit(group(3));
  await Promise.all([first, second]);
  assert.deepEqual(app.expanded(1), [3]);
  assert.deepEqual(app.errors, []);
});

test('queued new tabs respect closing, pinning, and manual group changes', async () => {
  for (const change of ['closed', 'pinned', 'grouped']) {
    const app = setup([group(1)]);
    const pending = app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
    if (change === 'closed') app.tabs.delete(10);
    if (change === 'pinned') app.tabs.get(10).pinned = true;
    if (change === 'grouped') app.tabs.get(10).groupId = 2;
    await pending;
    assert.deepEqual(app.joined, []);
    assert.deepEqual(app.errors, []);
  }
});

test('unrelated edit errors are reported once without blocking subsequent events', async () => {
  const app = setup([group(1)]);
  const original = app.chrome.tabs.group;
  let attempts = 0;
  app.chrome.tabs.group = async () => {
    attempts++;
    throw new Error('No group with id: 1.');
  };
  await app.chrome.tabs.onCreated.emit({ id: 10, windowId: 1, groupId: -1 });
  assert.equal(attempts, 1);
  assert.equal(app.errors.length, 1);
  app.chrome.tabs.group = original;
  await app.chrome.tabs.onCreated.emit({ id: 11, windowId: 1, groupId: -1 });
  assert.deepEqual(app.joined, [{ groupId: 1, tabIds: 11 }]);
});

const rule = (pattern = 'https://example.com/project/*', groupName = 'Project') =>
  ({ id: 'test', pattern, groupName, enabled: true });
const named = (id, title, windowId = 1, collapsed = true) => ({ ...group(id, windowId, collapsed), title });
const newTab = (url, extra = {}) => ({ id: 10, windowId: 1, groupId: -1, url, ...extra });
const drain = (app) => app.chrome.tabs.onActivated.emit({ tabId: 10, windowId: 1 });

test('new links inheriting the opener group follow explicit URL rules', async () => {
  const source = newTab('https://app.basecamp.com/3091894/buckets/45782624/messages/1', { id: 9, groupId: 1 });
  const app = setup([named(1, 'SmartPath', 1, false), named(2, 'Miami')], [source], {
    rules: [rule('https://*.basecamp.com/3091894/*/46017775/*', 'Miami')],
  });
  await app.chrome.tabs.onCreated.emit(newTab(
    'https://app.basecamp.com/3091894/buckets/46017775/messages/1042181965',
    { groupId: 1, openerTabId: 9, active: true },
  ));
  await drain(app);
  assert.equal(app.tabs.get(10).groupId, 2);
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('inherited tabs keep their group without a rule and respect manual moves during settling', async () => {
  for (const manual of [false, true]) {
    const app = setup([named(1, 'SmartPath', 1, false), named(2, 'Miami'), named(3, 'Manual')], [
      newTab('https://source.com/', { id: 9, groupId: 1 }),
    ], { rules: [rule('https://destination.com/*', 'Miami')], holdSettling: true });
    const pending = app.chrome.tabs.onCreated.emit(newTab(manual ? 'https://destination.com/' : 'https://unmatched.com/', {
      groupId: 1, openerTabId: 9,
    }));
    if (manual) await app.chrome.tabs.onUpdated.emit(10, { groupId: 3 });
    app.settling[0]();
    await pending;
    assert.deepEqual(app.joined, []);
    assert.equal(app.tabs.get(10).groupId, manual ? 3 : 1);
  }
});

test('a blank inherited tab follows its rule when the link URL arrives after settling', async () => {
  const app = setup([named(1, 'SmartPath', 1, false), named(2, 'Miami')], [
    newTab('https://source.com/', { id: 9, groupId: 1 }),
  ], { rules: [rule('https://destination.com/*', 'Miami')] });
  await app.chrome.tabs.onCreated.emit(newTab('', { groupId: 1, openerTabId: 9 }));
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://destination.com/' });
  assert.equal(app.tabs.get(10).groupId, 2);
  assert.deepEqual(app.errors, []);
});

test('an existing SmartPath tab moves to Miami when Basecamp sidebar navigation changes its URL', async () => {
  const app = setup([named(1, 'SmartPath', 1, false), named(2, 'Miami')], [newTab(
    'https://app.basecamp.com/3091894/buckets/45782624/messages/1',
    { groupId: 1, active: true },
  )], { rules: [
    rule('https://*.basecamp.com/3091894/*/45782624/*', 'SmartPath'),
    rule('https://*.basecamp.com/3091894/*/46017775/*', 'Miami'),
  ] });
  await app.chrome.tabs.onUpdated.emit(10, {
    url: 'https://app.basecamp.com/3091894/buckets/46017775/messages/1048236643#__recording_10484507933',
  });
  await drain(app);
  assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
  assert.deepEqual(app.expanded(1), [2]);
  await app.chrome.tabs.onUpdated.emit(10, {
    url: 'https://app.basecamp.com/3091894/buckets/45782624/messages/2',
  });
  await drain(app);
  assert.equal(app.tabs.get(10).groupId, 1);
  assert.deepEqual(app.expanded(1), [1]);
  assert.deepEqual(app.errors, []);
});

test('restored grouped tabs ignore their initial URL notifications but follow later navigation', async () => {
  const url = 'https://example.com/project/42';
  for (const initial of [url, '']) {
    const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
    await app.chrome.tabs.onCreated.emit(newTab(initial, { groupId: 1 }));
    await app.chrome.tabs.onUpdated.emit(10, { url });
    assert.equal(app.tabs.get(10).groupId, 1);
    assert.deepEqual(app.joined, []);
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/43' });
    assert.equal(app.tabs.get(10).groupId, 2);
    assert.deepEqual(app.errors, []);
  }
});

test('a saved group assigned during settling keeps a URL that arrives after settling', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()], holdSettling: true });
  const pending = app.chrome.tabs.onCreated.emit(newTab(''));
  await app.chrome.tabs.onUpdated.emit(10, { groupId: 1 });
  app.settling[0]();
  await pending;
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.deepEqual(app.joined, []);
  assert.equal(app.tabs.get(10).groupId, 1);
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/43' });
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('later navigation keeps pinned tabs and unmatched URLs in place', async () => {
  for (const pinned of [false, true]) {
    const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
    await app.chrome.tabs.onCreated.emit(newTab('https://unrelated.com/', { groupId: 1, pinned }));
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://unmatched.com/' });
    assert.equal(app.tabs.get(10).groupId, 1);
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
    assert.equal(app.tabs.get(10).groupId, pinned ? 1 : 2);
    assert.deepEqual(app.errors, []);
  }
});

test('manual placement stays put until navigation changes the URL', async () => {
  const app = setup([group(1), named(2, 'Project'), named(3, 'Manual')], [], { rules: [rule()] });
  const url = 'https://example.com/project/42';
  await app.chrome.tabs.onCreated.emit(newTab(url));
  await app.chrome.tabs.onUpdated.emit(10, { groupId: 3 });
  await app.chrome.tabs.onUpdated.emit(10, { url });
  assert.equal(app.tabs.get(10).groupId, 3);
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/43' });
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('navigation routing retries a locked tab edit without losing the destination URL', async () => {
  const app = setup([group(1), named(2, 'Project')], [newTab('https://unrelated.com/', { groupId: 1 })], {
    rules: [rule()], editFailures: 2,
    session: { 'navigation:10': { url: 'https://unrelated.com/' } },
  });
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
  assert.deepEqual(app.errors, []);
});

test('later navigation respects a manual move while its lookup is waiting', async () => {
  const app = setup([group(1), named(2, 'Project'), named(3, 'Manual')], [newTab('https://unrelated.com/', { groupId: 1 })], {
    rules: [rule()],
  });
  const query = app.chrome.tabGroups.query;
  app.chrome.tabGroups.query = async (filter) => {
    const result = await query(filter);
    void app.chrome.tabs.onUpdated.emit(10, { groupId: 3 });
    void app.chrome.tabs.onUpdated.emit(10, { groupId: 1 });
    return result;
  };
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.deepEqual(app.joined, []);
  assert.equal(app.tabs.get(10).groupId, 1);
});

test('extension pages route to Oodle on creation, including pending URLs', async () => {
  const url = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html';
  for (const extra of [{ url }, { url: '', pendingUrl: url }]) {
    const app = setup([group(1), named(2, 'Oodle')], [], {
      rules: [rule('*://*/*', 'Web'), rule('chrome-extension://*/*', 'Oodle')],
    });
    await app.chrome.tabs.onCreated.emit(newTab('', { ...extra, active: true }));
    await drain(app);
    assert.equal(app.tabs.get(10).groupId, 2);
    assert.deepEqual(app.expanded(1), [2]);
    assert.deepEqual(app.errors, []);
  }
});

test('browser pages route on creation, pending URL, and first navigation with either alias', async () => {
  for (const scheme of ['brave', 'chrome']) {
    for (const mode of ['direct', 'pending', 'blank']) {
      const url = `${scheme}://extensions/`;
      const app = setup([group(1), named(2, 'Oodle')], [], {
        rules: [rule('*://*/*', 'Web'), rule('brave://extensions/*', 'Oodle')],
      });
      await app.chrome.tabs.onCreated.emit(newTab(mode === 'direct' ? url : 'about:blank', {
        active: true, ...(mode === 'pending' ? { pendingUrl: url } : {}),
      }));
      if (mode === 'blank') {
        // A placeholder update must not consume the first real navigation.
        await app.chrome.tabs.onUpdated.emit(10, { url: `${scheme}://newtab/` });
        await app.chrome.tabs.onUpdated.emit(10, { url });
      }
      await drain(app);
      assert.equal(app.tabs.get(10).groupId, 2);
      assert.deepEqual(app.expanded(1), [2]);
      await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/' });
      assert.equal(app.groups.get(app.tabs.get(10).groupId).title, 'Web');
      assert.deepEqual(app.errors, []);
    }
  }
});

test('browser-page routing respects pinned and grouped tabs', async () => {
  for (const extra of [{ pinned: true }, { groupId: 1 }]) {
    const app = setup([group(1), named(2, 'Oodle')], [], {
      rules: [rule('brave://extensions/*', 'Oodle')],
    });
    await app.chrome.tabs.onCreated.emit(newTab('chrome://extensions/', extra));
    assert.deepEqual(app.joined, []);
  }
});

test('the exact Oodle shorthand rules route new and initially blank tabs', async () => {
  for (const url of ['brave://extensions', 'chrome://settings/',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html']) {
    for (const blank of [false, true]) {
      const app = setup([group(1), named(2, 'Oodle')], [], {
        rules: [{ groupName: 'Oodle', patterns: 'brave://*\nchrome-extension://*' }],
      });
      await app.chrome.tabs.onCreated.emit(newTab(blank ? 'about:blank' : url));
      if (blank) await app.chrome.tabs.onUpdated.emit(10, { url });
      await drain(app);
      assert.equal(app.tabs.get(10).groupId, 2, `${url}, blank=${blank}`);
      assert.deepEqual(app.errors, []);
    }
  }
});

test('blank tabs respect manual placement, then follow rules on later navigation', async () => {
  for (const expanded of [true, false]) {
    for (const manual of [false, true]) {
      const app = setup([group(1, 1, !expanded), named(2, 'Oodle'), named(3, 'Manual'), named(4, 'Web')], [], {
        rules: [rule('chrome-extension://*/*', 'Oodle'), rule('https://example.com/*', 'Web')],
      });
      await app.chrome.tabs.onCreated.emit(newTab('about:blank'));
      if (manual) await app.chrome.tabs.onUpdated.emit(10, { groupId: 3 });
      await app.chrome.tabs.onUpdated.emit(10, {
        url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html',
      });
      assert.equal(app.tabs.get(10).groupId, manual ? 3 : 2);
      await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/' });
      assert.equal(app.tabs.get(10).groupId, 4);
      assert.deepEqual(app.errors, []);
    }
  }
});

test('URL rules override the expanded group and reuse a same-window named group', async () => {
  const app = setup([group(1), named(2, 'Project'), named(3, 'Project', 2)], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42', { active: true }));
  await drain(app);
  assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
  assert.deepEqual(app.expanded(1), [2]);
  assert.equal(app.groups.get(3).collapsed, true);
});

test('a background link from the left expands its destination and joins at the right edge', async () => {
  const app = setup([group(1), named(2, 'Project'), group(3, 1, true)], [
    newTab('https://example.com/calendar', { id: 9, groupId: 1, active: true }),
    newTab('https://example.com/project/1', { id: 20, groupId: 2 }),
    newTab('https://example.com/project/2', { id: 21, groupId: 2 }),
    newTab('https://example.com/other', { id: 30, groupId: 3 }),
  ], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42', {
    groupId: 1, openerTabId: 9, index: 1, active: false,
  }));
  await drain(app);
  const strip = await app.chrome.tabs.query({ windowId: 1 });
  assert.deepEqual(strip.map((tab) => tab.id), [9, 20, 21, 10, 30]);
  assert.deepEqual(strip.map((tab) => tab.groupId), [1, 2, 2, 2, 3]);
  assert.equal(app.tabs.get(10).active, false);
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('appending a routed tab retries a locked tab edit after joining the group', async () => {
  const app = setup([named(2, 'Project')], [
    newTab('https://example.com/project/1', { id: 20, groupId: 2 }),
  ], { rules: [rule()] });
  const move = app.chrome.tabs.move;
  let attempts = 0;
  app.chrome.tabs.move = async (...args) => {
    if (attempts++ === 0) throw new Error('Tabs cannot be edited right now');
    return move(...args);
  };
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42', { index: 0 }));
  await drain(app);
  const members = await app.chrome.tabs.query({ windowId: 1, groupId: 2 });
  assert.deepEqual(members.map((tab) => tab.id), [20, 10]);
  assert.deepEqual(app.joined, [{ groupId: 2, tabIds: 10 }]);
  assert.equal(attempts, 2);
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('missing groups are created and named in the tab window', async () => {
  const app = setup([group(1), named(2, 'Other', 2)], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project', { active: true }));
  await drain(app);
  const created = app.groups.get(app.tabs.get(10).groupId);
  assert.equal(created.title, 'Project');
  assert.equal(created.windowId, 1);
  assert.deepEqual(app.expanded(1), [created.id]);
  assert.deepEqual(app.errors, []);
});

test('new background groups expand and creation naming tolerates edit locks', async () => {
  const app = setup([group(1)], [], { rules: [rule()] });
  const update = app.chrome.tabGroups.update;
  let calls = 0;
  app.chrome.tabGroups.update = async (...args) => {
    if (calls++ === 0) throw new Error('Tabs cannot be edited right now');
    return update(...args);
  };
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
  await drain(app);
  assert.equal(app.joined.length, 1);
  assert.equal(app.groups.get(2).title, 'Project');
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.errors, []);
});

test('new tabs use the first enabled rule and read settings on each placement', async () => {
  const app = setup([group(1), named(2, 'Project'), named(3, 'Other')], [], {
    rules: [{ ...rule(), enabled: false }, rule('*://*/*', 'Other'), rule()],
  });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
  assert.equal(app.tabs.get(10).groupId, 3);
  app.synced.urlRules = [rule()];
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/2', { id: 11 }));
  assert.equal(app.tabs.get(11).groupId, 2);
});

test('unmatched URLs retain expanded-group behavior and pendingUrl can route immediately', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://unrelated.com/'));
  assert.equal(app.tabs.get(10).groupId, 1);
  await app.chrome.tabs.onCreated.emit(newTab('', { id: 11, pendingUrl: 'https://example.com/project/42' }));
  assert.equal(app.tabs.get(11).groupId, 2);
});

test('blank tabs and later navigation follow the matching URL rules', async () => {
  for (const expanded of [true, false]) {
    const app = setup([group(1, 1, !expanded), named(2, 'Project'), named(3, 'Other')], [], {
      rules: [rule(), rule('https://other.com/*', 'Other')],
    });
    await app.chrome.tabs.onCreated.emit(newTab('chrome://newtab/'));
    assert.equal(app.tabs.get(10).groupId, expanded ? 1 : -1);
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
    assert.equal(app.tabs.get(10).groupId, 2);
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://other.com/' });
    assert.equal(app.tabs.get(10).groupId, 3);
  }
});

test('an unmatched navigation does not prevent a later matching navigation', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('about:blank'));
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://unrelated.com/' });
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('manual placement and pinning cancel deferred routing, including move-away-and-back', async () => {
  for (const action of ['group', 'ungroup', 'pin', 'away-and-back']) {
    const app = setup([group(1), named(2, 'Project'), named(3, 'Manual')], [], { rules: [rule()] });
    await app.chrome.tabs.onCreated.emit(newTab('chrome://newtab/'));
    if (action === 'pin') await app.chrome.tabs.onUpdated.emit(10, { pinned: true });
    else {
      await app.chrome.tabs.onUpdated.emit(10, { groupId: action === 'ungroup' ? -1 : 3 });
      if (action === 'away-and-back') await app.chrome.tabs.onUpdated.emit(10, { groupId: 1 });
    }
    const count = app.joined.length;
    await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
    assert.equal(app.joined.length, count, action);
  }
});

test('rules leave restored, already grouped, and pinned tabs alone', async () => {
  for (const extra of [{ groupId: 1 }, { pinned: true }]) {
    const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
    await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42', extra));
    assert.deepEqual(app.joined, []);
  }
  const app = setup([group(1), named(2, 'Project')], [], { holdSettling: true, rules: [rule()] });
  const pending = app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42'));
  await app.chrome.tabs.onUpdated.emit(10, { groupId: 1 });
  app.settling[0]();
  await pending;
  assert.deepEqual(app.joined, []);
});

test('a URL arriving during settling uses its rule rather than the expanded group', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { holdSettling: true, rules: [rule()] });
  const pending = app.chrome.tabs.onCreated.emit(newTab(''));
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  app.settling[0]();
  await pending;
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('a destination changing during lookup is matched again', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { rules: [rule()] });
  const query = app.chrome.tabGroups.query;
  let changed = false;
  app.chrome.tabGroups.query = async (filter) => {
    const result = await query(filter);
    if (!changed) {
      changed = true;
      app.tabs.get(10).url = 'https://example.com/project/42';
    }
    return result;
  };
  await app.chrome.tabs.onCreated.emit(newTab('about:blank'));
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('manual move-away-and-back during deferred lookup cancels placement', async () => {
  const app = setup([group(1), named(2, 'Project'), named(3, 'Manual')], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('about:blank'));
  await drain(app);
  const query = app.chrome.tabGroups.query;
  app.chrome.tabGroups.query = async (filter) => {
    const result = await query(filter);
    void app.chrome.tabs.onUpdated.emit(10, { groupId: 3 });
    void app.chrome.tabs.onUpdated.emit(10, { groupId: 1 });
    return result;
  };
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.equal(app.tabs.get(10).groupId, 1);
});


test('deferred routing survives service-worker memory being discarded', async () => {
  // A fresh worker receives an update for a tab created by its predecessor.
  const app = setup([group(1), named(2, 'Project')], [newTab('about:blank', { groupId: 1 })], {
    rules: [rule()], session: { 'route:10': { groupId: 1 } },
  });
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/42' });
  assert.equal(app.tabs.get(10).groupId, 2);
});

test('grouped settings route each active line and ignore commented lines', async () => {
  const app = setup([group(1), named(2, 'Project')], [], { rules: [
    { id: 'project', groupName: 'Project', patterns: '# https://paused.com/*\nhttps://example.com/*\nhttps://second.com/*' },
  ] });
  for (const [id, url, expected] of [[10, 'https://paused.com/', 1], [11, 'https://example.com/', 2], [12, 'https://second.com/', 2]]) {
    await app.chrome.tabs.onCreated.emit(newTab(url, { id }));
    assert.equal(app.tabs.get(id).groupId, expected);
  }
});

const openSavedGroup = async (app, id, title, collapsed = true) => {
  app.groups.set(id, named(id, title, 1, collapsed));
  await app.chrome.tabGroups.onCreated.emit({ ...app.groups.get(id) });
};

test('a link for a closed saved group waits in place, then joins that group when it opens', async () => {
  const source = newTab('https://3.basecamp.com/3091894/calendar', { id: 9, groupId: 1 });
  const app = setup([named(1, 'Oodle', 1, false)], [source], {
    rules: [rule('https://3.basecamp.com/3091894/buckets/46017775/*', 'Miami')],
    known: ['Oodle', 'Miami'],
  });
  await app.chrome.tabs.onCreated.emit(newTab(
    'https://3.basecamp.com/3091894/buckets/46017775/card_tables/cards/10358896314',
    { groupId: 1, openerTabId: 9, active: true },
  ));
  await drain(app);
  assert.deepEqual(app.joined, []);
  assert.deepEqual([...app.groups.keys()], [1]);
  assert.equal(app.tabs.get(10).groupId, 1);
  assert.deepEqual({ ...app.badges.get(10) }, {
    text: '\u2192',
    title: 'Open the "Miami" tab group to move this tab into it.',
    popup: 'waiting.html?group=Miami',
  });
  assert.deepEqual(app.popups, [1]);

  await openSavedGroup(app, 5, 'Miami');
  await drain(app);
  assert.equal(app.tabs.get(10).groupId, 5);
  assert.deepEqual({ ...app.badges.get(10) }, { text: '', title: 'Open URL rules', popup: 'popup.html' });
  assert.deepEqual(app.expanded(1), [5]);
  assert.deepEqual(app.errors, []);
});

test('an external link for a closed saved group uses the expanded group until the saved group opens', async () => {
  const app = setup([group(1)], [], { rules: [rule()], known: ['Project'] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
  await drain(app);
  assert.deepEqual(app.joined, [{ groupId: 1, tabIds: 10 }]);

  app.tabs.set(20, newTab('https://example.com/project/older', { id: 20, groupId: 5, index: 1 }));
  await openSavedGroup(app, 5, 'Project');
  await drain(app);
  const members = await app.chrome.tabs.query({ windowId: 1, groupId: 5 });
  assert.deepEqual(members.map((tab) => tab.id), [20, 10]);
  assert.deepEqual(app.expanded(1), [5]);
});

test('a group the extension created is reused as a saved group after it closes', async () => {
  const app = setup([group(1)], [], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
  await drain(app);
  const created = app.tabs.get(10).groupId;
  assert.equal(app.groups.get(created).title, 'Project');
  assert.deepEqual([...app.local.knownGroups], ['Project']);

  app.groups.delete(created);
  await app.chrome.tabGroups.onRemoved.emit(named(created, 'Project'));
  await app.chrome.tabs.onRemoved.emit(10);
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/2', { id: 11 }));
  await drain(app);
  assert.equal(app.tabs.get(11).groupId, -1);
  assert.deepEqual([...app.groups.keys()], [1]);
});

test('waiting tabs stay put after manual moves or navigation away', async () => {
  for (const change of ['manual', 'navigate']) {
    const app = setup([group(1), named(2, 'Other')], [], { rules: [rule()], known: ['Project'] });
    await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
    await drain(app);
    assert.equal(app.badges.get(10).text, '→');
    if (change === 'manual') await app.chrome.tabs.onUpdated.emit(10, { groupId: 2 });
    if (change === 'navigate') await app.chrome.tabs.onUpdated.emit(10, { url: 'https://unmatched.com/' });
    await drain(app);
    assert.equal(app.badges.get(10).popup, 'popup.html');
    await openSavedGroup(app, 5, 'Project');
    await drain(app);
    assert.equal(app.tabs.get(10).groupId, change === 'manual' ? 2 : 1);
    assert.deepEqual({ ...app.badges.get(10) }, { text: '', title: 'Open URL rules', popup: 'popup.html' });
    assert.deepEqual(app.errors, []);
  }
});

test('an outside link in a new window moves to the open group in another window', async () => {
  // Brave opened issue links in a new window, which used to get a duplicate Miami group.
  const app = setup([named(1, 'Miami', 1, false)], [], {
    rules: [rule('https://github.com/ThinkOodle/miami-astro-website/*', 'Miami')], known: ['Miami'],
  });
  await app.chrome.windows.onCreated.emit({ id: 4, type: 'normal' });
  await app.chrome.tabs.onCreated.emit(newTab(
    'https://github.com/ThinkOodle/miami-astro-website/issues/218', { windowId: 4, active: true },
  ));
  await app.chrome.tabs.onActivated.emit({ tabId: 10, windowId: 1 });
  assert.equal(app.tabs.get(10).groupId, 1);
  assert.equal(app.tabs.get(10).windowId, 1);
  assert.equal(app.tabs.get(10).active, true);
  assert.deepEqual([...app.groups.keys()], [1]);
  assert.ok(app.joined.every((args) => !args.createProperties));
  assert.deepEqual(app.windowChanges, [{ id: 1, focused: true }]);
  assert.deepEqual(app.removedWindows, [4]);
  assert.deepEqual(app.expanded(1), [1]);
  const events = app.local.activityLog.map((entry) => entry.event);
  assert.ok(events.includes('window-created'));
  assert.ok(events.includes('tab-created'));
  assert.deepEqual({ ...app.local.activityLog.find((entry) => entry.event === 'moved-to-other-window') }, {
    at: 0, event: 'moved-to-other-window', tabId: 10, windowId: 4, groupName: 'Miami',
    url: 'https://github.com/ThinkOodle/miami-astro-website/issues/218', groupId: 1, toWindowId: 1,
  });
  assert.deepEqual(app.errors, []);
});

test('a background tab moves to the other window quietly and leaves its own window open', async () => {
  const other = newTab('https://other.com/', { id: 9, windowId: 2 });
  const app = setup([group(1, 2), named(2, 'Project', 1, true), named(3, 'Project', 3, false)], [other], {
    rules: [rule()],
  });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1', { windowId: 2 }));
  await drain(app);
  // An expanded group with the name is preferred over a collapsed one.
  assert.equal(app.tabs.get(10).groupId, 3);
  assert.equal(app.tabs.get(10).windowId, 3);
  assert.deepEqual(app.windowChanges, []);
  assert.deepEqual(app.removedWindows, []);
  assert.equal(app.groups.get(2).collapsed, true);
  assert.deepEqual(app.errors, []);
});

test('moving a background tab to a collapsed group in another window expands it', async () => {
  const app = setup([group(1), named(2, 'Project')], [
    newTab('https://example.com/project/1', { id: 20, groupId: 2 }),
    newTab('https://example.com/other', { id: 30, groupId: 1, active: true }),
  ], { rules: [rule()] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/42', { windowId: 2, active: false }));
  await drain(app);
  const strip = await app.chrome.tabs.query({ windowId: 1 });
  assert.deepEqual(strip.map((tab) => tab.id), [20, 10, 30]);
  assert.deepEqual(strip.map((tab) => tab.groupId), [2, 2, 1]);
  assert.deepEqual(app.expanded(1), [2]);
  assert.deepEqual(app.windowChanges, []);
  assert.equal(app.tabs.get(10).active, false);
  assert.deepEqual(app.errors, []);
});

test('later navigation moves a tab to the rule group in another window', async () => {
  const app = setup([named(1, 'SmartPath', 1, false), named(2, 'Miami', 2, false)], [], {
    rules: [rule('https://*.basecamp.com/3091894/*/46017775/*', 'Miami')],
  });
  await app.chrome.tabs.onCreated.emit(newTab('https://3.basecamp.com/3091894/buckets/45782624/', { groupId: 1 }));
  await drain(app);
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://3.basecamp.com/3091894/buckets/46017775/messages/1' });
  assert.equal(app.tabs.get(10).groupId, 2);
  assert.equal(app.tabs.get(10).windowId, 2);
  assert.deepEqual([...app.groups.keys()], [1, 2]);
  assert.deepEqual(app.errors, []);
});

test('moving to another window retries a locked tab strip without creating a group', async () => {
  const app = setup([named(1, 'Project', 1, false)], [], { rules: [rule()] });
  const group = app.chrome.tabs.group;
  let calls = 0;
  app.chrome.tabs.group = async (...args) => {
    if (calls++ === 0) throw new Error('Tabs cannot be edited right now');
    return group(...args);
  };
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1', { windowId: 4, active: true }));
  await drain(app);
  assert.equal(app.tabs.get(10).groupId, 1);
  assert.equal(app.tabs.get(10).active, true);
  assert.deepEqual(app.windowChanges, [{ id: 1, focused: true }]);
  assert.deepEqual([...app.groups.keys()], [1]);
  assert.deepEqual(app.errors, []);
});

test('the activity log keeps the most recent 300 entries', async () => {
  const app = setup([group(1)]);
  app.local.activityLog = Array.from({ length: 300 }, (_, index) => ({ at: index, event: 'old' }));
  app.clock.now = 1000;
  await app.chrome.windows.onCreated.emit({ id: 7, type: 'normal' });
  assert.equal(app.local.activityLog.length, 300);
  assert.equal(app.local.activityLog[0].at, 1);
  assert.deepEqual({ ...app.local.activityLog.at(-1) }, { at: 1000, event: 'window-created', windowId: 7, type: 'normal' });
});

test('renaming a group forgets its old title, so a rule for that title creates a group again', async () => {
  const app = setup([named(1, 'Project', 1, false)], [], { rules: [rule()] });
  await app.chrome.runtime.onStartup.emit();
  assert.deepEqual([...app.local.knownGroups], ['Project']);
  await app.chrome.tabGroups.update(1, { title: 'Renamed' });
  await drain(app);
  assert.deepEqual([...app.local.knownGroups], ['Renamed']);
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1'));
  await drain(app);
  assert.equal(app.groups.get(app.tabs.get(10).groupId).title, 'Project');
});

test('the waiting popup opens once per wait, for a background tab when it becomes active', async () => {
  const app = setup([group(1)], [], { rules: [rule()], known: ['Project'] });
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1', { active: false }));
  await new Promise(setImmediate);
  await app.chrome.tabs.onActivated.emit({ tabId: 99, windowId: 1 });
  assert.equal(app.badges.get(10).popup, 'waiting.html?group=Project');
  assert.deepEqual(app.popups, []);

  app.tabs.get(10).active = true;
  await drain(app);
  assert.deepEqual(app.popups, [1]);
  await app.chrome.tabs.onUpdated.emit(10, { url: 'https://example.com/project/2' });
  await app.chrome.tabs.onActivated.emit({ tabId: 99, windowId: 1 });
  await drain(app);
  assert.deepEqual(app.popups, [1]);
  assert.deepEqual(app.errors, []);
});

test('a refused popup keeps the badge and tries again on the next activation', async () => {
  const app = setup([group(1)], [], { rules: [rule()], known: ['Project'] });
  let refuse = true;
  const open = app.chrome.action.openPopup;
  app.chrome.action.openPopup = async (options) => {
    if (refuse) throw new Error('Could not find an active browser window.');
    return open(options);
  };
  await app.chrome.tabs.onCreated.emit(newTab('https://example.com/project/1', { active: true }));
  await new Promise(setImmediate);
  assert.equal(app.badges.get(10).text, '\u2192');
  assert.deepEqual(app.popups, []);
  refuse = false;
  await app.chrome.tabs.onActivated.emit({ tabId: 99, windowId: 1 });
  await drain(app);
  assert.deepEqual(app.popups, [1]);
  assert.deepEqual(app.errors, []);
});

// Group 1 (expanded) holds tabs 10 and 11. Group 2 (collapsed) holds tab 20.
const closingSetup = () => {
  const app = setup([group(1), group(2, 1, true)]);
  for (const tab of [
    { id: 10, windowId: 1, groupId: 1, index: 0 },
    { id: 11, windowId: 1, groupId: 1, index: 1 },
    { id: 20, windowId: 1, groupId: 2, index: 2 },
  ]) app.tabs.set(tab.id, tab);
  return app;
};
const activeTab = (app) => [...app.tabs.values()].find((tab) => tab.active)?.id;

// What the browser does when another group takes over after a close.
async function browserSwitchesTo(app, tabId, groupFirst) {
  for (const tab of app.tabs.values()) tab.active = tab.id === tabId;
  const owner = app.groups.get(app.tabs.get(tabId).groupId);
  const expand = () => {
    owner.collapsed = false;
    return app.chrome.tabGroups.onUpdated.emit({ ...owner });
  };
  const activate = () => app.chrome.tabs.onActivated.emit({ tabId, windowId: 1 });
  if (groupFirst) {
    await expand();
    await activate();
  } else {
    await activate();
    await expand();
  }
}

test('closing the active tab keeps its group expanded when another group opens', async () => {
  for (const groupFirst of [false, true]) {
    const app = closingSetup();
    app.tabs.get(11).active = true;
    await app.chrome.tabs.onActivated.emit({ tabId: 11, windowId: 1 });
    await app.chrome.tabs.onRemoved.emit(11, { windowId: 1, isWindowClosing: false });
    await browserSwitchesTo(app, 20, groupFirst);
    await new Promise(setImmediate);
    await app.chrome.tabs.onActivated.emit({ tabId: activeTab(app), windowId: 1 });
    assert.equal(activeTab(app), 10);
    assert.deepEqual(app.expanded(1), [1]);
    assert.deepEqual(app.errors, []);
  }
});

test('closing the last tab in a group lets the browser open another group', async () => {
  const app = closingSetup();
  app.tabs.get(10).groupId = 3;
  app.groups.set(3, group(3, 1, true));
  app.tabs.get(11).active = true;
  await app.chrome.tabs.onActivated.emit({ tabId: 11, windowId: 1 });
  await app.chrome.tabs.onRemoved.emit(11, { windowId: 1, isWindowClosing: false });
  app.groups.delete(1);
  await browserSwitchesTo(app, 20, false);
  assert.equal(activeTab(app), 20);
  assert.deepEqual(app.expanded(1), [2]);
});

test('expanding another group after the close guard ends still works', async () => {
  const app = closingSetup();
  app.tabs.get(11).active = true;
  await app.chrome.tabs.onActivated.emit({ tabId: 11, windowId: 1 });
  await app.chrome.tabs.onRemoved.emit(11, { windowId: 1, isWindowClosing: false });
  app.tabs.get(10).active = true;
  await app.chrome.tabs.onActivated.emit({ tabId: 10, windowId: 1 });
  app.clock.now += 1001;
  app.groups.get(2).collapsed = false;
  await app.chrome.tabGroups.onUpdated.emit(group(2));
  assert.deepEqual(app.expanded(1), [2]);
});

test('closing a background or ungrouped tab does not hold the group open', async () => {
  for (const closed of [{ id: 20 }, { id: 30, groupId: -1 }]) {
    const app = closingSetup();
    app.tabs.set(30, { id: 30, windowId: 1, groupId: -1, index: 3 });
    const activeId = closed.groupId === -1 ? 30 : 10;
    app.tabs.get(activeId).active = true;
    await app.chrome.tabs.onActivated.emit({ tabId: activeId, windowId: 1 });
    await app.chrome.tabs.onRemoved.emit(closed.id, { windowId: 1, isWindowClosing: false });
    app.groups.get(2).collapsed = false;
    await app.chrome.tabGroups.onUpdated.emit(group(2));
    assert.deepEqual(app.expanded(1), [2]);
  }
});

test('the popup moves a tab into the group of a rule it just added', async () => {
  for (const pinned of [false, true]) {
    const url = 'https://example.com/project/42';
    const app = setup([named(1, 'Other', 1, false), named(2, 'Project')], [newTab(url, { groupId: 1, active: true, pinned })]);
    // The popup saves the rule, then asks the worker to place the tab.
    app.synced.urlRules = [{ id: 'new', groupName: 'Project', patterns: 'https://example.com/project/*' }];
    const responses = [];
    const kept = await app.chrome.runtime.onMessage.emit({ type: 'route-tab', tabId: 10 }, {}, (reply) => responses.push(reply));
    assert.deepEqual(kept, [true]);
    await drain(app);
    await drain(app);
    assert.deepEqual(responses.map((reply) => reply.done), [true]);
    assert.equal(app.tabs.get(10).groupId, pinned ? 1 : 2);
    if (!pinned) assert.deepEqual(app.expanded(1), [2]);
    assert.deepEqual(app.errors, []);
  }
});

test('other runtime messages are ignored', async () => {
  const app = setup([named(1, 'Other', 1, false)], [newTab('https://example.com/', { groupId: 1 })]);
  assert.deepEqual(await app.chrome.runtime.onMessage.emit({ type: 'something-else' }, {}, () => {}), [undefined]);
});
