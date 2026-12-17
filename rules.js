// Shared by the service worker and Options page. No third-party dependencies.
globalThis.UrlRules = (() => {
  function compile(pattern) {
    // A scheme-wide wildcard is a convenient shorthand for every host and path.
    const normalized = pattern.endsWith('://*') ? `${pattern}/*` : pattern;
    const parts = /^(https?|chrome-extension|chrome|brave|\*):\/\/([^/]+)(\/[^?#]*)(?:#(.*))?$/.exec(normalized);
    if (!parts) throw new Error('Use http://, https://, *://, chrome-extension://, chrome://, or brave://, a host, and a path (e.g. /*).');
    const [, scheme, authority, path, fragment] = parts;
    const hostParts = /^(\*|(?:\*\.)?[^:*\s]+)(?::(\*|\d+))?$/.exec(authority);
    if (!hostParts) throw new Error('Use an exact host, *.example.com, or *.');
    const host = hostParts[1].toLowerCase();
    const baseHost = host.startsWith('*.') ? host.slice(2) : host;
    const internal = scheme === 'chrome' || scheme === 'brave';
    if (internal && (hostParts[2] || host.startsWith('*.'))) {
      throw new Error('Use an exact page name or * without a port for browser-internal pages.');
    }
    if (scheme === 'chrome-extension' && (hostParts[2] || (host !== '*' && !/^[a-p]{32}$/.test(host)))) {
      throw new Error('Use an extension ID or * without a port for chrome-extension://.');
    }
    if (baseHost !== '*') {
      let parsed;
      try { parsed = new URL(`https://${baseHost}/`); } catch { /* handled below */ }
      if (!parsed || parsed.hostname !== baseHost || parsed.username || parsed.password) {
        throw new Error('Enter a valid hostname.');
      }
    }
    const port = hostParts[2];
    if (port && port !== '*' && Number(port) > 65535) throw new Error('Port must be 0 through 65535.');
    const pathMatches = wildcard(path);
    // Single-page apps such as Contentstack keep their route in the fragment
    // (#!/stack/...). A pattern without # still ignores the fragment.
    const fragmentMatches = fragment === undefined ? () => true : wildcard(fragment);
    return (value) => {
      let url;
      try { url = new URL(value); } catch { return false; }
      // Keep *:// limited to web pages so existing catch-all rules do not
      // start matching extension or browser-internal pages after an update.
      // Brave may expose its internal URLs with Chrome's scheme in tab events.
      if (internal) {
        if (!['chrome:', 'brave:'].includes(url.protocol)) return false;
      } else if (scheme === '*' ? !['http:', 'https:'].includes(url.protocol) : url.protocol !== `${scheme}:`) return false;
      const hostname = url.hostname.toLowerCase();
      if (host !== '*' && hostname !== baseHost && !(host.startsWith('*.') && hostname.endsWith(`.${baseHost}`))) return false;
      const actualPort = url.port || (url.protocol === 'https:' ? '443' : '80');
      if (port && port !== '*' && Number(port) !== Number(actualPort)) return false;
      return pathMatches(url.pathname) && fragmentMatches(url.hash.slice(1));
    };
  }

  // `*` matches any text, and a trailing `/*` also matches the text before it.
  function wildcard(pattern) {
    const escaped = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const regex = new RegExp(`^${escaped}$`);
    const root = pattern.endsWith('/*') ? pattern.slice(0, -2) : null;
    return (value) => regex.test(value) || value === root;
  }

  function parsePatterns(text) {
    return text.split(/\r?\n/).map((text, index) => {
      const trimmed = text.trim();
      const enabled = !trimmed.startsWith('#');
      return { pattern: (enabled ? trimmed : trimmed.slice(1)).trim(), enabled, line: index + 1 };
    }).filter((entry) => entry.pattern);
  }

  // Older versions stored one rule per URL or duplicate group sections. Merge
  // consecutive entries for
  // the same group so migration never changes priority between overlapping URLs.
  function toGroups(rules) {
    if (!Array.isArray(rules)) return [];
    const groups = [];
    for (const rule of rules) {
      if (!rule || typeof rule.groupName !== 'string') continue;
      const patterns = typeof rule.patterns === 'string' ? rule.patterns
        : typeof rule.pattern === 'string' ? `${rule.enabled === false ? '# ' : ''}${rule.pattern}` : null;
      if (patterns === null) continue;
      const previous = groups.at(-1);
      if (previous && previous.groupName.trim() === rule.groupName.trim()) {
        previous.patterns += `${previous.patterns && patterns ? '\n' : ''}${patterns}`;
      } else {
        groups.push({ id: rule.id, groupName: rule.groupName, patterns });
      }
    }
    return groups;
  }

  function firstMatch(rules, url) {
    if (!Array.isArray(rules)) return undefined;
    for (const rule of rules) {
      if (!rule || rule.enabled === false || typeof rule.groupName !== 'string' || !rule.groupName.trim()) continue;
      try {
        const patterns = typeof rule.patterns === 'string'
          ? parsePatterns(rule.patterns) : [{ pattern: rule.pattern, enabled: true }];
        for (const entry of patterns) {
          if (!entry.enabled) continue;
          try {
            if (compile(entry.pattern)(url)) return { ...rule, pattern: entry.pattern, groupName: rule.groupName.trim() };
          } catch { /* Skip invalid lines without hiding later valid patterns. */ }
        }
      } catch { /* Ignore invalid rules from older versions or other devices. */ }
    }
  }
  // Wildcards the popup offers for a tab's URL, narrowest first. Returns an
  // empty list for URLs that rules cannot target, such as file:// pages.
  function suggest(value) {
    let url;
    try { url = new URL(value); } catch { return []; }
    const scheme = url.protocol.slice(0, -1);
    if (!['http', 'https', 'chrome-extension', 'chrome', 'brave'].includes(scheme) || !url.host) return [];
    const base = `${scheme}://${url.host}`;
    // Keep single-page app routes such as Contentstack's #!/stack/<id>/...
    const route = /^#!?\//.test(url.hash) ? url.hash.slice(1) : '';
    const page = `${base}${url.pathname}${route ? `#${route}` : ''}`;
    const presets = [{ label: 'This page', pattern: page }];
    const section = sectionPattern(url, base, route);
    if (section) presets.push(section);
    presets.push({ label: 'Whole site', pattern: `${base}/*` });
    return presets.filter((preset, index) => presets.findIndex((other) => other.pattern === preset.pattern) === index);
  }

  function sectionPattern(url, base, route) {
    if (route) {
      const bang = route.startsWith('!') ? '!' : '';
      const parts = route.replace(/^!?\//, '').split('/').filter(Boolean);
      if (!parts.length) return null;
      const kept = parts.slice(0, parts[0] === 'stack' ? 2 : 1);
      return { label: parts[0] === 'stack' ? 'This stack' : 'This section', pattern: `${base}${url.pathname}#${bang}/${kept.join('/')}/*` };
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (!parts.length) return null;
    if (url.hostname === 'github.com' && parts.length >= 2) {
      return { label: 'This repo', pattern: `${base}/${parts[0]}/${parts[1]}/*` };
    }
    if (url.hostname.endsWith('basecamp.com') && ['buckets', 'projects'].includes(parts[1]) && parts.length >= 3) {
      return { label: 'This project', pattern: `${base}/${parts.slice(0, 3).join('/')}/*` };
    }
    return { label: 'This section', pattern: `${base}/${parts[0]}/*` };
  }

  // Append a wildcard to the named group, or add the group at the end (lowest
  // priority). Returns rules in the Options page layout.
  function addPattern(rules, groupName, pattern, newId) {
    const name = groupName.trim();
    const groups = toGroups(rules).map((group) => ({ ...group }));
    const existing = groups.find((group) => group.groupName.trim() === name);
    if (!existing) return [...groups, { id: newId, groupName: name, patterns: pattern }];
    const kept = existing.patterns.replace(/\s+$/, '');
    existing.patterns = kept ? `${kept}\n${pattern}` : pattern;
    return groups;
  }

  return { addPattern, compile, firstMatch, parsePatterns, suggest, toGroups };
})();
