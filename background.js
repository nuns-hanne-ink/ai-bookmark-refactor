import {
  checkUrlHealth,
  findDuplicateGroups,
  getBookmarkTreeSnapshot,
  getOrCreateQuarantineFolder,
  getQuarantineFolderTitle,
  isPinnedBookmark,
  isQuarantineExcluded,
  pickPrimaryBookmark,
  removeEmptyFolders,
  resolveTargetFolder,
  sortAllFolders,
} from './lib/bookmarks.js';
import { classifyBookmarksBatch, designFolderTaxonomy } from './lib/gemini.js';
import {
  applyRemoteTree,
  fetchBookmarksFromGist,
  pushBookmarksToGist,
  testGistToken,
} from './lib/gistSync.js';

const ALARM_NAME = 'periodicBookmarkCheck';

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.8-flash',
  autoClassifyOnCreate: true,
  allowCreateNewFolder: true,
  granularity: 'balanced', // 'coarse' | 'balanced' | 'detailed'
  zeroBasedRefactor: true,
  protectBarRoot: true,
  pinnedPatterns: '',
  renameMode: 'missing_only', // 'missing_only' | 'shorten' | 'none'
  quarantineFolderMode: 'hidden', // 'hidden' | 'nonempty_icon' | 'nonempty_full' | 'always_icon' | 'always_full'
  quarantineExcludePatterns: '',
  scheduleInterval: 'weekly', // 'off' | 'daily' | 'weekly'
  sortMode: 'domain_title', // 'none' | 'domain_title' | 'title_asc'
  customRules: '',
  githubToken: '',
  syncAutoMode: 'off', // 'off' | 'push_on_refactor' | 'pull_merge_on_startup' | 'pull_mirror_on_startup'
};

let isBusy = false;

function resolveQuarantineMode(settings) {
  if (settings.quarantineFolderMode) return settings.quarantineFolderMode;
  return settings.showQuarantineFolder ? 'nonempty_full' : 'hidden';
}

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  merged.quarantineFolderMode = resolveQuarantineMode(stored.settings || {});
  return merged;
}

/**
 * Sync the quarantine folder's visibility, title, and empty-folder cleanup with current settings.
 */
async function syncQuarantineFolderState(settings) {
  const mode = resolveQuarantineMode(settings);
  const folderTitle = getQuarantineFolderTitle(mode);
  const snapshot = await getBookmarkTreeSnapshot();
  const state = await getState();
  const qItems = snapshot.bookmarks.filter((b) => b.inQuarantine);
  const hidden = state.hiddenQuarantine || [];

  if (mode === 'hidden') {
    const existingUrls = new Set(hidden.map((x) => x.url));
    const moved = [];
    for (const item of qItems) {
      if (!existingUrls.has(item.url)) {
        moved.push({
          title: item.title || item.url,
          url: item.url,
          originalFolder: item.folderPath,
          reason: '隔離済み',
          at: new Date().toISOString(),
        });
      }
    }
    if (snapshot.quarantineFolderId) {
      try {
        await chrome.bookmarks.removeTree(snapshot.quarantineFolderId);
      } catch {
        // Ignore if already removed
      }
    }
    if (moved.length > 0) {
      await saveState({ hiddenQuarantine: [...moved, ...hidden] });
    }
    return;
  }

  const isAlways = mode === 'always_icon' || mode === 'always_full';

  if (hidden.length > 0) {
    const qId = await getOrCreateQuarantineFolder(snapshot.defaultBarId, folderTitle);
    for (const item of hidden) {
      await chrome.bookmarks.create({
        parentId: qId,
        title: item.title || item.url,
        url: item.url,
      });
    }
    await saveState({ hiddenQuarantine: [] });
    return;
  }

  if (isAlways) {
    await getOrCreateQuarantineFolder(snapshot.defaultBarId, folderTitle);
  } else if (snapshot.quarantineFolderId) {
    if (qItems.length === 0) {
      try {
        await chrome.bookmarks.removeTree(snapshot.quarantineFolderId);
      } catch {
        // Ignore if already removed
      }
    } else {
      await getOrCreateQuarantineFolder(snapshot.defaultBarId, folderTitle);
    }
  }
}

async function getState() {
  const stored = await chrome.storage.local.get('state');
  return {
    lastRunAt: null,
    lastSyncAt: null,
    lastSummary: '',
    duplicateAlerts: [],
    brokenAlerts: [],
    hiddenQuarantine: [],
    ...(stored.state || {}),
  };
}

