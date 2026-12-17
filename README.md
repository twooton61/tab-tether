# Tab Tether

![Tab Tether neon pixel kraken](icons/icon128.png)

A tiny Chrome and Brave extension that puts new tabs in your expanded tab group
and keeps just one group expanded per window.

Keep your current task together as you browse:

- New tabs join the expanded group, whether you use a keyboard shortcut, a browser
  menu, or a link from another app.
- Expanding a group collapses the other groups in that window. Their tabs stay open.
- Each browser window keeps its own expanded group.

## Zero dependencies

Plain JavaScript and the browser's extension APIs. No npm packages, build
step, bundler, or runtime downloads. The folder you clone is the folder you load.
Please keep contributions free of third-party runtime dependencies.

## Install (unpacked)

Load the extension directly from this folder:

1. Clone this repo or download and extract its ZIP archive.
2. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Toggle **Developer mode** on.
4. Click **Load unpacked** and select this folder.

After pulling an update, click **Reload** on the extension's card on that same page.

## Using tab groups

Right-click a tab and choose **Add tab to new group** to create your first group.
Click the group's label to expand or collapse it. New tabs join whichever group
you leave expanded in that window.

You can keep every group collapsed. With no expanded group, the extension leaves
new tabs ungrouped. Existing group membership stays unchanged until a later
navigation matches a URL rule.
New tabs wait half a second before joining, giving the browser time to assign
tabs reopened from saved groups to their original group.
Once a pending tab is assigned to a group, the extension leaves its placement
alone, including while retrying a temporarily blocked tab edit. Reopening a
saved group keeps it separate from the group you were using.

Closing a tab keeps you in its group while that group still has tabs. If
another group opens within a second of the close, the extension switches to the
nearest tab left in your group and collapses the other group again. Closing the
last tab in a group lets the browser pick the next tab as usual.

On install, extension reload, or browser startup, the extension collapses extra
expanded groups. It keeps the active tab's group expanded when possible; otherwise
it keeps the first expanded group it finds in that window.

## URL rules

Right-click the extension icon and choose **Options** to manage URL rules, or
click **All rules** in the icon's popup.

### Add the current tab from the icon

Click the extension icon to add a wildcard for the current tab without opening
the Options page. The popup shows whether a rule already matches the tab, then
suggests a wildcard: **This page**, a section such as **This repo** on GitHub,
**This project** on Basecamp, or **This stack** on Contentstack, and **Whole
site**. You can edit the wildcard before saving. Pick a group from your rules or
your open tab groups, or name a new group, which is added last in the list.
**Move this tab now** places the tab right away using the same rules as new
tabs. The popup explains when a wildcard is invalid, already in that group, or
would lose to a group higher in the list. An open Options page picks up the new
wildcard unless it has unsaved edits.

Add a group name and list one URL wildcard per line, then click **Save changes**.
Start a line with `#` to disable it; remove `#` to enable it again. Blank lines
are ignored. You can edit or delete groups and move them up or down. The first
matching uncommented line wins, reading groups from top to bottom.
Existing rules are loaded into this layout without changing their priority. The URL checker previews matches, including unsaved edits.

For example:

| URL pattern | Group name |
| --- | --- |
| `https://github.com/ThinkOodle/smart-path-rails/*` | SmartPath |
| `https://app.basecamp.com/3091894/*` | SmartPath |
| `https://3.basecamp.com/3091894/*` | Miami |

Patterns use `*` for any text, including slashes, rather than regex `.*`.
Use `http://`, `https://`, or `*://` for either web scheme. Hosts can be exact,
`*.example.com` (including the bare domain), or `*` for any host. Ports are
optional; omitting a port matches any port. Paths are case-sensitive; hosts
are not. Queries are ignored. A trailing `/*` also includes
the root path: `/project/*` matches `/project` and its descendants, but not
`/project-other`.

Fragments are ignored unless the pattern includes `#`. Add one for single-page
apps that keep their route after `#`, such as
`https://app.contentstack.com/#!/stack/<stack-id>/*`. The fragment uses the same
`*` wildcards, and a trailing `/*` also matches the text before it.

Extension pages are supported with `chrome-extension://*/*` for all extensions,
or `chrome-extension://<extension-id>/*` for one extension. Extension rules also
support path wildcards. The `*://` scheme still matches only HTTP and HTTPS.
Browser-internal pages are supported too: use `brave://extensions/*` or
`chrome://settings/*`, for example. The `brave://` and `chrome://` schemes match
each other, including when Brave reports a page using Chrome's scheme. Use an
exact page name or `*` for all browser pages. Ports are not supported for browser
or extension pages. File URLs cannot be rule targets.
Scheme-wide shortcuts such as `brave://*` and `chrome-extension://*` are accepted
and mean the same as `brave://*/*` and `chrome-extension://*/*`.

