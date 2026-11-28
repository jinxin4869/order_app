/**
 * 翻訳システム - Cloud Functions
 *
 * 専門用語辞書と翻訳APIを組み合わせたハイブリッド翻訳システム
 */

const { onAppCall } = require("../utils/callable");
const { HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");
const { URLSearchParams } = require("node:url");
const morphological = require("../morphological");
const synonyms = require("../morphological/synonyms");
const {
  DEEPL_TARGET_LANGUAGES,
  DEEPL_CLIENT_OPTIONS,
} = require("../utils/translationLanguages");

const db = getFirestore();

// DeepL API設定（環境変数から取得）
const requireDeepLKey = () => {
  const key = process.env.DEEPL_API_KEY;
  if (!key || !key.trim())
    throw new HttpsError("failed-precondition", "翻訳APIの設定がありません。", {
      reason: "translation_not_configured",
    });
  return key;
};

// ===== ユーティリティ関数 =====

/**
 * キャッシュIDを生成
 * @param {string} sourceText - 翻訳元テキスト
 * @param {string} targetLang - 翻訳先言語コード
 * @return {string} - SHA256ハッシュ値
 */
const generateCacheId = (sourceText, targetLang) => {
  const input = `${sourceText}_${targetLang}`;
  return crypto.createHash("sha256").update(input).digest("hex");
};

/**
 * 辞書データを読み込み（キャッシュ付き）
 * @return {Promise<Array>} - 辞書データの配列
 */
let dictionaryCache = null;
let dictionaryCacheTime = null;
const DICTIONARY_CACHE_TTL = 5 * 60 * 1000; // 5分

const loadDictionary = async () => {
  const now = Date.now();

  if (
    dictionaryCache &&
    dictionaryCacheTime &&
    now - dictionaryCacheTime < DICTIONARY_CACHE_TTL
  ) {
    return dictionaryCache;
  }

  const snapshot = await db
    .collection("dictionary")
    .orderBy("priority", "asc")
    .get();

  dictionaryCache = snapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }));
  dictionaryCacheTime = now;

  return dictionaryCache;
};

/**
 * 専門用語をテキストから抽出（形態素解析と類義語検出を使用）
 * @param {string} text - 検索対象テキスト
 * @return {Promise<Array>} - 抽出された専門用語の配列
 */
const findSpecializedTerms = async (text) => {
  const dictionary = await loadDictionary();
  const candidates = await morphological.extractSpecializedTermCandidates(text);
  const found = [];
  for (const entry of dictionary) {
    if (typeof entry.term_ja !== "string" || !entry.term_ja) continue;
    if (text.includes(entry.term_ja))
      found.push({ ...entry, source: entry.term_ja, matchType: "exact" });
  }
  for (const candidate of candidates) {
    if (!candidate.term || !text.includes(candidate.term)) continue;
    for (const match of synonyms.findSynonyms(candidate.term, dictionary, {
      minConfidence: 0.9,
      allowPartialMatch: false,
      reading1: candidate.reading,
    })) {
      // Similar spelling alone must never change the meaning of a dish.
      if (!["exact", "kana_variant", "reading"].includes(match.matchType))
        continue;
      found.push({ ...match, source: candidate.term });
    }
  }
  return found;
};

/**
 * キャッシュをチェック
 * @param {string} sourceText - 翻訳元テキスト
 * @param {string} targetLang - 翻訳先言語コード
 * @return {Promise<string|null>} - キャッシュされた翻訳テキスト
 */
const checkCache = async (sourceText, targetLang) => {
  const cacheId = generateCacheId(sourceText, targetLang);

  try {
    const cacheDoc = await db
      .collection("translation_cache")
      .doc(cacheId)
      .get();

    if (cacheDoc.exists) {
      const cacheData = cacheDoc.data();

      // 有効期限チェック
      const expiry = cacheData.expires_at?.toDate
        ? cacheData.expires_at.toDate()
        : cacheData.expires_at;
      if (expiry instanceof Date && expiry > new Date()) {
        // ヒットカウントを更新
        await db
          .collection("translation_cache")
          .doc(cacheId)
          .update({
            hit_count: FieldValue.increment(1),
            last_accessed_at: FieldValue.serverTimestamp(),
          });

        return {
          translatedText: cacheData.translated_text,
          method: cacheData.translation_method,
          status: cacheData.status || "ready",
          foundTermsCount: cacheData.found_terms_count || 0,
          usedDictionary: cacheData.used_dictionary === true,
        };
      }
    }
  } catch (error) {
    console.error("Cache check error:", error);
  }

  return null;
};

