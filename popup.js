const activeCountEl = document.getElementById('activeCount');
const quarantineCountEl = document.getElementById('quarantineCount');
const lastRunEl = document.getElementById('lastRun');
const lastSyncEl = document.getElementById('lastSync');
const statusMsgEl = document.getElementById('statusMsg');

const btnFullRefactor = document.getElementById('btnFullRefactor');
const btnLinkCheck = document.getElementById('btnLinkCheck');
const btnSortOnly = document.getElementById('btnSortOnly');
const btnEmptyQuarantine = document.getElementById('btnEmptyQuarantine');
const btnSyncPush = document.getElementById('btnSyncPush');
const btnSyncPullMerge = document.getElementById('btnSyncPullMerge');
const btnSyncPullMirror = document.getElementById('btnSyncPullMirror');
const btnOptions = document.getElementById('btnOptions');
const btnClearDup = document.getElementById('btnClearDup');

const dupCard = document.getElementById('dupCard');
const dupList = document.getElementById('dupList');
const brokenCard = document.getElementById('brokenCard');
const brokenList = document.getElementById('brokenList');

function showStatus(text, isError = false) {
  statusMsgEl.textContent = text;
  statusMsgEl.className = `status-msg show ${isError ? 'err' : 'ok'}`;
}

function setButtonsDisabled(disabled) {
  btnFullRefactor.disabled = disabled;
  btnLinkCheck.disabled = disabled;
  btnSortOnly.disabled = disabled;
  btnEmptyQuarantine.disabled = disabled;
  btnSyncPush.disabled = disabled;
  btnSyncPullMerge.disabled = disabled;
  btnSyncPullMirror.disabled = disabled;
}

function formatTime(iso) {
  if (!iso) return 'まだ実行されていません';
  const d = new Date(iso);
  return d.toLocaleString('ja-JP');
}

