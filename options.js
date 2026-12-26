import { testGeminiConnection } from './lib/gemini.js';

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.8-flash',
  autoClassifyOnCreate: true,
  allowCreateNewFolder: true,
  granularity: 'balanced',
  zeroBasedRefactor: true,
  protectBarRoot: true,
  pinnedPatterns: '',
  renameMode: 'missing_only',
  quarantineFolderMode: 'hidden',
  quarantineExcludePatterns: '',
  scheduleInterval: 'weekly',
  sortMode: 'domain_title',
  customRules: '',
  githubToken: '',
  syncAutoMode: 'off',
};

const apiKeyEl = document.getElementById('apiKey');
const modelEl = document.getElementById('model');
const autoClassifyEl = document.getElementById('autoClassifyOnCreate');
const allowNewFolderEl = document.getElementById('allowCreateNewFolder');
const zeroBasedEl = document.getElementById('zeroBasedRefactor');
const protectBarRootEl = document.getElementById('protectBarRoot');
const pinnedPatternsEl = document.getElementById('pinnedPatterns');
const quarantineModeEl = document.getElementById('quarantineFolderMode');
const quarantineExcludeEl = document.getElementById('quarantineExcludePatterns');
const granularityEl = document.getElementById('granularity');
const renameModeEl = document.getElementById('renameMode');
const scheduleEl = document.getElementById('scheduleInterval');
const sortModeEl = document.getElementById('sortMode');
const customRulesEl = document.getElementById('customRules');
const githubTokenEl = document.getElementById('githubToken');
const syncAutoModeEl = document.getElementById('syncAutoMode');
const statusMsgEl = document.getElementById('statusMsg');
const btnSave = document.getElementById('btnSave');
const btnTestApi = document.getElementById('btnTestApi');
const btnTestGist = document.getElementById('btnTestGist');

function showStatus(text, isError = false) {
  statusMsgEl.textContent = text;
  statusMsgEl.className = `status-msg show ${isError ? 'err' : 'ok'}`;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  apiKeyEl.value = s.apiKey;
  modelEl.value = s.model;
  autoClassifyEl.checked = s.autoClassifyOnCreate;
  allowNewFolderEl.checked = s.allowCreateNewFolder;
  zeroBasedEl.checked = s.zeroBasedRefactor;
  protectBarRootEl.checked = s.protectBarRoot;
  pinnedPatternsEl.value = s.pinnedPatterns;
  quarantineModeEl.value = s.quarantineFolderMode || (s.showQuarantineFolder ? 'nonempty_full' : 'hidden');
  quarantineExcludeEl.value = s.quarantineExcludePatterns;
  granularityEl.value = s.granularity;
  renameModeEl.value = s.renameMode;
  scheduleEl.value = s.scheduleInterval;
  sortModeEl.value = s.sortMode;
  customRulesEl.value = s.customRules;
  githubTokenEl.value = s.githubToken;
  syncAutoModeEl.value = s.syncAutoMode;
}

btnSave.addEventListener('click', async () => {
  const settings = {
    apiKey: apiKeyEl.value.trim(),
    model: modelEl.value.trim() || 'gemini-3.8-flash',
    autoClassifyOnCreate: autoClassifyEl.checked,
    allowCreateNewFolder: allowNewFolderEl.checked,
    zeroBasedRefactor: zeroBasedEl.checked,
    protectBarRoot: protectBarRootEl.checked,
    pinnedPatterns: pinnedPatternsEl.value,
    quarantineFolderMode: quarantineModeEl.value,
    quarantineExcludePatterns: quarantineExcludeEl.value,
    granularity: granularityEl.value,
    renameMode: renameModeEl.value,
    scheduleInterval: scheduleEl.value,
    sortMode: sortModeEl.value,
    customRules: customRulesEl.value,
    githubToken: githubTokenEl.value.trim(),
    syncAutoMode: syncAutoModeEl.value,
  };

  await chrome.storage.local.set({ settings });
  await chrome.runtime.sendMessage({ type: 'SYNC_ALARM' });
  await chrome.runtime.sendMessage({ type: 'SYNC_QUARANTINE_VISIBILITY' });
  showStatus('設定を保存しました。');
});

btnTestApi.addEventListener('click', async () => {
  const apiKey = apiKeyEl.value.trim();
  const model = modelEl.value.trim() || 'gemini-3.8-flash';
  if (!apiKey) {
    showStatus('Gemini API キーを入力してください。', true);
    return;
  }
  btnTestApi.disabled = true;
  showStatus('Gemini API へ接続テスト中…');
  try {
    const res = await testGeminiConnection({ apiKey, model });
    showStatus(`接続成功: ${res.message || 'OK'}`);
  } catch (err) {
    showStatus(err?.message || '接続に失敗しました', true);
  } finally {
    btnTestApi.disabled = false;
  }
});

btnTestGist.addEventListener('click', async () => {
  const token = githubTokenEl.value.trim();
  if (!token) {
    showStatus('GitHub トークンを入力してください。', true);
    return;
  }
  btnTestGist.disabled = true;
  showStatus('GitHub へ接続テスト中…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SYNC_TEST_GIST', token });
    if (res?.ok) {
      showStatus(`接続成功: GitHubユーザー「${res.login}」で Gist 権限を確認しました！`);
    } else {
      showStatus(res?.error || '接続に失敗しました', true);
    }
  } finally {
    btnTestGist.disabled = false;
  }
});

loadSettings();
