const { createFirestore } = require("../../test-support/firestore");
const { staff, staffUser } = require("../../test-support/staff");
let mockDb;
let mockTranslate;
let mockTranslateRequest;
let mockGetUser;
jest.mock("firebase-admin/auth", () => ({
  getAuth: () => ({ getUser: (...args) => mockGetUser(...args) }),
}));
jest.mock("firebase-admin/firestore", () => {
  const firestore = () => mockDb;
  firestore.FieldValue = {
    serverTimestamp: () => new Date(),
    increment: (n) => n,
  };
  return { getFirestore: firestore, FieldValue: firestore.FieldValue };
});
jest.mock("firebase-functions/v2/https", () => {
  class HttpsError extends Error {
    constructor(code, message, details) {
      super(message);
      this.code = code;
      this.details = details;
    }
  }
  return {
    HttpsError,
    onCall: (options, handler) => Object.assign(handler, { options }),
  };
});
jest.mock("../morphological", () => ({
  extractSpecializedTermCandidates: jest.fn(async () => []),
}));
jest.mock("deepl-node", () => ({
  Translator: jest.fn(() => ({
    translateText: (...args) => mockTranslateRequest(...args),
  })),
}));
let api;
beforeEach(() => {
  jest.resetModules();
  process.env.DEEPL_API_KEY = "synthetic-test-key-not-a-real-secret";
  mockTranslate = jest.fn(async () => ({ text: "Synthetic translation" }));
  mockTranslateRequest = jest.fn(async (input, ...args) =>
    Array.isArray(input)
      ? Promise.all(input.map((text) => mockTranslate(text, ...args)))
      : mockTranslate(input, ...args)
  );
  mockDb = createFirestore();
  mockGetUser = jest.fn(async () =>
    staffUser({
      customClaims: {
        role: "staff",
        restaurantId: "rest-test",
        canEditMenu: true,
      },
    })
  );
  api = require("../translation");
});
test("unsupported target languages are rejected by the real handler", async () => {
  await expect(
    api.translateText({
      auth: staff(),
      data: { text: "テスト料理", targetLang: "fr" },
    })
  ).rejects.toMatchObject({ code: "invalid-argument" });
});
test("empty input is rejected by the real handler", async () => {
  await expect(
    api.translateText({ auth: staff(), data: { text: "", targetLang: "en" } })
  ).rejects.toMatchObject({ code: "invalid-argument" });
});
test("numeric text is unchanged without service access", async () => {
  const result = await api.translateText({
    auth: staff(),
    data: { text: "123", targetLang: "en" },
  });
  expect(result.translatedText).toBe("123");
  expect(mockDb.writes).toHaveLength(0);
});

test.each([
  [undefined, "unauthenticated"],
  [staff("rest-test", "customer"), "permission-denied"],
  [staff(""), "permission-denied"],
])(
  "single translation rejects non-staff before DeepL or the cache",
  async (auth, code) => {
    const query = jest.spyOn(mockDb, "collection");
    await expect(
      api.translateText({ auth, data: { text: "親子丼", targetLang: "en" } })
    ).rejects.toMatchObject({ code });
    expect(query).not.toHaveBeenCalled();
    expect(mockTranslate).not.toHaveBeenCalled();
    expect(mockDb.writes).toHaveLength(0);
  }
);
test("single translation rejects revoked staff accounts", async () => {
  mockGetUser = jest.fn(async () => staffUser({ disabled: true }));
  await expect(
    api.translateText({
      auth: staff(),
      data: { text: "親子丼", targetLang: "en" },
    })
  ).rejects.toMatchObject({ code: "unauthenticated" });
  expect(mockTranslate).not.toHaveBeenCalled();
});

test.each([
  [undefined, "unauthenticated"],
  [staff("rest-test", "customer"), "permission-denied"],
  [staff("other-store"), "permission-denied"],
  [staff(""), "permission-denied"],
])(
  "batch translation rejects non-staff and foreign stores",
  async (auth, code) => {
    const query = jest.spyOn(mockDb, "collection");
    await expect(
      api.batchTranslateMenu({
        auth,
        data: { restaurantId: "rest-test", targetLang: "en" },
      })
    ).rejects.toMatchObject({ code });
    expect(query).not.toHaveBeenCalled();
    expect(mockDb.writes).toHaveLength(0);
  }
);
test("staff without menu edit permission do not acquire a translation lease", async () => {
  mockGetUser.mockResolvedValueOnce(staffUser());
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang: "en" },
    })
  ).rejects.toMatchObject({ code: "permission-denied" });
  expect(mockDb.writes).toHaveLength(0);
  expect(mockTranslate).not.toHaveBeenCalled();
});
test("staff can translate their own store", async () => {
  expect(
    await api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang: "en" },
    })
  ).toEqual({ count: 0, items: [] });
});