function renderAlerts(state) {
  const dups = state?.duplicateAlerts || [];
  if (dups.length > 0) {
    dupCard.style.display = 'block';
    dupList.innerHTML = '';
    for (const d of dups) {
      const li = document.createElement('li');
      li.className = 'alert-item warn';
      li.innerHTML = `
        <div class="alert-title"></div>
        <div class="alert-meta"></div>
      `;
      li.querySelector('.alert-title').textContent = d.title;
      li.querySelector('.alert-meta').textContent = `重複 ${d.removedCount}件を統合 → 「${d.keptFolder}」に集約`;
      dupList.appendChild(li);
    }
  } else {
    dupCard.style.display = 'none';
  }

  const hidden = state?.hiddenQuarantine || [];
  const broken = hidden.length > 0 ? hidden : (state?.brokenAlerts || []);
  if (broken.length > 0) {
    brokenCard.style.display = 'block';
    brokenList.innerHTML = '';
    for (const b of broken) {
      const li = document.createElement('li');
      li.className = 'alert-item danger';
      li.innerHTML = `
        <div class="row-between">
          <div style="min-width:0; flex:1;">
            <div class="alert-title"></div>
            <div class="alert-meta"></div>
          </div>
          ${hidden.length > 0 ? '<button class="btn btn-sm btn-restore" style="flex-shrink:0;">復元</button>' : ''}
        </div>
      `;
      li.querySelector('.alert-title').textContent = b.title;
      li.querySelector('.alert-meta').textContent = `${b.reason}（元: ${b.originalFolder}）`;
      const restoreBtn = li.querySelector('.btn-restore');
      if (restoreBtn) {
        restoreBtn.addEventListener('click', async () => {
          await chrome.runtime.sendMessage({ type: 'RESTORE_HIDDEN_QUARANTINE', url: b.url });
          showStatus(`「${b.title}」をブックマークへ復元しました。`);
          await refresh();
        });
      }
      brokenList.appendChild(li);
    }
  } else {
    brokenCard.style.display = 'none';
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
  if (!res?.ok) return;

  activeCountEl.textContent = String(res.activeCount);
  quarantineCountEl.textContent = String(res.quarantineCount);
  btnEmptyQuarantine.disabled = res.quarantineCount === 0 || res.isBusy;

  const lastSummary = res.state?.lastSummary ? ` (${res.state.lastSummary})` : '';
  lastRunEl.textContent = `最終実行: ${formatTime(res.state?.lastRunAt)}${lastSummary}`;
  lastSyncEl.textContent = `最終同期: ${res.state?.lastSyncAt ? formatTime(res.state.lastSyncAt) : 'まだ同期されていません'}`;

  if (!res.hasSyncToken) {
    btnSyncPush.disabled = true;
    btnSyncPullMerge.disabled = true;
    btnSyncPullMirror.disabled = true;
  }

  if (!res.hasApiKey) {
    showStatus('先に「設定」から Gemini API キーを登録してください。', true);
  }
  if (res.isBusy) {
    setButtonsDisabled(true);
    showStatus('バックグラウンドで整理を実行中です…');
  }

  renderAlerts(res.state);
}

btnFullRefactor.addEventListener('click', async () => {
  setButtonsDisabled(true);
  showStatus('AIがブックマークを分類・リンク確認しています…');
  const res = await chrome.runtime.sendMessage({ type: 'RUN_FULL_REFACTOR' });
  setButtonsDisabled(false);
  if (res?.ok) {
    showStatus(`完了: ${res.summary}`);
  } else {
    showStatus(res?.error || 'エラーが発生しました', true);
  }
  await refresh();
});

btnLinkCheck.addEventListener('click', async () => {
  setButtonsDisabled(true);
  showStatus('リンク切れと重複をチェックしています…');
  const res = await chrome.runtime.sendMessage({ type: 'RUN_LINK_AND_DUP_CHECK' });
  setButtonsDisabled(false);
  if (res?.ok) {
    showStatus(`完了: ${res.summary}`);
  } else {
    showStatus(res?.error || 'エラーが発生しました', true);
  }
  await refresh();
});

btnSortOnly.addEventListener('click', async () => {
  setButtonsDisabled(true);
  showStatus('フォルダ内を並び替えています…');
  const res = await chrome.runtime.sendMessage({ type: 'SORT_ONLY' });
  setButtonsDisabled(false);
  if (res?.ok) {
    const label = res.mode === 'title_asc' ? '名前順' : 'サイト順';
    showStatus(`並び替え完了（${label}）: ${res.sortedFoldersCount}フォルダを更新`);
  } else {
    showStatus(res?.error || 'エラーが発生しました', true);
  }
  await refresh();
});

btnEmptyQuarantine.addEventListener('click', async () => {
  if (!confirm('「🗑️ 削除候補」フォルダ内のブックマークをすべて完全削除しますか？')) {
    return;
  }
  const res = await chrome.runtime.sendMessage({ type: 'EMPTY_QUARANTINE' });
  if (res?.ok) {
    showStatus(`${res.deletedCount}件の削除候補を削除しました。`);
  }
  await refresh();
});

btnClearDup.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_DUP_ALERTS' });
  await refresh();
});

btnSyncPush.addEventListener('click', async () => {
  setButtonsDisabled(true);
  showStatus('GitHub Gist（非公開）へブックマークを保存しています…');
  const res = await chrome.runtime.sendMessage({ type: 'SYNC_PUSH' });
  setButtonsDisabled(false);
  if (res?.ok) {
    showStatus('GitHub Gist へ保存しました。');
  } else {
    showStatus(res?.error || '同期に失敗しました', true);
  }
  await refresh();
});

btnSyncPullMerge.addEventListener('click', async () => {
  setButtonsDisabled(true);
  showStatus('GitHub Gist から不足分を取り込んでいます…');
  const res = await chrome.runtime.sendMessage({ type: 'SYNC_PULL_MERGE' });
  setButtonsDisabled(false);
  if (res?.ok) {
    showStatus(`追加統合完了: ${res.addedCount}件のブックマークを追加しました。`);
  } else {
    showStatus(res?.error || '同期に失敗しました', true);
  }
  await refresh();
});

btnSyncPullMirror.addEventListener('click', async () => {
  if (!confirm('現在のブックマーク（「🗑️ 削除候補」以外）を GitHub Gist 側の内容で完全に置き換えます。よろしいですか？')) {
    return;
  }
  setButtonsDisabled(true);
  showStatus('GitHub Gist の内容と完全一致させています…');
  const res = await chrome.runtime.sendMessage({ type: 'SYNC_PULL_MIRROR' });
  setButtonsDisabled(false);
  if (res?.ok) {
    showStatus(`ミラー同期完了: ${res.addedCount}件を反映しました。`);
  } else {
    showStatus(res?.error || '同期に失敗しました', true);
  }
  await refresh();
});

btnOptions.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

refresh();