/**
 * キャッシュに保存
 * @param {string} sourceText - 翻訳元テキスト
 * @param {string} targetLang - 翻訳先言語コード
 * @param {string} translatedText - 翻訳後テキスト
 * @param {string} method - 翻訳方法
 * @return {Promise<void>}
 */
const saveToCache = async (sourceText, targetLang, result) => {
  const cacheId = generateCacheId(sourceText, targetLang);
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30); // 30日後

  try {
    await db.collection("translation_cache").doc(cacheId).set({
      source_text: sourceText,
      source_lang: "ja",
      target_lang: targetLang,
      translated_text: result.translatedText,
      translation_method: result.method,
      status: result.status,
      found_terms_count: result.foundTermsCount,
      used_dictionary: result.usedDictionary,
      hit_count: 0,
      expires_at: expiresAt,
      created_at: FieldValue.serverTimestamp(),
      last_accessed_at: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.error("Cache save error:", error);
  }
};

/**
 * DeepL APIで翻訳
 * @param {string|string[]} text - 翻訳対象テキスト
 * @param {string} targetLang - 翻訳先言語コード
 * @param {Object} options - DeepLのリクエスト設定
 * @return {Promise<string|string[]>} - 翻訳後テキスト
 */
const translateWithDeepL = async (text, targetLang, options = {}) => {
  const key = requireDeepLKey();

  const deepl = require("deepl-node");
  const translator = new deepl.Translator(key, DEEPL_CLIENT_OPTIONS);

  // DeepLの言語コード変換
  const targetLangCode = DEEPL_TARGET_LANGUAGES[targetLang];

  try {
    const result = await translator.translateText(
      text,
      "JA",
      targetLangCode,
      options
    );
    const isBatch = Array.isArray(text);
    const entries = isBatch ? result : [result];
    if (
      !Array.isArray(entries) ||
      entries.length !== (isBatch ? text.length : 1)
    )
      throw new Error("Invalid translation response size");
    return isBatch ? entries.map((entry) => entry?.text) : entries[0]?.text;
  } catch {
    // Do not expose SDK errors that may contain request credentials.
    throw new HttpsError(
      "unavailable",
      "翻訳APIに接続できません。時間を置いて再実行してください。",
      { reason: "translation_api_unavailable" }
    );
  }
};

// Select literal spans, preferring longer compound names over component words.
// All replacements use offsets, so dictionary punctuation is never a regex.
const dictionarySpans = (text, foundTerms, targetLang) => {
  const matches = [];
  for (const term of foundTerms) {
    const translation = term[`term_${targetLang}`];
    if (typeof translation !== "string" || !translation.trim()) continue;
    let start = text.indexOf(term.source);
    while (start !== -1) {
      matches.push({
        start,
        end: start + term.source.length,
        translation,
        priority: term.priority || 100,
        term: term.term_ja,
      });
      start = text.indexOf(term.source, start + term.source.length);
    }
  }
  matches.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      a.priority - b.priority ||
      a.start - b.start ||
      a.term.localeCompare(b.term)
  );
  const selected = [];
  for (const match of matches) {
    if (
      !selected.some(
        (other) => match.start < other.end && match.end > other.start
      )
    )
      selected.push(match);
  }
  return selected.sort((a, b) => a.start - b.start);
};
const escapeXML = (text) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
const decodeXML = (text) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name) => {
    if (name[0] !== "#")
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[
        name.toLowerCase()
      ];
    const point =
      name[1].toLowerCase() === "x"
        ? parseInt(name.slice(2), 16)
        : Number(name.slice(1));
    if (point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
      throw new HttpsError("unavailable", "翻訳結果の形式が不正です");
    return String.fromCodePoint(point);
  });
const replaceSpans = (text, spans, render) => {
  let output = "",
    offset = 0;
  spans.forEach((span, index) => {
    output += text.slice(offset, span.start) + render(span, index);
    offset = span.end;
  });
  return output + text.slice(offset);
};
const protectTranslation = (text, spans) => {
  // DeepL's documented XML ignoreTags preserve our dictionary translations.
  // https://github.com/DeepL/deepl-node#text-translation-options
  let offset = 0,
    xml = "<menu_text>";
  spans.forEach((span, index) => {
    xml +=
      escapeXML(text.slice(offset, span.start)) +
      `<d${index}>${escapeXML(span.translation)}</d${index}>`;
    offset = span.end;
  });
  xml += escapeXML(text.slice(offset)) + "</menu_text>";
  return xml;
};
const protectedOptions = (spanCount) =>
  spanCount
    ? {
        tagHandling: "xml",
        ignoreTags: Array.from(
          { length: spanCount },
          (_, index) => `d${index}`
        ),
      }
    : {};