afterEach(() => {
  delete process.env.DEEPL_API_KEY;
  jest.restoreAllMocks();
});
test("both translation functions explicitly bind the Secret", () => {
  expect(api.translateText.options.secrets).toEqual(["DEEPL_API_KEY"]);
  expect(api.batchTranslateMenu.options.secrets).toEqual(["DEEPL_API_KEY"]);
});
test("missing translation configuration fails without writing originals", async () => {
  delete process.env.DEEPL_API_KEY;
  mockDb.seed("restaurants/rest-test/menu_items/test-item", {
    name_ja: "テスト料理",
  });
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang: "en" },
    })
  ).rejects.toMatchObject({
    code: "failed-precondition",
    details: { reason: "translation_not_configured" },
  });
  expect(mockDb.writes).toHaveLength(0);
});
test("API failure cannot save fallback Japanese as a successful batch translation", async () => {
  mockDb.seed("restaurants/rest-test/menu_items/test-item", {
    name_ja: "テスト料理",
  });
  mockTranslate.mockRejectedValue(new Error("Synthetic API failure"));
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: {
        restaurantId: "rest-test",
        targetLang: "en",
        generateBothModes: true,
      },
    })
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(mockDb.read("restaurants/rest-test/menu_items/test-item")).toEqual({
    name_ja: "テスト料理",
  });
});
test("batch translation succeeds with an injected synthetic translator", async () => {
  mockDb.seed("restaurants/rest-test/menu_items/test-item", {
    name_ja: "テスト料理",
  });
  const result = await api.batchTranslateMenu({
    auth: staff(),
    data: { restaurantId: "rest-test", targetLang: "en" },
  });
  expect(result.count).toBe(1);
  expect(
    mockDb.read("restaurants/rest-test/menu_items/test-item").name_en
  ).toBe("Synthetic translation");
});
test("failure in the second mode cannot commit either translation to the menu", async () => {
  const path = "restaurants/rest-test/menu_items/test-item";
  mockDb.seed(path, { name_ja: "テスト料理" });
  mockTranslate
    .mockResolvedValueOnce({ text: "Synthetic hybrid" })
    .mockRejectedValueOnce(new Error("Synthetic second-mode failure"));
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: {
        restaurantId: "rest-test",
        targetLang: "en",
        generateBothModes: true,
      },
    })
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(mockDb.read(path)).toEqual({ name_ja: "テスト料理" });
});
test.each(["en", "zh"])(
  "short Japanese names translate through the same single/batch pipeline (%s)",
  async (targetLang) => {
    for (const text of ["寿司", "鰻", "酢", "お茶"]) {
      const single = await api.translateText({
        auth: staff(),
        data: { text, targetLang },
      });
      expect(single).toMatchObject({
        translatedText: "Synthetic translation",
        method: "deepl_api",
        status: "ready",
        fromCache: false,
      });
      mockDb.seed(`restaurants/rest-test/menu_items/${text}`, {
        name_ja: text,
      });
    }
    const calls = mockTranslate.mock.calls.length;
    const batch = await api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang },
    });
    expect(batch.count).toBe(4);
    expect(mockTranslate).toHaveBeenCalledTimes(calls);
    for (const item of batch.items) {
      expect(item[`name_${targetLang}`]).toBe("Synthetic translation");
      expect(item[`name_${targetLang}_translation`]).toMatchObject({
        method: "deepl_api",
        status: "ready",
      });
    }
  }
);
test("numeric bypass exposes truthful metadata without configuration or dictionary access", async () => {
  delete process.env.DEEPL_API_KEY;
  expect(
    await api.translateText({
      auth: staff(),
      data: { text: "12 34", targetLang: "en" },
    })
  ).toMatchObject({
    translatedText: "12 34",
    method: "passthrough",
    status: "ready",
    usedDictionary: false,
    foundTermsCount: 0,
  });
  expect(mockTranslate).not.toHaveBeenCalled();
  expect(mockDb.writes).toHaveLength(0);
});
test.each([
  null,
  {},
  { text: "  ", targetLang: "en" },
  { text: "寿司", targetLang: "en", useDictionary: "false" },
])("malformed requests fail before translation", async (data) => {
  await expect(
    api.translateText({ auth: staff(), data })
  ).rejects.toMatchObject({
    code: "invalid-argument",
  });
  expect(mockTranslate).not.toHaveBeenCalled();
});

