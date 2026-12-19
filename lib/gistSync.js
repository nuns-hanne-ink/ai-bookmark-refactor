import { QUARANTINE_FOLDER_NAME, isIgnoredSystemFolder } from './bookmarks.js';

const SYNC_FILE_NAME = 'bookmark_ai_sync.json';
const SYNC_DESCRIPTION = 'AI Bookmark Refactor Sync Data';

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token.trim()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

async function githubFetch(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...githubHeaders(token),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`GitHub認証エラー (${res.status}): トークンが無効か、gist 権限がありません。`);
  }
  return res;
}

/**
 * Find the sync Gist ID from local cache or by scanning the user's Gists.
 */
async function findSyncGistId(token) {
  const stored = await chrome.storage.local.get('gistSync');
  const cachedId = stored.gistSync?.gistId;
  if (cachedId) {
    const check = await fetch(`https://api.github.com/gists/${cachedId}`, {
      headers: githubHeaders(token),
    });
    if (check.ok) {
      return cachedId;
    }
    await chrome.storage.local.remove('gistSync');
  }

  // Search recent gists for SYNC_FILE_NAME
  const res = await githubFetch('https://api.github.com/gists?per_page=50', token);
  if (!res.ok) {
    throw new Error(`Gist一覧取得エラー (${res.status}): ${await res.text()}`);
  }
  const gists = await res.json();
  const match = gists.find((g) => g.files && Object.prototype.hasOwnProperty.call(g.files, SYNC_FILE_NAME));
  if (match) {
    await chrome.storage.local.set({ gistSync: { gistId: match.id } });
    return match.id;
  }
  return null;
}

/**
 * Serialize current bookmarks (excluding quarantine folder) into a portable tree.
 */
export async function exportPortableTree() {
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];
  const topChildren = root?.children || [];

  function serializeChildren(nodes) {
    const out = [];
    for (const n of nodes || []) {
      if (!n.url) {
        if (n.title === QUARANTINE_FOLDER_NAME || isIgnoredSystemFolder(n)) continue;
        out.push({
          type: 'folder',
          title: n.title || 'Untitled',
          children: serializeChildren(n.children),
        });
      } else {
        out.push({
          type: 'bookmark',
          title: n.title || '',
          url: n.url,
        });
      }
    }
    return out;
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    bar: serializeChildren(topChildren[0]?.children || []),
    other: serializeChildren(topChildren[1]?.children || []),
  };
}

/**
 * Upload current bookmark tree to a private GitHub Gist.
 */