const readProtectedTranslation = (translated, spans) => {
  const wrapper = translated
    .trim()
    .match(/^<menu_text>([\s\S]*)<\/menu_text>$/);
  if (!wrapper)
    throw new HttpsError("unavailable", "辞書適用結果を確認できません");
  let content = wrapper[1];
  for (let index = 0; index < spans.length; index++) {
    const pattern = new RegExp(`<d${index}>([\\s\\S]*?)</d${index}>`, "g");
    const tags = [...content.matchAll(pattern)];
    if (tags.length !== 1 || decodeXML(tags[0][1]) !== spans[index].translation)
      throw new HttpsError("unavailable", "辞書適用結果を確認できません");
    // Preserve encoded source characters until every generated tag is removed.
    content = content.replace(pattern, () =>
      escapeXML(spans[index].translation)
    );
  }
  if (/[<>]/.test(content))
    throw new HttpsError("unavailable", "翻訳結果の形式が不正です");
  return decodeXML(content);
};

// Single and batch requests deliberately share validation, bypasses and metadata.
const validateTranslation = (text, targetLang, useDictionary) => {
  if (typeof text !== "string" || !text.trim() || text.length > 10000)
    throw new HttpsError(
      "invalid-argument",
      "1〜10000文字のテキストが必要です"
    );
  if (!["en", "zh"].includes(targetLang))
    throw new HttpsError("invalid-argument", "サポートされていない言語です");
  if (typeof useDictionary !== "boolean")
    throw new HttpsError("invalid-argument", "辞書使用の指定が不正です");
};
const prepareTranslation = async (text, targetLang, useDictionary) => {
  validateTranslation(text, targetLang, useDictionary);
  if (/^[\d\s]+$/.test(text))
    return {
      result: {
        translatedText: text,
        fromCache: false,
        method: "passthrough",
        status: "ready",
        foundTermsCount: 0,
        usedDictionary: false,
      },
    };

  const foundTerms = useDictionary ? await findSpecializedTerms(text) : [];
  const spans = dictionarySpans(text, foundTerms, targetLang);
  const revision = crypto
    .createHash("sha256")
    .update(JSON.stringify(spans))
    .digest("hex");
  const cacheKey = `v3:${useDictionary ? `dictionary:${revision}` : "deepl_only"}:${text}`;
  const cached = await checkCache(cacheKey, targetLang);
  if (cached) return { result: { ...cached, fromCache: true } };
  return {
    cacheKey,
    text,
    spans,
    method: spans.length
      ? "hybrid"
      : useDictionary
        ? "deepl_api"
        : "deepl_only",
  };
};

const translationInput = ({ text, spans }) =>
  spans.length ? protectTranslation(text, spans) : text;

const finishTranslation = async (plan, response, targetLang) => {
  if (typeof response !== "string" || !response.trim())
    throw new HttpsError("unavailable", "翻訳結果の形式が不正です", {
      reason: "translation_response_invalid",
    });
  const { spans, method, cacheKey } = plan;
  const result = {
    translatedText: spans.length
      ? readProtectedTranslation(response, spans)
      : response,
    method,
    status: "ready",
    foundTermsCount: spans.length,
    usedDictionary: spans.length > 0,
  };
  await saveToCache(cacheKey, targetLang, result);
  return { ...result, fromCache: false };
};

const translate = async (text, targetLang, useDictionary) => {
  const plan = await prepareTranslation(text, targetLang, useDictionary);
  if (plan.result) return plan.result;
  try {
    const response = await translateWithDeepL(
      translationInput(plan),
      targetLang,
      protectedOptions(plan.spans.length)
    );
    return await finishTranslation(plan, response, targetLang);
  } catch (error) {
    if (!plan.spans.length || error.code === "failed-precondition") throw error;
    return {
      translatedText: replaceSpans(
        text,
        plan.spans,
        (span) => span.translation
      ),
      fromCache: false,
      method: "dictionary_fallback",
      status: "partial",
      foundTermsCount: plan.spans.length,
      usedDictionary: true,
    };
  }
};