const dictionary = () => {
  mockDb.seed("dictionary/base", {
    term_ja: "丼",
    term_en: "bowl",
    term_zh: "盖饭",
    priority: 1,
  });
  mockDb.seed("dictionary/compound", {
    term_ja: "親子丼",
    term_en: "Oyakodon",
    term_zh: "亲子盖饭",
    priority: 2,
  });
};
test.each([
  ["en", "Oyakodon"],
  ["zh", "亲子盖饭"],
])(
  "dictionary terms are protected against wrong or untranslated API output (%s)",
  async (targetLang, expected) => {
    dictionary();
    mockTranslate.mockImplementation(async (input, source, target, options) => {
      if (!options.ignoreTags) return { text: "Wrong dish translation" };
      expect(options.tagHandling).toBe("xml");
      expect(options.ignoreTags).toEqual(["d0", "d1"]);
      expect(input).toContain(`<d0>${expected}</d0>`);
      expect(input).not.toContain("<d0>bowl</d0>");
      return { text: input.replace("と", " &amp; ") };
    });
    const result = await api.translateText({
      auth: staff(),
      data: { text: "親子丼と親子丼", targetLang },
    });
    expect(result).toMatchObject({
      translatedText: `${expected} & ${expected}`,
      method: "hybrid",
      status: "ready",
      usedDictionary: true,
      foundTermsCount: 2,
    });
    expect(
      await api.translateText({
        auth: staff(),
        data: { text: "親子丼と親子丼", targetLang },
      })
    ).toEqual({ ...result, fromCache: true });
    expect(mockTranslate).toHaveBeenCalledTimes(1);
  }
);
test("literal punctuation and XML characters cannot alter dictionary matching or markup", async () => {
  mockDb.seed("dictionary/punctuation", {
    term_ja: "料理(特)",
    term_en: "Special & <dish>",
    priority: 1,
  });
  mockTranslate.mockImplementation(async (input) => ({ text: input }));
  const result = await api.translateText({
    auth: staff(),
    data: { text: "料理(特) & <test>", targetLang: "en" },
  });
  expect(result.translatedText).toBe("Special & <dish> & <test>");
  expect(result.method).toBe("hybrid");
});
test("dictionary-only fallback is partial, uncached and never a successful batch result", async () => {
  dictionary();
  mockTranslate.mockRejectedValue(new Error("Synthetic outage"));
  const result = await api.translateText({
    auth: staff(),
    data: { text: "親子丼をどうぞ", targetLang: "en" },
  });
  expect(result).toMatchObject({
    translatedText: "Oyakodonをどうぞ",
    status: "partial",
    method: "dictionary_fallback",
  });
  expect(mockDb.writes).toHaveLength(0);
  mockDb.seed("restaurants/rest-test/menu_items/dish", {
    name_ja: "親子丼をどうぞ",
  });
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang: "en" },
    })
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(mockDb.read("restaurants/rest-test/menu_items/dish")).toEqual({
    name_ja: "親子丼をどうぞ",
  });
});
test("lost protected tags cannot be cached or committed as hybrid success", async () => {
  dictionary();
  mockTranslate.mockResolvedValue({ text: "Wrong dish translation" });
  mockDb.seed("restaurants/rest-test/menu_items/dish", { name_ja: "親子丼" });
  await expect(
    api.batchTranslateMenu({
      auth: staff(),
      data: { restaurantId: "rest-test", targetLang: "en" },
    })
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(mockDb.writes.map(({ path }) => path)).toEqual([translationJob]);
  expect(mockDb.read(translationJob)).toBeUndefined();
});
test("dictionary revisions invalidate hybrid cache while methods without applied terms stay truthful", async () => {
  dictionary();
  mockTranslate.mockImplementation(async (input) => ({ text: input }));
  expect(
    (
      await api.translateText({
        auth: staff(),
        data: { text: "親子丼", targetLang: "en" },
      })
    ).translatedText
  ).toBe("Oyakodon");
  mockDb.seed("dictionary/compound", {
    term_ja: "親子丼",
    term_en: "Chicken and egg rice bowl",
    priority: 2,
  });
  jest.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
  const changed = await api.translateText({
    auth: staff(),
    data: { text: "親子丼", targetLang: "en" },
  });
  expect(changed).toMatchObject({
    translatedText: "Chicken and egg rice bowl",
    fromCache: false,
  });
  expect(
    (
      await api.translateText({
        auth: staff(),
        data: { text: "別の料理", targetLang: "en" },
      })
    ).method
  ).toBe("deepl_api");
});
test("kana variants apply only to an actual matched span", async () => {
  mockDb.seed("dictionary/ramen", {
    term_ja: "ラーメン",
    term_en: "Ramen",
    priority: 1,
  });
  require("../morphological").extractSpecializedTermCandidates.mockResolvedValue(
    [{ term: "らーめん" }]
  );
  mockTranslate.mockImplementation(async (input) => ({ text: input }));
  expect(
    (
      await api.translateText({
        auth: staff(),
        data: { text: "らーめん", targetLang: "en" },
      })
    ).translatedText
  ).toBe("Ramen");
});
test("both-mode generation covers categories, names and descriptions with separate provenance and caches", async () => {
  dictionary();
  mockTranslate.mockImplementation(async (input, source, lang, options) => ({
    text: options.ignoreTags ? input : "Plain API result",
  }));
  mockDb.seed("restaurants/rest-test", { is_active: true });
  for (const collection of ["menu_items", "menu_categories"])
    mockDb.seed(`restaurants/rest-test/${collection}/entry`, {
      name_ja: "親子丼",
      description_ja: "親子丼",
      is_available: true,
    });
  const result = await api.batchTranslateMenu({
    auth: staff(),
    data: {
      restaurantId: "rest-test",
      targetLang: "en",
      generateBothModes: true,
    },
  });
  expect(result.count).toBe(2);
  expect(mockTranslate).toHaveBeenCalledTimes(2);
  const menu = await require("../menu").getMenuWithTranslation({
    data: { restaurantId: "rest-test" },
  });
  for (const record of [...menu.categories, ...menu.items])
    for (const field of ["name", "description"]) {
      expect(record[`${field}_en`]).toBe("Oyakodon");
      expect(record[`${field}_en_nodic`]).toBe("Plain API result");
      expect(record[`${field}_en_translation`]).toMatchObject({
        mode: "dictionary",
        status: "ready",
        usedDictionary: true,
        sourceText: "親子丼",
      });
      expect(record[`${field}_en_nodic_translation`]).toMatchObject({
        mode: "deepl_only",
        status: "ready",
        usedDictionary: false,
        sourceText: "親子丼",
      });
    }
});
test("menu API never fills absent no-dictionary fields with hybrid values", async () => {
  mockDb.seed("restaurants/rest-test", { is_active: true });
  for (const collection of ["menu_items", "menu_categories"])
    mockDb.seed(`restaurants/rest-test/${collection}/entry`, {
      name_ja: "原文",
      name_en: "Hybrid only",
      description_en: "Hybrid description",
      is_available: true,
    });
  const menu = await require("../menu").getMenuWithTranslation({
    data: { restaurantId: "rest-test" },
  });
  for (const record of [...menu.categories, ...menu.items]) {
    expect(record.name_en_nodic).toBe("");
    expect(record.description_en_nodic).toBe("");
  }
});

test.each([
  ["en", "EN-US"],
  ["zh", "ZH-HANS"],
])(
  "translation handler sends the supported DeepL variant for %s",
  async (targetLang, expectedTarget) => {
    await api.translateText({
      auth: staff(),
      data: { text: "テスト料理", targetLang },
    });
    expect(mockTranslate).toHaveBeenCalledWith(
      "テスト料理",
      "JA",
      expectedTarget,
      expect.any(Object)
    );
  }
);

const translationJob = "restaurants/rest-test/translation_jobs/batch";
const batchRequest = (targetLang = "en") => ({
  auth: staff(),
  data: { restaurantId: "rest-test", targetLang },
});

test("a second batch for the same store is rejected even in another language", async () => {
  mockDb.seed("restaurants/rest-test/menu_items/dish", { name_ja: "試験料理" });
  let finish;
  let started;
  const translating = new Promise((resolve) => {
    started = resolve;
  });
  mockTranslate.mockImplementationOnce(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const first = api.batchTranslateMenu(batchRequest());
  await translating;
  try {
    await expect(
      api.batchTranslateMenu(batchRequest("zh"))
    ).rejects.toMatchObject({
      code: "failed-precondition",
      details: { reason: "translation_in_progress" },
    });
    expect(mockTranslate).toHaveBeenCalledTimes(1);
  } finally {
    finish({ text: "Synthetic translation" });
    await first;
  }
  expect(mockDb.read(translationJob)).toBeUndefined();
});

test("an expired translation lease is replaced and cleared when the next job succeeds", async () => {
  mockDb.seed(translationJob, { owner: "old-job", expiresAt: Date.now() - 1 });
  await expect(api.batchTranslateMenu(batchRequest())).resolves.toMatchObject({
    count: 0,
  });
  expect(mockDb.read(translationJob)).toBeUndefined();
});

test("a replaced job cannot publish results or release its replacement's lease", async () => {
  const dish = "restaurants/rest-test/menu_items/dish";
  mockDb.seed(dish, { name_ja: "試験料理" });
  const replacement = { owner: "replacement", expiresAt: Date.now() + 600000 };
  mockTranslate.mockImplementationOnce(async () => {
    mockDb.seed(translationJob, replacement);
    return { text: "Old result" };
  });
  await expect(api.batchTranslateMenu(batchRequest())).rejects.toMatchObject({
    code: "aborted",
  });
  expect(mockDb.read(dish)).toEqual({ name_ja: "試験料理" });
  expect(mockDb.read(translationJob)).toEqual(replacement);
});

test("a failed publication rolls back menu updates and releases the lease", async () => {
  const first = "restaurants/rest-test/menu_items/first";
  const second = "restaurants/rest-test/menu_items/second";
  mockDb.seed(first, { name_ja: "料理一" });
  mockDb.seed(second, { name_ja: "料理二" });
  mockDb.failNextWrite(second);
  await expect(api.batchTranslateMenu(batchRequest())).rejects.toThrow(
    "Synthetic write failure"
  );
  expect(mockDb.read(first)).toEqual({ name_ja: "料理一" });
  expect(mockDb.read(second)).toEqual({ name_ja: "料理二" });
  expect(mockDb.read(translationJob)).toBeUndefined();
});

test("the one-store batch has more memory while single translation keeps its original limit", () => {
  expect(api.batchTranslateMenu.options.memory).toBe("1GiB");
  expect(api.translateText.options.memory).toBe("512MiB");
});

test("batch memory log contains only process measurements at defined checkpoints", async () => {
  const log = jest.spyOn(require("firebase-functions/logger"), "info");
  mockDb.seed("restaurants/rest-test/menu_items/dish", { name_ja: "試験料理" });
  await api.batchTranslateMenu(batchRequest());
  expect(log).toHaveBeenCalledTimes(1);
  const [event, measurements] = log.mock.calls[0];
  expect(event).toBe("batchTranslateMenu memory");
  expect(Object.keys(measurements)).toEqual([
    "start",
    "afterRead",
    "beforeCommit",
    "finish",
  ]);
  for (const sample of Object.values(measurements)) {
    expect(sample).toEqual({
      rssMiB: expect.any(Number),
      heapUsedMiB: expect.any(Number),
      externalMiB: expect.any(Number),
    });
  }
});

test("a cold full menu groups requests and preserves response order for both modes", async () => {
  for (let index = 0; index < 126; index++) {
    const collection = index < 116 ? "menu_items" : "menu_categories";
    mockDb.seed(`restaurants/rest-test/${collection}/entry-${index}`, {
      name_ja: `料理${index}`,
      description_ja: `説明${index}`,
    });
  }
  mockTranslateRequest.mockImplementation(async (texts) =>
    Array.isArray(texts)
      ? texts.map((text) => ({ text: `EN:${text}` }))
      : { text: `EN:${texts}` }
  );
  const request = batchRequest();
  request.data.generateBothModes = true;
  const result = await api.batchTranslateMenu(request);
  expect(result.count).toBe(126);
  expect(mockTranslateRequest).toHaveBeenCalledTimes(13);
  const sent = mockTranslateRequest.mock.calls.flatMap(([texts]) => texts);
  expect(sent).toHaveLength(504);
  expect(
    mockDb.read("restaurants/rest-test/menu_categories/entry-125")
  ).toMatchObject({
    name_en: "EN:料理125",
    description_en_nodic: "EN:説明125",
    name_en_translation: {
      sourceText: "料理125",
      mode: "dictionary",
      status: "ready",
    },
    description_en_nodic_translation: {
      sourceText: "説明125",
      mode: "deepl_only",
      status: "ready",
    },
  });
});

test("a batch separates options and validates protected text item by item", async () => {
  dictionary();
  for (const [id, text] of [
    ["a", "親子丼です"],
    ["b", "親子丼をどうぞ"],
    ["c", "親子丼と親子丼"],
  ])
    mockDb.seed(`restaurants/rest-test/menu_items/${id}`, { name_ja: text });
  mockTranslateRequest.mockImplementation(
    async (texts, source, target, options) =>
      texts.map((text) => ({ text: options.ignoreTags ? text : `Raw:${text}` }))
  );
  const request = batchRequest();
  request.data.generateBothModes = true;
  await api.batchTranslateMenu(request);
  const calls = mockTranslateRequest.mock.calls;
  expect(
    calls.map(([texts, , , options]) => [texts.length, options.ignoreTags])
  ).toEqual([
    [2, ["d0"]],
    [3, undefined],
    [1, ["d0", "d1"]],
  ]);
  expect(mockDb.read("restaurants/rest-test/menu_items/b")).toMatchObject({
    name_en: "Oyakodonをどうぞ",
    name_en_nodic: "Raw:親子丼をどうぞ",
    name_en_translation: {
      method: "hybrid",
      usedDictionary: true,
      foundTermsCount: 1,
    },
  });
  expect(mockDb.read("restaurants/rest-test/menu_items/c").name_en).toBe(
    "OyakodonとOyakodon"
  );
});

test("large UTF-8 form data is split before it reaches DeepL's request size limit", async () => {
  for (const [id, character] of [
    ["first", "寿"],
    ["second", "司"],
  ])
    mockDb.seed(`restaurants/rest-test/menu_items/${id}`, {
      name_ja: character.repeat(10000),
    });
  await api.batchTranslateMenu(batchRequest());
  expect(mockTranslateRequest).toHaveBeenCalledTimes(2);
  for (const [texts] of mockTranslateRequest.mock.calls) {
    expect(texts).toHaveLength(1);
    expect(
      Buffer.byteLength(new URLSearchParams({ text: texts[0] }).toString())
    ).toBeLessThan(128 * 1024);
  }
});

test("an incomplete response in a later request leaves the entire menu unchanged", async () => {
  const prefix = "restaurants/rest-test/menu_items/";
  for (let index = 0; index < 41; index++)
    mockDb.seed(prefix + index, { name_ja: `料理${index}` });
  mockTranslateRequest
    .mockResolvedValueOnce(
      Array.from({ length: 40 }, () => ({ text: "Valid" }))
    )
    .mockResolvedValueOnce([]);
  await expect(api.batchTranslateMenu(batchRequest())).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(mockDb.read(prefix + "0")).toEqual({ name_ja: "料理0" });
  expect(mockDb.read(prefix + "40")).toEqual({ name_ja: "料理40" });
});

test("a protected singleton near the request limit still fits", async () => {
  dictionary();
  mockDb.seed("restaurants/rest-test/menu_items/dish", {
    name_ja: "親子丼".repeat(3252),
  });
  mockTranslateRequest.mockImplementation(
    async (texts, source, target, options) => {
      const form = new URLSearchParams({
        target_lang: target,
        source_lang: "ja",
        show_billed_characters: "1",
        text: texts[0],
        tag_handling: options.tagHandling,
        ignore_tags: options.ignoreTags.join(","),
      });
      const size = Buffer.byteLength(form.toString());
      expect(size).toBeGreaterThan(127 * 1024);
      expect(size).toBeLessThanOrEqual(128 * 1024);
      return [{ text: texts[0] }];
    }
  );
  await expect(api.batchTranslateMenu(batchRequest())).resolves.toMatchObject({
    count: 1,
    items: [{ name_en: "Oyakodon".repeat(3252) }],
  });
  expect(mockTranslateRequest).toHaveBeenCalledTimes(1);
});

test("a blank result is attributed to its matching field and does not update the menu", async () => {
  const path = "restaurants/rest-test/menu_items/dish";
  const original = { name_ja: "お茶", description_ja: "温かい飲み物" };
  mockDb.seed(path, original);
  mockTranslateRequest.mockResolvedValueOnce([{ text: "Tea" }, { text: " " }]);
  await expect(api.batchTranslateMenu(batchRequest())).rejects.toMatchObject({
    code: "unavailable",
    details: { documentPath: path, field: "description", mode: "dictionary" },
  });
  expect(mockDb.read(path)).toEqual(original);
});
