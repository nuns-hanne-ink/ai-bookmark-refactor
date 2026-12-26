export const QUARANTINE_FOLDER_NAME = '🗑️ 削除候補';
export const QUARANTINE_FOLDER_ICON = '🗑️';

export function isQuarantineFolder(node) {
  if (!node || node.url) return false;
  const t = (node.title || '').trim();
  return t === QUARANTINE_FOLDER_NAME || t === QUARANTINE_FOLDER_ICON;
}

export function getQuarantineFolderTitle(mode) {
  return mode === 'nonempty_icon' || mode === 'always_icon'
    ? QUARANTINE_FOLDER_ICON
    : QUARANTINE_FOLDER_NAME;
}

export function isIgnoredSystemFolder(node) {
  if (!node || node.url) return false;
  if (node.folderType === 'trash') return true;
  const t = (node.title || '').trim().toLowerCase();
  return t === 'trash' || t === 'ごみ箱' || t === 'ゴミ箱';
}

/**
 * Traverse chrome.bookmarks.getTree() and return a flat snapshot of folders & bookmarks.
 */
export async function getBookmarkTreeSnapshot() {
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];
  const topChildren = root?.children || [];

  // topChildren[0] is typically Bookmarks Bar, topChildren[1] is Other Bookmarks
  const defaultBarId = topChildren[0]?.id || '1';
  const defaultOtherId = topChildren[1]?.id || defaultBarId;

  const folders = [];
  const bookmarks = [];
  let quarantineFolderId = null;

  function walk(node, pathParts, inQuarantine) {
    if (!node) return;

    const isRootContainer = node.id === '0' || topChildren.some((c) => c.id === node.id);

    if (!node.url) {
      // Skip Vivaldi's built-in Trash folder completely
      if (isIgnoredSystemFolder(node)) return;

      // Folder
      const isQuarantine = isQuarantineFolder(node);
      if (isQuarantine && !quarantineFolderId) {
        quarantineFolderId = node.id;
      }

      const nextPathParts = isRootContainer ? [] : [...pathParts, node.title];
      if (!isRootContainer && !isQuarantine) {
        folders.push({
          id: node.id,
          parentId: node.parentId,
          title: node.title,
          path: nextPathParts.join(' / '),
        });
      }

      for (const child of node.children || []) {
        walk(child, nextPathParts, inQuarantine || isQuarantine);
      }
    } else {
      // Bookmark item
      bookmarks.push({
        id: node.id,
        parentId: node.parentId,
        title: node.title || '',
        url: node.url,
        dateAdded: node.dateAdded || 0,
        folderPath: pathParts.join(' / ') || '(ルート)',
        inQuarantine,
      });
    }
  }

  walk(root, [], false);

  return {
    folders,
    bookmarks,
    defaultBarId,
    defaultOtherId,
    quarantineFolderId,
  };
}

/**
 * Find or create the quarantine folder ("🗑️ 削除候補" or "🗑️"), updating its title if needed.
 */
export async function getOrCreateQuarantineFolder(defaultParentId, title = QUARANTINE_FOLDER_NAME) {
  const snapshot = await getBookmarkTreeSnapshot();
  if (snapshot.quarantineFolderId) {
    try {
      const [node] = await chrome.bookmarks.get(snapshot.quarantineFolderId);
      if (node && node.title !== title) {
        await chrome.bookmarks.update(snapshot.quarantineFolderId, { title });
      }
    } catch {
      // Ignore title update errors
    }
    return snapshot.quarantineFolderId;
  }
  const created = await chrome.bookmarks.create({
    parentId: defaultParentId,
    title,
  });
  return created.id;
}

/**
 * Find an existing folder by path (e.g. "開発・API・AI" or "A / B") or create it if allowed.
 * Returns folder id, or null if not found and creation is disabled.
 */