async function saveState(partial) {
  const current = await getState();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ state: next });
  await updateBadge();
  return next;
}

async function updateBadge() {
  try {
    const snapshot = await getBookmarkTreeSnapshot();
    const state = await getState();
    const qCount = snapshot.bookmarks.filter((b) => b.inQuarantine).length + (state.hiddenQuarantine?.length || 0);
    const alertCount = qCount + (state.duplicateAlerts?.length || 0);

    if (alertCount > 0) {
      await chrome.action.setBadgeText({ text: String(Math.min(alertCount, 99)) });
      await chrome.action.setBadgeBackgroundColor({ color: qCount > 0 ? '#d9534f' : '#f0ad4e' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // Ignore badge errors
  }
}

async function syncAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARM_NAME);
  if (settings.scheduleInterval === 'daily') {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 60 * 24 });
  } else if (settings.scheduleInterval === 'weekly') {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 60 * 24 * 7 });
  }
}

function notifyUser(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
  });
}

/**
 * Merge duplicate bookmarks and quarantine broken links.
 */
async function runDuplicateAndLinkCheck() {
  const snapshot = await getBookmarkTreeSnapshot();
  const duplicateAlerts = [];
  const brokenAlerts = [];

  // 1. Deduplicate
  const dupGroups = findDuplicateGroups(snapshot.bookmarks);
  for (const group of dupGroups) {
    const primary = pickPrimaryBookmark(group.items);
    const removedFolders = [];
    for (const item of group.items) {
      if (item.id === primary.id) continue;
      try {
        await chrome.bookmarks.remove(item.id);
        removedFolders.push(item.folderPath);
      } catch {
        // Already removed
      }
    }
    if (removedFolders.length > 0) {
      duplicateAlerts.push({
        title: primary.title || group.url,
        url: group.url,
        keptFolder: primary.folderPath,
        removedCount: removedFolders.length,
        removedFrom: removedFolders,
        at: new Date().toISOString(),
      });
    }
  }

  // 2. Link health check (refresh snapshot after deduplication)
  const settings = await getSettings();
  const freshSnapshot = await getBookmarkTreeSnapshot();
  const activeBookmarks = freshSnapshot.bookmarks.filter(
    (b) =>
      !b.inQuarantine &&
      /^https?:\/\//i.test(b.url) &&
      !isQuarantineExcluded(b, settings.quarantineExcludePatterns)
  );

  const qMode = resolveQuarantineMode(settings);
  const showFolder = qMode !== 'hidden';
  const folderTitle = getQuarantineFolderTitle(qMode);
  let quarantineId = showFolder ? freshSnapshot.quarantineFolderId : null;
  const newlyHiddenQuarantine = [];
  const batchSize = 8;

  for (let i = 0; i < activeBookmarks.length; i += batchSize) {
    const batch = activeBookmarks.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (bm) => ({ bm, health: await checkUrlHealth(bm.url) }))
    );

    for (const { bm, health } of results) {
      if (health.status === 'BROKEN') {
        try {
          if (showFolder) {
            if (!quarantineId) {
              quarantineId = await getOrCreateQuarantineFolder(freshSnapshot.defaultBarId, folderTitle);
            }
            await chrome.bookmarks.move(bm.id, { parentId: quarantineId });
          } else {
            await chrome.bookmarks.remove(bm.id);
            newlyHiddenQuarantine.push({
              title: bm.title || bm.url,
              url: bm.url,
              originalFolder: bm.folderPath,
              reason: health.reason,
              at: new Date().toISOString(),
            });
          }
          brokenAlerts.push({
            title: bm.title || bm.url,
            url: bm.url,
            originalFolder: bm.folderPath,
            reason: health.reason,
            at: new Date().toISOString(),
          });
        } catch {
          // Ignore move/remove errors
        }
      }
    }
  }

  if (newlyHiddenQuarantine.length > 0) {
    const state = await getState();
    const existingHidden = state.hiddenQuarantine || [];
    const existingUrls = new Set(existingHidden.map((x) => x.url));
    const mergedHidden = [
      ...newlyHiddenQuarantine.filter((x) => !existingUrls.has(x.url)),
      ...existingHidden,
    ];
    await saveState({ hiddenQuarantine: mergedHidden });
  }

  await syncQuarantineFolderState(settings);

  return { duplicateAlerts, brokenAlerts };
}

/**
 * Full AI refactoring: duplicates + broken links + AI folder classification.
 */