export async function pushBookmarksToGist(token) {
  if (!token?.trim()) {
    throw new Error('設定画面から GitHub トークンを設定してください。');
  }

  const payload = await exportPortableTree();
  const contentStr = JSON.stringify(payload, null, 2);
  const gistId = await findSyncGistId(token);

  const body = JSON.stringify({
    description: SYNC_DESCRIPTION,
    public: false,
    files: {
      [SYNC_FILE_NAME]: { content: contentStr },
    },
  });

  const url = gistId
    ? `https://api.github.com/gists/${gistId}`
    : 'https://api.github.com/gists';

  const res = await githubFetch(url, token, {
    method: gistId ? 'PATCH' : 'POST',
    body,
  });

  if (!res.ok) {
    throw new Error(`Gist保存エラー (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
  await chrome.storage.local.set({ gistSync: { gistId: data.id } });
  return { updatedAt: payload.updatedAt, gistId: data.id };
}

/**
 * Download bookmark tree from the private GitHub Gist.
 */
export async function fetchBookmarksFromGist(token) {
  if (!token?.trim()) {
    throw new Error('設定画面から GitHub トークンを設定してください。');
  }

  const gistId = await findSyncGistId(token);
  if (!gistId) {
    return null;
  }

  const res = await githubFetch(`https://api.github.com/gists/${gistId}`, token);
  if (!res.ok) {
    throw new Error(`Gist取得エラー (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
  const fileObj = data.files?.[SYNC_FILE_NAME];
  if (!fileObj) return null;

  let rawContent = fileObj.content;
  if (fileObj.truncated && fileObj.raw_url) {
    const rawRes = await fetch(fileObj.raw_url);
    rawContent = await rawRes.text();
  }

  return JSON.parse(rawContent);
}

/**
 * Test GitHub token with Gist API access.
 */
export async function testGistToken(token) {
  if (!token?.trim()) {
    throw new Error('GitHub トークンを入力してください。');
  }
  const userRes = await githubFetch('https://api.github.com/user', token);
  if (!userRes.ok) {
    throw new Error(`GitHub接続エラー (${userRes.status})`);
  }
  const user = await userRes.json();

  // Also verify Gist read permission
  const gistRes = await githubFetch('https://api.github.com/gists?per_page=1', token);
  if (!gistRes.ok) {
    throw new Error(`Gist権限エラー (${gistRes.status}): トークンに gist 権限があるか確認してください。`);
  }

  return { login: user.login };
}

/**
 * Apply remote tree to local bookmarks.
 * mode: 'merge' (add missing folders/URLs without deleting) | 'mirror' (replace non-quarantine items)
 */
export async function applyRemoteTree(remotePayload, mode = 'merge') {
  const tree = await chrome.bookmarks.getTree();
  const topChildren = tree[0]?.children || [];
  const barId = topChildren[0]?.id || '1';
  const otherId = topChildren[1]?.id || barId;

  let addedCount = 0;

  async function clearContainer(containerId) {
    const children = await chrome.bookmarks.getChildren(containerId);
    for (const c of children) {
      if (!c.url && (c.title === QUARANTINE_FOLDER_NAME || isIgnoredSystemFolder(c))) continue;
      if (!c.url) {
        await chrome.bookmarks.removeTree(c.id);
      } else {
        await chrome.bookmarks.remove(c.id);
      }
    }
  }

  async function collectExistingUrls(containerId, set) {
    const children = await chrome.bookmarks.getChildren(containerId);
    for (const c of children) {
      if (!c.url && (c.title === QUARANTINE_FOLDER_NAME || isIgnoredSystemFolder(c))) continue;
      if (c.url) {
        set.add(c.url.trim());
      } else {
        await collectExistingUrls(c.id, set);
      }
    }
  }

  async function writeNodes(parentId, nodes, existingUrls) {
    const existingChildren = await chrome.bookmarks.getChildren(parentId);
    for (const n of nodes || []) {
      if (n.type === 'folder') {
        let folder = existingChildren.find((c) => !c.url && c.title === n.title);
        if (!folder) {
          folder = await chrome.bookmarks.create({ parentId, title: n.title });
        }
        await writeNodes(folder.id, n.children, existingUrls);
      } else if (n.type === 'bookmark' && n.url) {
        const cleanUrl = n.url.trim();
        if (mode === 'merge' && existingUrls.has(cleanUrl)) {
          continue;
        }
        await chrome.bookmarks.create({
          parentId,
          title: n.title || cleanUrl,
          url: cleanUrl,
        });
        existingUrls.add(cleanUrl);
        addedCount++;
      }
    }
  }

  if (mode === 'mirror') {
    await clearContainer(barId);
    if (otherId !== barId) {
      await clearContainer(otherId);
    }
  }

  const existingUrls = new Set();
  if (mode === 'merge') {
    await collectExistingUrls(barId, existingUrls);
    if (otherId !== barId) {
      await collectExistingUrls(otherId, existingUrls);
    }
  }

  await writeNodes(barId, remotePayload.bar, existingUrls);
  if (otherId !== barId) {
    await writeNodes(otherId, remotePayload.other, existingUrls);
  } else if (remotePayload.other?.length) {
    await writeNodes(barId, remotePayload.other, existingUrls);
  }

  return { addedCount, updatedAt: remotePayload.updatedAt };
}