export async function resolveTargetFolder(targetPath, snapshot, allowCreateNew, defaultParentId) {
  const cleaned = (targetPath || '').trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    return defaultParentId;
  }

  // Exact path match (case-insensitive)
  const lowerTarget = cleaned.toLowerCase();
  const exact = snapshot.folders.find((f) => f.path.toLowerCase() === lowerTarget);
  if (exact) {
    return exact.id;
  }

  // Single-segment title match
  const byTitle = snapshot.folders.find((f) => f.title.toLowerCase() === lowerTarget);
  if (byTitle) {
    return byTitle.id;
  }

  if (!allowCreateNew) {
    return null;
  }

  // Create nested folders if path contains " / "
  const segments = cleaned.split('/').map((s) => s.trim()).filter(Boolean);
  let currentParentId = defaultParentId;
  let currentPathParts = [];

  for (const seg of segments) {
    currentPathParts.push(seg);
    const candidatePath = currentPathParts.join(' / ').toLowerCase();
    const existing = snapshot.folders.find(
      (f) => f.path.toLowerCase() === candidatePath || (f.parentId === currentParentId && f.title.toLowerCase() === seg.toLowerCase())
    );
    if (existing) {
      currentParentId = existing.id;
    } else {
      const created = await chrome.bookmarks.create({
        parentId: currentParentId,
        title: seg,
      });
      snapshot.folders.push({
        id: created.id,
        parentId: currentParentId,
        title: seg,
        path: currentPathParts.join(' / '),
      });
      currentParentId = created.id;
    }
  }

  return currentParentId;
}

/**
 * Group duplicate bookmarks by normalized URL.
 * Returns array of groups where count > 1.
 */
export function findDuplicateGroups(bookmarks) {
  const map = new Map();
  for (const bm of bookmarks) {
    if (bm.inQuarantine) continue;
    const key = bm.url.trim();
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(bm);
  }

  const groups = [];
  for (const [url, items] of map.entries()) {
    if (items.length > 1) {
      groups.push({ url, items });
    }
  }
  return groups;
}

/**
 * Pick the best bookmark to keep in a duplicate group:
 * prefer non-empty title, then oldest dateAdded.
 */
export function pickPrimaryBookmark(items) {
  return [...items].sort((a, b) => {
    const aHasTitle = a.title.trim().length > 0 ? 1 : 0;
    const bHasTitle = b.title.trim().length > 0 ? 1 : 0;
    if (aHasTitle !== bHasTitle) return bHasTitle - aHasTitle;
    return (a.dateAdded || 0) - (b.dateAdded || 0);
  })[0];
}

/**
 * Check whether an HTTP(S) URL is reachable or broken.
 * Returns { status: 'OK' | 'RESTRICTED' | 'BROKEN' | 'SPECIAL', httpCode: number, reason: string }
 */
export async function checkUrlHealth(url) {
  if (!/^https?:\/\//i.test(url)) {
    return { status: 'SPECIAL', httpCode: 0, reason: 'Non-HTTP scheme' };
  }

  // Skip local/private network IPs? Wait: user wanted unreachable local IPs flagged too.
  // We'll test with a reasonable timeout.
  const tryFetch = async (method) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        cache: 'no-store',
      });
      clearTimeout(timer);
      return { ok: true, status: res.status };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Timeout' : (err?.message || 'Network error') };
    }
  };

  let res = await tryFetch('HEAD');
  if (!res.ok || [400, 403, 405, 501].includes(res.status)) {
    const getRes = await tryFetch('GET');
    if (getRes.ok || res.status === 0) {
      res = getRes;
    }
  }

  if (!res.ok) {
    return { status: 'BROKEN', httpCode: 0, reason: res.error || '接続不可' };
  }

  const code = res.status;
  if (code >= 200 && code < 400) {
    return { status: 'OK', httpCode: code, reason: `HTTP ${code}` };
  }
  if (code === 401 || code === 403 || code === 429) {
    return { status: 'RESTRICTED', httpCode: code, reason: `HTTP ${code} (アクセス制限/ログイン要)` };
  }
  return { status: 'BROKEN', httpCode: code, reason: `HTTP ${code}` };
}

function extractDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return (url || '').toLowerCase();
  }
}

function matchesPatternList(bm, patternsText) {
  if (!patternsText?.trim()) return false;
  const patterns = patternsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (patterns.length === 0) return false;

  const haystack = `${bm.url || ''} ${bm.title || ''}`.toLowerCase();
  return patterns.some((p) => haystack.includes(p));
}

/**
 * Check if a bookmark matches any user-configured pinned pattern (newline or comma separated).
 */
export function isPinnedBookmark(bm, pinnedPatternsText) {
  return matchesPatternList(bm, pinnedPatternsText);
}

/**
 * Check if a bookmark should be excluded from broken-link quarantine checks.
 */
export function isQuarantineExcluded(bm, excludePatternsText) {
  return matchesPatternList(bm, excludePatternsText);
}

/**
 * Sort subfolders (first, by title) and bookmarks inside every folder (excluding quarantine).
 * sortMode: 'none' | 'domain_title' | 'title_asc'
 */
export async function sortAllFolders(sortMode, { barId = null, skipBarRootBookmarks = false } = {}) {
  if (!sortMode || sortMode === 'none') {
    return 0;
  }

  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];
  let sortedFolders = 0;

  async function sortNode(node) {
    if (!node || node.url || !node.children) return;
    if (isQuarantineFolder(node) || isIgnoredSystemFolder(node)) return;

    const children = [...node.children];
    const subFolders = children.filter((c) => !c.url && !isIgnoredSystemFolder(c));
    const items = children.filter((c) => Boolean(c.url));

    // Recurse into subfolders first
    for (const sf of subFolders) {
      await sortNode(sf);
    }

    if (node.id === '0') return; // Never reorder top-level root containers

    // Keep subfolders sorted by name at the top, then sorted bookmarks
    const sortedSubFolders = [...subFolders].sort((a, b) =>
      (a.title || '').localeCompare(b.title || '', 'ja')
    );

    const keepItemOrder = Boolean(skipBarRootBookmarks && barId && node.id === barId);
    const sortedItems = keepItemOrder
      ? items
      : [...items].sort((a, b) => {
          if (sortMode === 'domain_title') {
            const da = extractDomain(a.url);
            const db = extractDomain(b.url);
            const cmp = da.localeCompare(db, 'en');
            if (cmp !== 0) return cmp;
          }
          return (a.title || a.url || '').localeCompare(b.title || b.url || '', 'ja');
        });

    const desiredOrder = [...sortedSubFolders, ...sortedItems];
    let changed = false;

    for (let idx = 0; idx < desiredOrder.length; idx++) {
      const target = desiredOrder[idx];
      // Check current index in live children before moving
      const currentChildren = await chrome.bookmarks.getChildren(node.id);
      const curIdx = currentChildren.findIndex((c) => c.id === target.id);
      if (curIdx !== idx) {
        await chrome.bookmarks.move(target.id, { parentId: node.id, index: idx });
        changed = true;
      }
    }

    if (changed) {
      sortedFolders++;
    }
  }

  await sortNode(root);
  return sortedFolders;
}

/**
 * Remove empty folders bottom-up (excluding top-level root containers and quarantine folder).
 */
export async function removeEmptyFolders() {
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];
  const topChildren = root?.children || [];
  let removed = 0;

  async function cleanNode(node) {
    if (!node || node.url) return false;
    if (isIgnoredSystemFolder(node)) return false;
    const isRootContainer = node.id === '0' || topChildren.some((c) => c.id === node.id);
    if (!isRootContainer && isQuarantineFolder(node)) return false;

    const children = node.children || [];
    let remaining = 0;

    for (const child of children) {
      if (child.url) {
        remaining++;
      } else {
        const wasDeleted = await cleanNode(child);
        if (!wasDeleted) {
          remaining++;
        }
      }
    }

    if (!isRootContainer && remaining === 0) {
      try {
        await chrome.bookmarks.remove(node.id);
        removed++;
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  await cleanNode(root);
  return removed;
}