// The SDK sends URL-encoded form data. Count the fixed and optional fields
// it adds within DeepL's 128 KiB limit. Windows bound prepared XML in memory.
const MAX_TEXTS_PER_REQUEST = 40;
const MAX_DEEPL_FORM_BYTES = 128 * 1024;
const formBytes = (values) =>
  Buffer.byteLength(new URLSearchParams(values).toString());

const assertBatchTime = (expiresAt) => {
  if (Date.now() >= expiresAt)
    throw new HttpsError("aborted", "翻訳の更新期限が切れました。");
};

const withTranslationContext = async (task, action) => {
  try {
    return await action();
  } catch (error) {
    if (error instanceof HttpsError)
      throw new HttpsError(error.code, error.message, {
        ...error.details,
        field: task.field,
        mode: task.useDictionary ? "dictionary" : "deepl_only",
        documentPath: task.path,
        status: "failed",
      });
    throw new HttpsError("internal", "翻訳処理に失敗しました");
  }
};

const fillTranslations = async (pending, targetLang, expiresAt) => {
  const bySpanCount = new Map();
  for (const task of pending.values()) {
    const count = task.plan.spans.length;
    if (!bySpanCount.has(count)) bySpanCount.set(count, []);
    bySpanCount.get(count).push(task);
  }
  for (const [count, tasks] of bySpanCount) {
    const options = protectedOptions(count);
    const optionBytes = formBytes({
      target_lang: DEEPL_TARGET_LANGUAGES[targetLang],
      source_lang: "ja",
      show_billed_characters: "1",
      ...(count
        ? { tag_handling: "xml", ignore_tags: options.ignoreTags.join(",") }
        : {}),
    });
    const send = async (batch) => {
      assertBatchTime(expiresAt);
      const responses = await withTranslationContext(batch[0], () =>
        translateWithDeepL(
          batch.map(({ input }) => input),
          targetLang,
          options
        )
      );
      for (const [index, task] of batch.entries()) {
        const result = await withTranslationContext(task, () =>
          finishTranslation(task.plan, responses[index], targetLang)
        );
        for (const apply of task.apply) apply(result);
      }
    };
    let chunk = [];
    let bytes = optionBytes;
    for (const task of tasks) {
      const input = translationInput(task.plan);
      const size = formBytes({ text: input }) + 1;
      if (size + optionBytes > MAX_DEEPL_FORM_BYTES)
        await withTranslationContext(task, () => {
          throw new HttpsError(
            "invalid-argument",
            "翻訳リクエストのサイズが上限を超えています。"
          );
        });
      if (chunk.length && bytes + size > MAX_DEEPL_FORM_BYTES) {
        await send(chunk);
        chunk = [];
        bytes = optionBytes;
      }
      chunk.push({ ...task, input });
      bytes += size;
    }
    if (chunk.length) await send(chunk);
  }
  pending.clear();
};

const {
  requireStaff,
  requireMenuEditor,
  requireRestaurant,
  isDocumentId,
} = require("../utils/staffAuth");

// Staff only: an open endpoint would let anyone spend the DeepL quota and
// fill translation_cache with arbitrary text.
exports.translateText = onAppCall(
  { secrets: ["DEEPL_API_KEY"], memory: "512MiB" },
  async (request) => {
    await requireStaff(request);
    const { text, targetLang, useDictionary = true } = request.data || {};
    return translate(text, targetLang, useDictionary);
  }
);

const BATCH_TIMEOUT_SECONDS = 540;
const BATCH_LEASE_MS = (BATCH_TIMEOUT_SECONDS + 60) * 1000;

const acquireBatchLease = async (jobRef, owner) =>
  db.runTransaction(async (tx) => {
    const existing = (await tx.get(jobRef)).data();
    const now = Date.now();
    if (existing?.expiresAt > now)
      throw new HttpsError(
        "failed-precondition",
        "別の端末で翻訳を更新中です。",
        { reason: "translation_in_progress" }
      );
    const expiresAt = now + BATCH_LEASE_MS;
    tx.set(jobRef, { owner, expiresAt });
    return expiresAt;
  });

const releaseBatchLease = async (jobRef, owner) =>
  db.runTransaction(async (tx) => {
    const job = (await tx.get(jobRef)).data();
    if (job?.owner === owner) tx.delete(jobRef);
  });