A matching rule takes priority over the expanded group. Group names are
case-sensitive. The extension reuses the first group with that name in the
tab's window. If another window has that group open, the tab moves there
instead, so the browser does not save a duplicate group. An expanded group with
the name is preferred. An active tab brings that window to the front, and a
window left with no tabs closes. The extension creates the group in the tab's
window only when no window has it open. When a rule moves a tab into a group,
the group expands and the tab goes to the far right, after the tabs already
there. This applies to background links too.

Some outside links, such as links clicked in another app, open in a new browser
window. The browser decides this, not the extension. With the rule above, such
a link still lands in the group you already have open.

The extension does not duplicate a closed saved group. Browsers give extensions
no way to open saved groups. The tab opens in the place it gets without a rule.
An arrow badge on the extension icon marks that tab, and its tooltip names the
group to open. The extension's popup opens from the icon with the same message.
Close the popup to dismiss it, or click **Add to a group** to add a rule instead. For a background tab, the popup opens when you
switch to that tab. It opens once for each wait, and clicking the icon shows it
again. When you open the saved group from the bookmarks bar, the tab joins the
right end of the group and the group expands. Moving or pinning the tab first
clears the badge and popup. A new URL that
the rule does not match clears them too. The extension recognizes a saved group by its name only after it sees
that group open once.
If you rename a group, the old name no longer counts as saved. If you delete a
saved group, open a new group with that name once to let rules use it again.

Links opened in a new tab follow matching rules even when the browser gives
them their opener's group first. Without a matching rule, they keep that group.

URL rules also apply when an existing tab navigates to a different URL, including
sidebar navigation within a website. For example, a Basecamp tab in SmartPath
moves to Miami when its new URL matches a Miami rule. An unmatched URL keeps the
tab in its current group. Pinned tabs stay put.

Restored tabs keep their saved group during their initial load. Manually moving
a tab does not immediately reapply its rule; a later URL change can route it again.
Blank and new-tab pages first use the expanded group, then follow URL rules when
you navigate. Saving rules does not rearrange existing tabs.

Rules use `chrome.storage.sync`, persist across restarts, and sync when your
browser and account settings enable extension sync. Chrome and Brave keep
separate settings. Save errors, including sync storage limits, appear on the
Options page and leave your edits available to correct or retry.

Disable the extension to return to the browser's usual behavior.

## Activity log

The Options page lists the latest 300 events on this device, newest first: tabs
and windows the browser opened, groups that were created, renamed, or removed,
and where the extension placed each routed tab and why. Use it to trace a tab
that ended up somewhere unexpected. **Copy log** copies the list, and
**Clear log** empties it. The log stays in local storage and includes the URLs
of the tabs it lists.

## How it works

The extension uses Manifest V3 and a background service worker:

- `background.js` listens for new tabs and changes to tab groups. It groups new
  tabs and collapses peers when a group expands.
- `chrome.storage.session` remembers the active and previous tab in each window
  while the service worker sleeps. This helps choose a group if several are
  briefly expanded at once. It also remembers each tab's last URL to distinguish
  later navigation from initial restore notifications.
- `chrome.storage.local` remembers the names of groups the extension saw open, to
  recognize closed saved groups, and keeps the activity log.
- `rules.js` shares URL-pattern validation and matching with the Options page.
- `options.html`, `options.css`, and `options.js` provide the rule editor.
- `popup.html`, `popup.css`, and `popup.js` provide the icon's popup that adds
  the current tab's URL to a group.
- `waiting.html`, `waiting.css`, and `waiting.js` provide the popup that names a
  closed saved group to open.
- `manifest.json` declares the service worker, permissions, and extension icons.
- `icon.svg` is the editable source for the PNG files in `icons/`.

## Permissions and privacy

The extension requests three permissions:

- `tabs` lets it query tabs, add new tabs to a group, and move a tab to the window
  that has its group open.
- `tabGroups` lets it find expanded groups and collapse the others.
- `storage` lets it remember tab IDs and last URLs for the current browser session and save
  URL rules in browser sync storage. Rules may be synced by your browser. Group names
  and the activity log, including the URLs it lists, stay in local storage on this device.

It has no content scripts, analytics, or network requests. It does not read page
contents or send browsing data anywhere.

## Development

Edit the files and reload the unpacked extension. Install Node.js to run the
automated tests. Use its built-in test runner:

```sh
node --test tests/*.test.cjs
```

The tests simulate browser events to cover group switching, startup, separate
windows, and new tabs. Also check the extension in Chrome or Brave after making
behavior changes.

The manifest's `key` preserves the existing unpacked extension ID when the
checkout moves, keeping its saved rules and browser preferences connected.

To regenerate the icons after editing `icon.svg`, install `rsvg-convert` and run:

```sh
for size in 16 32 48 128; do
  rsvg-convert -w "$size" -h "$size" icon.svg -o "icons/icon${size}.png"
done
```

## License

[MIT](LICENSE). Copyright (c) 2026 Terry Wooton.