async function runFullRefactor({ classifyAll = true } = {}) {
  if (isBusy) {
    return { ok: false, error: '現在別の整理処理を実行中です。' };
  }
  isBusy = true;

  try {
    const settings = await getSettings();
    if (classifyAll && !settings.apiKey?.trim()) {
      return { ok: false, error: '設定画面から Gemini API キーを設定してください。' };
    }

    const { duplicateAlerts, brokenAlerts } = await runDuplicateAndLinkCheck();

    let movedCount = 0;
    let renamedCount = 0;
    let removedEmptyCount = 0;
    let newFoldersCreated = [];

    if (classifyAll) {
      const snapshot = await getBookmarkTreeSnapshot();
      const allActive = snapshot.bookmarks.filter((b) => !b.inQuarantine);

      // Keep pinned items on the bookmarks bar root, and optionally protect all bar-root bookmarks
      const targets = [];
      for (const bm of allActive) {
        if (isPinnedBookmark(bm, settings.pinnedPatterns)) {
          if (bm.parentId !== snapshot.defaultBarId) {
            await chrome.bookmarks.move(bm.id, { parentId: snapshot.defaultBarId });
            movedCount++;
          }
          continue;
        }
        if (settings.protectBarRoot && bm.parentId === snapshot.defaultBarId) {
          continue;
        }
        targets.push(bm);
      }

      const apiKey = settings.apiKey.trim();

      let designedFolders = null;
      if (settings.zeroBasedRefactor && targets.length > 0) {
        designedFolders = await designFolderTaxonomy({
          bookmarks: targets,
          granularity: settings.granularity,
          customRules: settings.customRules,
          apiKey,
          model: settings.model,
        });
      }

      const chunkSize = 20;
      for (let i = 0; i < targets.length; i += chunkSize) {
        const chunk = targets.slice(i, i + chunkSize);
        const availableFolders = designedFolders && designedFolders.length > 0
          ? designedFolders
          : snapshot.folders.map((f) => f.path);

        const decisions = await classifyBookmarksBatch({
          bookmarks: chunk,
          existingFolderPaths: availableFolders,
          allowCreateNew: settings.allowCreateNewFolder || settings.zeroBasedRefactor,
          granularity: settings.granularity,
          zeroBased: Boolean(settings.zeroBasedRefactor),
          renameMode: settings.renameMode,
          customRules: settings.customRules,
          apiKey,
          model: settings.model,
        });

        for (const dec of decisions) {
          const bm = chunk.find((b) => b.id === dec.id);
          if (!bm) continue;

          const beforeFoldersCount = snapshot.folders.length;
          const targetFolderId = await resolveTargetFolder(
            dec.targetFolder,
            snapshot,
            settings.allowCreateNewFolder || settings.zeroBasedRefactor,
            snapshot.defaultBarId
          );

          if (snapshot.folders.length > beforeFoldersCount) {
            newFoldersCreated.push(dec.targetFolder);
            if (designedFolders && !designedFolders.includes(dec.targetFolder)) {
              designedFolders.push(dec.targetFolder);
            }
          }

          if (targetFolderId && targetFolderId !== bm.parentId) {
            await chrome.bookmarks.move(bm.id, { parentId: targetFolderId });
            movedCount++;
          }

          const origTrim = (bm.title || '').trim();
          const newTitle = (dec.cleanTitle || '').trim();
          const shouldRename =
            settings.renameMode === 'shorten'
              ? Boolean(newTitle && newTitle !== origTrim)
              : settings.renameMode === 'missing_only'
                ? Boolean(newTitle && (!origTrim || origTrim === bm.url) && newTitle !== origTrim)
                : false;

          if (shouldRename) {
            await chrome.bookmarks.update(bm.id, { title: newTitle });
            renamedCount++;
          }
        }
      }

      if (settings.zeroBasedRefactor) {
        removedEmptyCount = await removeEmptyFolders();
      }
    }

    let sortedFoldersCount = 0;
    if (classifyAll && settings.sortMode && settings.sortMode !== 'none') {
      const snapForSort = await getBookmarkTreeSnapshot();
      sortedFoldersCount = await sortAllFolders(settings.sortMode, {
        barId: snapForSort.defaultBarId,
        skipBarRootBookmarks: Boolean(settings.protectBarRoot),
      });
    }

    const summaryParts = [];
    if (classifyAll) summaryParts.push(`AI整理: ${movedCount}件移動`);
    if (renamedCount > 0) summaryParts.push(`リネーム: ${renamedCount}件`);
    if (newFoldersCreated.length > 0) summaryParts.push(`新規フォルダ: ${newFoldersCreated.length}個`);
    if (removedEmptyCount > 0) summaryParts.push(`空フォルダ削除: ${removedEmptyCount}個`);
    if (sortedFoldersCount > 0) summaryParts.push(`並び替え: ${sortedFoldersCount}フォルダ`);
    if (duplicateAlerts.length > 0) summaryParts.push(`重複統合: ${duplicateAlerts.length}組`);
    if (brokenAlerts.length > 0) summaryParts.push(`リンク切れ隔離: ${brokenAlerts.length}件`);
    if (summaryParts.length === 0) summaryParts.push('変更・問題なし');

    let lastSyncAt = (await getState()).lastSyncAt;
    if (classifyAll && settings.syncAutoMode === 'push_on_refactor' && settings.githubToken?.trim()) {
      try {
        const pushRes = await pushBookmarksToGist(settings.githubToken.trim());
        lastSyncAt = pushRes.updatedAt;
        summaryParts.push('Gist同期済');
      } catch {
        summaryParts.push('Gist自動Push失敗');
      }
    }

    const summary = summaryParts.join(' / ');

    await saveState({
      lastRunAt: new Date().toISOString(),
      lastSyncAt,
      lastSummary: summary,
      duplicateAlerts: duplicateAlerts.slice(0, 30),
      brokenAlerts: brokenAlerts.length > 0 ? brokenAlerts.slice(0, 50) : (await getState()).brokenAlerts,
    });

    if (duplicateAlerts.length > 0 || brokenAlerts.length > 0) {
      notifyUser(
        'AI Bookmark Refactor 完了',
        summary
      );
    }

    return {
      ok: true,
      summary,
      movedCount,
      newFoldersCreated: [...new Set(newFoldersCreated)],
      duplicateCount: duplicateAlerts.length,
      brokenCount: brokenAlerts.length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    isBusy = false;
  }
}

/**
 * Auto-classify & deduplicate when a user adds a single new bookmark.
 */
chrome.bookmarks.onCreated.addListener((id, node) => {
  if (isBusy || !node.url) return;

  setTimeout(async () => {
    if (isBusy) return;
    isBusy = true;
    try {
      const settings = await getSettings();
      const snapshot = await getBookmarkTreeSnapshot();
      const createdBm = snapshot.bookmarks.find((b) => b.id === id);
      if (!createdBm || createdBm.inQuarantine) return;

      // 1. Check for duplicate URL
      const sameUrlItems = snapshot.bookmarks.filter(
        (b) => !b.inQuarantine && b.url.trim() === createdBm.url.trim()
      );
      if (sameUrlItems.length > 1) {
        const primary = pickPrimaryBookmark(sameUrlItems);
        const toRemove = primary.id === createdBm.id
          ? sameUrlItems.find((b) => b.id !== primary.id)
          : createdBm;

        if (toRemove) {
          await chrome.bookmarks.remove(toRemove.id);
          const state = await getState();
          const newAlert = {
            title: primary.title || createdBm.url,
            url: createdBm.url,
            keptFolder: primary.folderPath,
            removedCount: 1,
            removedFrom: [toRemove.folderPath],
            at: new Date().toISOString(),
          };
          await saveState({
            duplicateAlerts: [newAlert, ...(state.duplicateAlerts || [])].slice(0, 30),
          });
          notifyUser(
            '重複ブックマークを検出・統合しました',
            `「${primary.title || createdBm.url}」は既に「${primary.folderPath}」に保存されていたため1つに統合しました。`
          );
          return;
        }
      }

      // 2. Pinned items stay directly on the bookmarks bar (skip AI folder classification)
      if (isPinnedBookmark(createdBm, settings.pinnedPatterns)) {
        if (createdBm.parentId !== snapshot.defaultBarId) {
          await chrome.bookmarks.move(createdBm.id, { parentId: snapshot.defaultBarId });
        }
        return;
      }

      // 3. AI Auto-classification
      if (!settings.autoClassifyOnCreate || !settings.apiKey?.trim()) return;

      const decisions = await classifyBookmarksBatch({
        bookmarks: [createdBm],
        existingFolderPaths: snapshot.folders.map((f) => f.path),
        allowCreateNew: settings.allowCreateNewFolder,
        granularity: settings.granularity,
        zeroBased: false,
        renameMode: settings.renameMode,
        customRules: settings.customRules,
        apiKey: settings.apiKey.trim(),
        model: settings.model,
      });

      const dec = decisions[0];
      if (!dec) return;

      const targetFolderId = await resolveTargetFolder(
        dec.targetFolder,
        snapshot,
        settings.allowCreateNewFolder,
        snapshot.defaultBarId
      );

      if (targetFolderId && targetFolderId !== createdBm.parentId) {
        await chrome.bookmarks.move(createdBm.id, { parentId: targetFolderId });
      }
      const origTrim = createdBm.title.trim();
      const newTitle = (dec.cleanTitle || '').trim();
      const shouldRename =
        settings.renameMode === 'shorten'
          ? Boolean(newTitle && newTitle !== origTrim)
          : settings.renameMode === 'missing_only'
            ? Boolean(newTitle && (!origTrim || origTrim === createdBm.url) && newTitle !== origTrim)
            : false;
      if (shouldRename) {
        await chrome.bookmarks.update(createdBm.id, { title: newTitle });
      }
      if (settings.sortMode && settings.sortMode !== 'none') {
        await sortAllFolders(settings.sortMode, {
          barId: snapshot.defaultBarId,
          skipBarRootBookmarks: Boolean(settings.protectBarRoot),
        });
      }
    } catch {
      // Silently ignore background single-item errors
    } finally {
      isBusy = false;
    }
  }, 1800);
});

let quarantineCleanupTimer = null;

function scheduleQuarantineAutoCleanup() {
  if (isBusy) return;
  if (quarantineCleanupTimer) clearTimeout(quarantineCleanupTimer);
  quarantineCleanupTimer = setTimeout(async () => {
    if (isBusy) return;
    isBusy = true;
    try {
      const settings = await getSettings();
      const mode = resolveQuarantineMode(settings);
      if (mode === 'nonempty_icon' || mode === 'nonempty_full') {
        const snapshot = await getBookmarkTreeSnapshot();
        const qItems = snapshot.bookmarks.filter((b) => b.inQuarantine);
        if (snapshot.quarantineFolderId && qItems.length === 0) {
          try {
            await chrome.bookmarks.removeTree(snapshot.quarantineFolderId);
          } catch {
            // Ignore if already removed
          }
        }
      }
      await updateBadge();
    } catch {
      // Ignore cleanup errors
    } finally {
      isBusy = false;
    }
  }, 350);
}

chrome.bookmarks.onRemoved.addListener(() => {
  scheduleQuarantineAutoCleanup();
});

chrome.bookmarks.onMoved.addListener(() => {
  scheduleQuarantineAutoCleanup();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    // Periodic check: links + duplicates (don't unexpectedly shuffle existing OK folders unless user runs full refactor)
    await runFullRefactor({ classifyAll: false });
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await syncAlarm();
  await updateBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncAlarm();
  await updateBadge();

  const settings = await getSettings();
  if (
    settings.githubToken?.trim() &&
    (settings.syncAutoMode === 'pull_merge_on_startup' || settings.syncAutoMode === 'pull_mirror_on_startup') &&
    !isBusy
  ) {
    isBusy = true;
    try {
      const remote = await fetchBookmarksFromGist(settings.githubToken.trim());
      if (remote) {
        const mode = settings.syncAutoMode === 'pull_mirror_on_startup' ? 'mirror' : 'merge';
        await applyRemoteTree(remote, mode);
        await saveState({ lastSyncAt: new Date().toISOString() });
      }
    } catch {
      // Ignore silent startup sync failures
    } finally {
      isBusy = false;
    }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'GET_STATUS') {
      const snapshot = await getBookmarkTreeSnapshot();
      const state = await getState();
      const settings = await getSettings();
      const folderQCount = snapshot.bookmarks.filter((b) => b.inQuarantine).length;
      const hiddenQCount = state.hiddenQuarantine?.length || 0;
      const quarantineCount = folderQCount + hiddenQCount;
      const activeCount = snapshot.bookmarks.length - folderQCount;
      sendResponse({
        ok: true,
        isBusy,
        activeCount,
        quarantineCount,
        hasApiKey: Boolean(settings.apiKey?.trim()),
        hasSyncToken: Boolean(settings.githubToken?.trim()),
        state,
      });
    } else if (msg.type === 'RUN_FULL_REFACTOR') {
      const res = await runFullRefactor({ classifyAll: true });
      sendResponse(res);
    } else if (msg.type === 'RUN_LINK_AND_DUP_CHECK') {
      const res = await runFullRefactor({ classifyAll: false });
      sendResponse(res);
    } else if (msg.type === 'SORT_ONLY') {
      if (isBusy) {
        sendResponse({ ok: false, error: '現在別の整理処理を実行中です。' });
        return;
      }
      isBusy = true;
      try {
        const settings = await getSettings();
        const snapshot = await getBookmarkTreeSnapshot();
        const mode = settings.sortMode === 'none' ? 'domain_title' : settings.sortMode;
        const count = await sortAllFolders(mode, {
          barId: snapshot.defaultBarId,
          skipBarRootBookmarks: Boolean(settings.protectBarRoot),
        });
        sendResponse({ ok: true, sortedFoldersCount: count, mode });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'SYNC_PUSH') {
      if (isBusy) {
        sendResponse({ ok: false, error: '現在別の処理を実行中です。' });
        return;
      }
      isBusy = true;
      try {
        const settings = await getSettings();
        const res = await pushBookmarksToGist(settings.githubToken);
        await saveState({ lastSyncAt: res.updatedAt });
        sendResponse({ ok: true, updatedAt: res.updatedAt });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'SYNC_PULL_MERGE' || msg.type === 'SYNC_PULL_MIRROR') {
      if (isBusy) {
        sendResponse({ ok: false, error: '現在別の処理を実行中です。' });
        return;
      }
      isBusy = true;
      try {
        const settings = await getSettings();
        const remote = await fetchBookmarksFromGist(settings.githubToken);
        if (!remote) {
          sendResponse({ ok: false, error: 'GitHub Gist に同期データが見つかりません。先に別のブラウザで「Gistへ保存」を実行してください。' });
          return;
        }
        const mode = msg.type === 'SYNC_PULL_MIRROR' ? 'mirror' : 'merge';
        const res = await applyRemoteTree(remote, mode);
        await saveState({ lastSyncAt: new Date().toISOString() });
        sendResponse({ ok: true, ...res, mode });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'SYNC_TEST_GIST') {
      try {
        const res = await testGistToken(msg.token);
        sendResponse({ ok: true, login: res.login });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    } else if (msg.type === 'EMPTY_QUARANTINE') {
      isBusy = true;
      try {
        const settings = await getSettings();
        const mode = resolveQuarantineMode(settings);
        const snapshot = await getBookmarkTreeSnapshot();
        const qItems = snapshot.bookmarks.filter((b) => b.inQuarantine);
        for (const item of qItems) {
          await chrome.bookmarks.remove(item.id);
        }
        const keepEmptyFolder = mode === 'always_icon' || mode === 'always_full';
        if (snapshot.quarantineFolderId && !keepEmptyFolder) {
          try {
            await chrome.bookmarks.removeTree(snapshot.quarantineFolderId);
          } catch {
            // Ignore if already removed
          }
        }
        const state = await getState();
        const hiddenCount = state.hiddenQuarantine?.length || 0;
        await saveState({ brokenAlerts: [], hiddenQuarantine: [] });
        sendResponse({ ok: true, deletedCount: qItems.length + hiddenCount });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'RESTORE_HIDDEN_QUARANTINE') {
      isBusy = true;
      try {
        const snapshot = await getBookmarkTreeSnapshot();
        const state = await getState();
        const item = (state.hiddenQuarantine || []).find((x) => x.url === msg.url);
        if (item) {
          await chrome.bookmarks.create({
            parentId: snapshot.defaultBarId,
            title: item.title || item.url,
            url: item.url,
          });
          await saveState({
            hiddenQuarantine: (state.hiddenQuarantine || []).filter((x) => x.url !== msg.url),
            brokenAlerts: (state.brokenAlerts || []).filter((x) => x.url !== msg.url),
          });
        }
        sendResponse({ ok: true });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'SYNC_QUARANTINE_VISIBILITY') {
      isBusy = true;
      try {
        const settings = await getSettings();
        await syncQuarantineFolderState(settings);
        await updateBadge();
        sendResponse({ ok: true });
      } finally {
        isBusy = false;
      }
    } else if (msg.type === 'CLEAR_DUP_ALERTS') {
      await saveState({ duplicateAlerts: [] });
      sendResponse({ ok: true });
    } else if (msg.type === 'SYNC_ALARM') {
      await syncAlarm();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })();
  return true; // keep message channel open for async response
});