const translationMemory = () => {
  const { rss, heapUsed, external } = process.memoryUsage();
  const mib = (bytes) => Math.round(bytes / (1024 * 1024));
  return {
    rssMiB: mib(rss),
    heapUsedMiB: mib(heapUsed),
    externalMiB: mib(external),
  };
};

// Keep the timeout in sync with BATCH_TRANSLATE_TIMEOUT_MS in src/services/api.js.
exports.batchTranslateMenu = onAppCall(
  {
    secrets: ["DEEPL_API_KEY"],
    memory: "1GiB",
    timeoutSeconds: BATCH_TIMEOUT_SECONDS,
  },
  async (request) => {
    const staffRestaurantId = await requireMenuEditor(request);
    const {
      restaurantId,
      targetLang,
      generateBothModes = false,
    } = request.data || {};
    if (!isDocumentId(restaurantId))
      throw new HttpsError("invalid-argument", "レストランIDが必要です");
    requireRestaurant(staffRestaurantId, restaurantId);
    if (
      !["en", "zh"].includes(targetLang) ||
      typeof generateBothModes !== "boolean"
    )
      throw new HttpsError("invalid-argument", "翻訳条件が不正です");
    requireDeepLKey();

    const storeRef = db.collection("restaurants").doc(restaurantId);
    const jobRef = storeRef.collection("translation_jobs").doc("batch");
    const owner = crypto.randomUUID();
    const expiresAt = await acquireBatchLease(jobRef, owner);
    const memory = { start: translationMemory() };
    try {
      const [menuSnapshot, categorySnapshot] = await Promise.all([
        storeRef.collection("menu_items").get(),
        storeRef.collection("menu_categories").get(),
      ]);
      const documents = [...menuSnapshot.docs, ...categorySnapshot.docs];
      memory.afterRead = translationMemory();
      if (documents.length > 450)
        throw new HttpsError(
          "resource-exhausted",
          "一括翻訳は料理・カテゴリ合計450件以下で実行してください"
        );
      const updates = [];
      const pending = new Map();
      const modes = generateBothModes ? [true, false] : [true];
      for (const doc of documents) {
        const menuItem = doc.data();
        const data = {};
        let shouldUpdate = false;
        for (const field of ["name", "description"]) {
          const source = menuItem[`${field}_ja`];
          if (!source) continue;
          shouldUpdate = true;
          for (const useDictionary of modes) {
            assertBatchTime(expiresAt);
            const task = { field, useDictionary, path: doc.ref.path };
            const plan = await withTranslationContext(task, () =>
              prepareTranslation(source, targetLang, useDictionary)
            );
            const key = `${field}_${targetLang}${useDictionary ? "" : "_nodic"}`;
            const apply = (result) => {
              data[key] = result.translatedText;
              data[`${key}_translation`] = {
                schemaVersion: 1,
                sourceText: source,
                mode: useDictionary ? "dictionary" : "deepl_only",
                method: result.method,
                status: result.status,
                usedDictionary: result.usedDictionary,
                foundTermsCount: result.foundTermsCount,
              };
            };
            if (plan.result) {
              apply(plan.result);
            } else {
              if (!pending.has(plan.cacheKey))
                pending.set(plan.cacheKey, { ...task, plan, apply: [] });
              pending.get(plan.cacheKey).apply.push(apply);
              if (pending.size >= MAX_TEXTS_PER_REQUEST)
                await fillTranslations(pending, targetLang, expiresAt);
            }
          }
        }
        if (shouldUpdate) updates.push({ ref: doc.ref, data });
      }
      await fillTranslations(pending, targetLang, expiresAt);
      memory.beforeCommit = translationMemory();
      await db.runTransaction(async (tx) => {
        const job = (await tx.get(jobRef)).data();
        if (job?.owner !== owner || job.expiresAt <= Date.now())
          throw new HttpsError("aborted", "翻訳の更新期限が切れました。");
        for (const { ref, data } of updates) tx.update(ref, data);
        tx.delete(jobRef);
      });
      return {
        count: updates.length,
        items: updates.map(({ ref, data }) => ({ id: ref.id, ...data })),
      };
    } catch (error) {
      // Cleanup is best effort; an unavailable Firestore cannot hide the
      // original error, and the saved lease still expires after a timeout.
      await releaseBatchLease(jobRef, owner).catch(() => {});
      throw error;
    } finally {
      logger.info("batchTranslateMenu memory", {
        ...memory,
        finish: translationMemory(),
      });
    }
  }
);
