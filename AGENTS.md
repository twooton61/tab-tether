# Agent instructions for Tab Tether

Tab Tether is a Manifest V3 extension for Chrome and Brave. It puts new tabs in
the expanded tab group and routes tabs to named groups with URL rules. Read
`README.md` for the full behavior.

## Bump the version with every change

Every commit that changes extension behavior, permissions, stored data, or the
Options page must also change `version` in `manifest.json`. The browser shows
this version on the extensions page, so it tells the user which build is loaded.
Use semantic versioning:

1. For a bug fix, increase the patch number, for example `1.9.0` to `1.9.1`.
2. For new or changed behavior, increase the minor number and set the patch
   number to 0, for example `1.9.1` to `1.10.0`.
3. For a change that removes behavior or makes saved rules incompatible,
   increase the major number.

Each build that the user loads must show a different version. Before you ask
the user to reload the extension, bump the version again. This applies to
uncommitted builds too.

Changes to documentation, tests, or icons alone do not need a version change.

## Stay free of dependencies

Write plain JavaScript against the browser extension APIs. Do not add a
`package.json`, npm packages, a build step, or remote scripts. The folder you
clone is the folder the browser loads.

## Test every behavior change

Run the tests with the built-in Node.js test runner:

```sh
node --test tests/*.test.cjs
```

Add a test to `tests/background.test.cjs` for each change to routing or group
behavior. If the behavior that a user sees changes, update `README.md`.
