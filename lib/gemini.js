const DEFAULT_MODEL = 'gemini-3.8-flash';

async function callGeminiJson({ apiKey, model, prompt, responseSchema }) {
  const targetModel = (model || DEFAULT_MODEL).trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema,
    },
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API エラー (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini API から空のレスポンスが返りました。');
  }

  return JSON.parse(text);
}

function getGranularityInstruction(granularity) {
  if (granularity === 'coarse') {
    return '大まかに分類してください（1階層中心で、合計6〜10個程度の汎用的なカテゴリフォルダにまとめる）。';
  }
  if (granularity === 'balanced') {
    return '標準的な細かさで分類してください（基本は1階層、件数が多いジャンルだけ「親 / 子」の2階層に分ける）。';
  }
  return '細かく丁寧に分別してください（「親フォルダ / サブフォルダ」の2階層を積極的に使い、1つのフォルダに10件以上溜まらないよう用途・ジャンル別に分ける）。';
}

/**
 * Zero-based mode: design a unified folder taxonomy from all bookmarks before batch classification.
 */
export async function designFolderTaxonomy({
  bookmarks,
  granularity = 'balanced',
  customRules,
  apiKey,
  model,
}) {
  const sample = bookmarks.slice(0, 300).map((b) => `- ${b.title || '(無題)'} (${b.url})`).join('\n');
  const customRulesBlock = customRules?.trim()
    ? `\n【ユーザー指定の追加ルール】\n${customRules.trim()}\n`
    : '';

  const prompt = `あなたは優秀な情報整理アーキテクトです。
以下のブックマーク一覧（全${bookmarks.length}件）をゼロベースで分析し、現在のフォルダ構成には一切とらわれず、最も使いやすく整理された新しいフォルダ体系を設計してください。

【分類の細かさ】
${getGranularityInstruction(granularity)}
${customRulesBlock}
【出力ルール】
- サブフォルダを作る場合は必ず「親フォルダ / サブフォルダ」のように半角スラッシュ（前後にスペース）で区切ってください。
- 親フォルダ（第1階層）のタイトルは「開発・AI」「買い物・金融」「趣味」「仕事」「Google」のように簡潔な短い単語（2〜8文字目安）にし、長く説明的な名前は付けないでください。
- サブフォルダ名も同様に日本語で簡潔にしてください。
- 1件しか入らないような細かすぎるフォルダは避け、適度にまとまりのあるフォルダリストを返してください。

【ブックマーク一覧】
${sample}`;

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      folders: {
        type: 'ARRAY',
        items: { type: 'STRING' },
      },
    },
    required: ['folders'],
  };

  const result = await callGeminiJson({ apiKey, model, prompt, responseSchema });
  return (result.folders || []).map((f) => f.trim()).filter(Boolean);
}

/**
 * Classify a batch of bookmarks into existing/designed or newly proposed folders.
 */
export async function classifyBookmarksBatch({
  bookmarks,
  existingFolderPaths,
  allowCreateNew,
  granularity = 'balanced',
  zeroBased = false,
  renameMode = 'missing_only',
  customRules,
  apiKey,
  model,
}) {
  const folderListText = existingFolderPaths.length > 0
    ? existingFolderPaths.map((p) => `- ${p}`).join('\n')
    : '(まだフォルダはありません)';

  const itemsText = bookmarks
    .map((b) => JSON.stringify(
      zeroBased
        ? { id: b.id, title: b.title, url: b.url }
        : { id: b.id, title: b.title, url: b.url, currentFolder: b.folderPath }
    ))
    .join('\n');

  const newFolderInstruction = allowCreateNew
    ? '一覧に適切なフォルダがなければ、簡潔で分かりやすい日本語の新規フォルダ名（「親 / 子」形式も可）を提案して構いません。特に親フォルダ名は「開発・AI」「買い物」「仕事」のように短く簡潔にしてください。'
    : '必ず「利用可能なフォルダ一覧」の中から最も近いものを1つ選んでください。新しいフォルダ名は作らないでください。';

  const currentFolderPolicy = zeroBased
    ? 'ゼロベース再編のため、過去のフォルダに引きずられず、URLとタイトルの本来の用途から最適なフォルダを選んでください。'
    : '現在のフォルダ（currentFolder）が既に適切であれば、そのまま維持してください。';

  let renameInstruction = 'タイトルが空・URLそのまま・文字化けなど分かりにくい場合のみ、URLや文脈から分かりやすい cleanTitle を提案してください（既に十分分かりやすい場合は元の title をそのまま返してください）。';
  if (renameMode === 'none') {
    renameInstruction = 'タイトルは一切変更せず、元の title をそのまま cleanTitle に返してください。';
  } else if (renameMode === 'shorten') {
    renameInstruction = '長すぎるタイトル・煽り文句（【最新】や「〇〇選」など）・冗長な「｜サイト名」を削り、一目で内容が分かる簡潔で自然なタイトル（15〜30文字目安）に cleanTitle を整形してください。既に十分短く分かりやすい場合は元の title を維持してください。';
  }

  const customRulesBlock = customRules?.trim()
    ? `\n【ユーザー指定の追加ルール】\n${customRules.trim()}\n`
    : '';

  const prompt = `あなたは優秀なブックマーク整理アシスタントです。
以下のブックマーク一覧を分析し、それぞれ最も適切な分類先フォルダを決定してください。

【利用可能なフォルダ一覧】
${folderListText}

【分類の細かさ】
${getGranularityInstruction(granularity)}

【方針】
1. ${newFolderInstruction}
2. ${currentFolderPolicy}
3. ${renameInstruction}
${customRulesBlock}
【対象ブックマーク】
${itemsText}`;

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      decisions: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            targetFolder: { type: 'STRING' },
            isNewFolder: { type: 'BOOLEAN' },
            cleanTitle: { type: 'STRING' },
            reason: { type: 'STRING' },
          },
          required: ['id', 'targetFolder', 'isNewFolder', 'cleanTitle', 'reason'],
        },
      },
    },
    required: ['decisions'],
  };

  const result = await callGeminiJson({ apiKey, model, prompt, responseSchema });
  return result.decisions || [];
}

/**
 * Simple connectivity test for Options page.
 */
export async function testGeminiConnection({ apiKey, model }) {
  const responseSchema = {
    type: 'OBJECT',
    properties: {
      ok: { type: 'BOOLEAN' },
      message: { type: 'STRING' },
    },
    required: ['ok', 'message'],
  };

  return callGeminiJson({
    apiKey,
    model,
    prompt: '接続テストです。ok: true と簡単な日本語の確認メッセージのみ返してください。',
    responseSchema,
  });
}
