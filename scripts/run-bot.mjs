import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, "config", "sources.json");
const STATE_PATH = path.join(ROOT, "state", "last-run.json");
const OVERLAY_META_PATH = path.join(ROOT, "data", "meta-comps.json");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL?.trim();
const FORCE_RUN = process.env.FORCE_RUN === "true";

const MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
const HS_JA_URL = "https://api.hearthstonejson.com/v1/latest/jaJP/cards.json";
const HS_EN_URL = "https://api.hearthstonejson.com/v1/latest/enUS/cards.json";

const VALID_TRIBES = new Set([
  "UNDEAD",
  "BEAST",
  "MURLOC",
  "QUILBOAR",
  "PIRATE",
  "MECHANICAL",
  "DRAGON",
  "ELEMENTAL",
  "DEMON",
  "NAGA",
  "ABERRATION",
]);

const DEFAULT_EARLY_CURVES = [
  { name: "基本カーブ", steps: "T1購入 → T2上げ → T3購入×2(売って2体) → T4購入×2 → T5上げ+購入" },
  { name: "3on3（速攻G3）", steps: "T1経済ミニオン → T2上げ → T3売却してG3上げ → T4盤面補強" },
];

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function decodeXml(str = "") {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(str = "", max = 200) {
  if (str.length <= max) return str;
  return str.slice(0, Math.max(0, max - 1)) + "…";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function resolveYouTubeChannelId(handle, cache) {
  if (cache[handle]) return cache[handle];
  try {
    const res = await fetch(`https://www.youtube.com/${handle}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: "SOCS=CAI",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match =
      html.match(/feeds\/videos\.xml\?channel_id=(UC[a-zA-Z0-9_-]{20,})/) ??
      html.match(/"externalId":"(UC[a-zA-Z0-9_-]{20,})"/) ??
      html.match(/"browseId":"(UC[a-zA-Z0-9_-]{20,})"/);
    if (match?.[1]) {
      cache[handle] = match[1];
      return match[1];
    }
  } catch (err) {
    console.warn(`[YouTube] handle解決スキップ (${handle}):`, err.message);
  }
  return null;
}

async function fetchYouTubeVideos(channels, state, cutoffMs) {
  const results = [];
  const seen = new Set(state.seenIds);

  for (const ch of channels) {
    const channelId = await resolveYouTubeChannelId(
      ch.handle,
      state.channelIdCache
    );
    if (!channelId) continue;

    try {
      const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
      const res = await fetch(rssUrl, {
        headers: { "User-Agent": "bg-meta-bot/1.0" },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];

      let added = 0;
      for (const entry of entries) {
        if (added >= 3) break;
        const vid = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
        const title = decodeXml(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
        const published = entry.match(/<published>([^<]+)<\/published>/)?.[1];
        const desc = decodeXml(
          entry.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1]
        );

        if (!vid || !title) continue;
        const id = `yt:${vid}`;
        const pubMs = published ? Date.parse(published) : 0;
        if (!FORCE_RUN && seen.has(id)) continue;
        if (pubMs && pubMs < cutoffMs) continue;

        results.push({
          id,
          source: "YouTube",
          author: ch.name,
          region: ch.region,
          title,
          summary: truncate(desc, 220),
          url: `https://www.youtube.com/watch?v=${vid}`,
          publishedAt: published ?? "",
        });
        added++;
      }
    } catch (err) {
      console.warn(`[YouTube] RSS取得失敗 (${ch.name}):`, err.message);
    }
  }
  return results;
}

async function fetchRedditPosts(redditCfg, state, cutoffMs) {
  const seen = new Set(state.seenIds);
  const sub = redditCfg.subreddit || "BobsTavern";
  const minScore = redditCfg.minScore ?? 20;
  const limit = redditCfg.limit ?? 15;
  const ua = "bg-meta-bot/1.0 (Hearthstone Battlegrounds Meta Digest)";

  try {
    const res = await fetch(
      `https://www.reddit.com/r/${sub}/top.json?t=day&limit=${limit}`,
      {
        headers: { "User-Agent": ua },
        signal: AbortSignal.timeout(10000),
      }
    );
    if (res.ok) {
      const json = await res.json();
      const children = json?.data?.children ?? [];
      const posts = [];
      for (const c of children) {
        const d = c.data;
        if (!d?.id || !d?.title) continue;
        const id = `rd:${d.id}`;
        const createdMs = (d.created_utc ?? 0) * 1000;
        if (!FORCE_RUN && seen.has(id)) continue;
        if (createdMs && createdMs < cutoffMs) continue;
        if ((d.score ?? 0) < minScore) continue;

        posts.push({
          id,
          source: "Reddit",
          author: `r/${sub}`,
          region: "海外コミュニティ",
          title: d.title,
          flair: d.link_flair_text ?? "",
          score: d.score ?? 0,
          summary: truncate((d.selftext ?? "").replace(/\s+/g, " "), 260),
          url: `https://www.reddit.com${d.permalink}`,
        });
      }
      if (posts.length > 0) return posts.slice(0, 10);
    }
  } catch (err) {
    console.warn("[Reddit] JSON取得失敗、RSSへフォールバック:", err.message);
  }

  try {
    const res = await fetch(`https://www.reddit.com/r/${sub}/hot/.rss`, {
      headers: { "User-Agent": ua },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
    const posts = [];
    for (const entry of entries.slice(0, 12)) {
      const rawId = entry.match(/<id>([^<]+)<\/id>/)?.[1];
      const title = decodeXml(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
      const link = entry.match(/<link href="([^"]+)"/)?.[1];
      const updated = entry.match(/<updated>([^<]+)<\/updated>/)?.[1];
      if (!rawId || !title || !link) continue;
      const id = `rd:${rawId}`;
      const pubMs = updated ? Date.parse(updated) : 0;
      if (!FORCE_RUN && seen.has(id)) continue;
      if (pubMs && pubMs < cutoffMs) continue;
      posts.push({
        id,
        source: "Reddit",
        author: `r/${sub}`,
        region: "海外コミュニティ",
        title,
        summary: "",
        url: link,
      });
    }
    return posts.slice(0, 8);
  } catch (err) {
    console.warn("[Reddit] RSS取得も失敗:", err.message);
    return [];
  }
}

async function fetchHearthstoneContext(prevBuildKey) {
  try {
    const head = await fetch(HS_JA_URL, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    const buildMatch = head.url.match(/\/v1\/(\d+)\//);
    const buildKey = buildMatch ? `build-${buildMatch[1]}` : null;
    const patchUpdated = Boolean(
      buildKey && prevBuildKey && buildKey !== prevBuildKey
    );

    const [jaRes, enRes] = await Promise.all([
      fetch(HS_JA_URL, { signal: AbortSignal.timeout(20000) }),
      fetch(HS_EN_URL, { signal: AbortSignal.timeout(20000) }),
    ]);
    if (!jaRes.ok || !enRes.ok) {
      return { buildKey, patchUpdated, glossaryText: "", validJaCardNames: new Set() };
    }

    const [jaCards, enCards] = await Promise.all([jaRes.json(), enRes.json()]);
    const enById = new Map();
    for (const c of enCards) {
      if (c.id && c.name) enById.set(c.id, c.name);
    }

    const seenPairs = new Set();
    const validJaCardNames = new Set();
    const lines = [];
    for (const c of jaCards) {
      if (!c.name) continue;
      if (c.isBattlegroundsPoolMinion || c.type === "BATTLEGROUND_SPELL") {
        validJaCardNames.add(c.name);
      }
      if (!c.isBattlegroundsPoolMinion || !c.techLevel) continue;
      const en = enById.get(c.id);
      if (!en) continue;
      const pairKey = `${en}|${c.name}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      lines.push(`${en} = ${c.name} (G${c.techLevel})`);
    }

    return {
      buildKey,
      patchUpdated,
      glossaryText: lines.slice(0, 260).join("\n"),
      validJaCardNames,
    };
  } catch (err) {
    console.warn("[HearthstoneJSON] 取得スキップ:", err.message);
    return {
      buildKey: prevBuildKey,
      patchUpdated: false,
      glossaryText: "",
      validJaCardNames: new Set(),
    };
  }
}

// タイムアウト(90秒)保護・503単発リトライ・次モデルフォールバック対応
async function analyzeWithGemini(prompt) {
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.3,
              responseMimeType: "application/json",
            },
          }),
          signal: AbortSignal.timeout(90000),
        });
      } catch (err) {
        console.warn(
          `[Gemini] ${model} 通信エラー/タイムアウト (${err.name}: ${err.message}) -> 次のモデルへ切替`
        );
        break;
      }

      if (res.status === 429) {
        console.log(
          `[Gemini] 無料枠のレート上限(429)に達したため、料金防止のため安全に終了します (${model})。`
        );
        return { quotaStopped: true };
      }

      if (res.status === 503 && attempt === 1) {
        console.warn(`[Gemini] ${model} が一時混雑(503)のため8秒後に1回だけ再試行します...`);
        await sleep(8000);
        continue;
      }

      if (!res.ok) {
        const errText = await res.text();
        console.warn(`[Gemini] ${model} failed (${res.status}): ${errText.slice(0, 200)}`);
        break;
      }

      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) break;

      try {
        const parsed = JSON.parse(text);
        return { quotaStopped: false, model, result: parsed };
      } catch {
        console.warn(`[Gemini] JSONパース失敗 (${model})`);
        break;
      }
    }
  }
  return { quotaStopped: false, result: null };
}

// オーバーレイ（bg-coach）用の data/meta-comps.json を最新トレンドで更新
function updateOverlayMetaFile(aiResult, validJaCardNames) {
  const existing = readJson(OVERLAY_META_PATH, {
    version: "initial",
    earlyCurves: DEFAULT_EARLY_CURVES,
    comps: [],
  });

  const existingComps = Array.isArray(existing.comps) ? existing.comps : [];
  const incoming = [];

  for (const comp of (aiResult.comps ?? []).slice(0, 3)) {
    const name = String(comp.name ?? "").trim();
    if (!name) continue;

    const rawKeys = Array.isArray(comp.keyCards) ? comp.keyCards : [];
    const rawSupports = Array.isArray(comp.supportCards) ? comp.supportCards : [];

    // 現行プールにある正確な日本語名があれば優先して残す
    const filterCards = (list) => {
      const cleaned = list
        .map((s) => String(s).replace(/\(G\d+\)/g, "").trim())
        .filter(Boolean);
      if (validJaCardNames.size === 0) return cleaned.slice(0, 5);
      const exact = cleaned.filter((c) => validJaCardNames.has(c));
      return (exact.length > 0 ? exact : cleaned).slice(0, 5);
    };

    const keyCardNames = filterCards(rawKeys);
    if (keyCardNames.length === 0) continue;

    const supportCardNames = filterCards(rawSupports);
    const requiredTribes = (Array.isArray(comp.requiredTribes) ? comp.requiredTribes : [])
      .map((t) => String(t).toUpperCase().trim())
      .filter((t) => VALID_TRIBES.has(t));

    const tier = ["S", "A", "B"].includes(comp.overlayTier) ? comp.overlayTier : "A";
    const targetTavernTier = Math.min(
      6,
      Math.max(3, Number(comp.targetTavernTier) || 5)
    );

    incoming.push({
      id: `trend-${Buffer.from(name).toString("hex").slice(0, 12)}`,
      name,
      tier,
      requiredTribes,
      targetTavernTier,
      planSummary: truncate(
        `${comp.whyStrong || ""} ${comp.howToPlay || ""}`.trim(),
        140
      ),
      keyCardNames,
      supportCardNames,
      positioningTip: truncate(
        comp.positioningTip || "システムミニオンは右端、起動役は左端に配置。",
        100
      ),
    });
  }

  if (incoming.length === 0) return false;

  // 同名構成の重複を除きつつ最新トレンドを先頭へ統合（最大12構成を保持）
  const incomingNames = new Set(incoming.map((c) => c.name));
  const merged = [
    ...incoming,
    ...existingComps.filter((c) => !incomingNames.has(c.name)),
  ].slice(0, 12);

  const jstDateStr = new Date().toLocaleDateString("sv-SE", {
    timeZone: "Asia/Tokyo",
  });

  writeJson(OVERLAY_META_PATH, {
    version: `${jstDateStr}-auto`,
    earlyCurves:
      Array.isArray(existing.earlyCurves) && existing.earlyCurves.length > 0
        ? existing.earlyCurves
        : DEFAULT_EARLY_CURVES,
    comps: merged,
  });

  console.log(
    `[Overlay] data/meta-comps.json を更新しました（新規反映: ${incoming.length}件 / 合計: ${merged.length}構成）`
  );
  return true;
}

async function sendToDiscord(aiResult, meta) {
  const jstDate = new Date().toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  const embeds = [
    {
      title: `🔥 バトグラ流行・注目構成レポート（${jstDate}）`,
      description: [
        aiResult.patchNote ? `🆕 **パッチ情報:** ${aiResult.patchNote}` : "",
        `**${truncate(aiResult.headline || "最新メタ注目トピック", 200)}**`,
        aiResult.trendNotes ? `\n${truncate(aiResult.trendNotes, 350)}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      color: 0xf59e0b,
    },
  ];

  for (const comp of (aiResult.comps ?? []).slice(0, 3)) {
    const keyCardsText = Array.isArray(comp.keyCards)
      ? comp.keyCards.join(" / ")
      : "";
    const fields = [
      {
        name: "キーカード",
        value: truncate(keyCardsText || "記事・動画を参照", 300),
        inline: false,
      },
      {
        name: "なぜ今強いか・注目理由",
        value: truncate(comp.whyStrong || "-", 400),
        inline: false,
      },
      {
        name: "組み方・移行のコツ",
        value: truncate(comp.howToPlay || "-", 400),
        inline: false,
      },
    ];

    if (comp.referenceUrl) {
      fields.push({
        name: "参考ソース",
        value: `[${truncate(comp.referenceTitle || "動画・投稿を開く", 100)}](${comp.referenceUrl})`,
        inline: false,
      });
    }

    embeds.push({
      title: `【${comp.tierLabel || "注目"}】${truncate(comp.name || "注目構成", 180)}`,
      description: `情報元: ${comp.sourceRegion || "海外・日本"}`,
      color: 0x38bdf8,
      fields,
    });
  }

  embeds[embeds.length - 1].footer = {
    text: `BG Meta Bot | Model: ${meta.model} | 収集: YouTube ${meta.ytCount}件 / Reddit ${meta.rdCount}件`,
  };

  const res = await fetch(DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Discord Webhook error (${res.status}): ${body}`);
  }
}

async function main() {
  if (!GEMINI_API_KEY || !DISCORD_WEBHOOK_URL) {
    throw new Error(
      "GEMINI_API_KEY または DISCORD_WEBHOOK_URL が GitHub Secrets に設定されていません。"
    );
  }

  const config = readJson(CONFIG_PATH, null);
  const state = readJson(STATE_PATH, {
    lastBuildKey: null,
    lastPostedAt: null,
    seenIds: [],
    channelIdCache: {},
  });

  const lookbackMs = (config.lookbackHours ?? 36) * 60 * 60 * 1000;
  const cutoffMs = Date.now() - lookbackMs;

  console.log("情報収集を開始します...");
  const [ytVideos, rdPosts, hsCtx] = await Promise.all([
    fetchYouTubeVideos(config.youtube ?? [], state, cutoffMs),
    fetchRedditPosts(config.reddit ?? {}, state, cutoffMs),
    fetchHearthstoneContext(state.lastBuildKey),
  ]);

  console.log(
    `収集完了: YouTube新着=${ytVideos.length}件, Reddit新着=${rdPosts.length}件, パッチ更新=${hsCtx.patchUpdated}`
  );

  const totalFresh = ytVideos.length + rdPosts.length;
  if (!FORCE_RUN && totalFresh < (config.minFreshItems ?? 2) && !hsCtx.patchUpdated) {
    console.log("新しい注目情報が少ないため、今回は配信をスキップします。");
    writeJson(STATE_PATH, state);
    return;
  }

  const materialLines = [];
  materialLines.push("### YouTube 新着動画（海外上位勢・日本勢）");
  for (const v of ytVideos) {
    materialLines.push(
      `- [${v.region} / ${v.author}] ${v.title} | URL: ${v.url}${v.summary ? ` | 概要: ${v.summary}` : ""}`
    );
  }
  materialLines.push("\n### Reddit r/BobsTavern 注目投稿");
  for (const p of rdPosts) {
    materialLines.push(
      `- [score:${p.score ?? "-"} ${p.flair ?? ""}] ${p.title} | URL: ${p.url}${p.summary ? ` | 本文抜粋: ${p.summary}` : ""}`
    );
  }

  const prompt = [
    "あなたはハースストーン・バトルグラウンドの高レート分析アナリストです。",
    "以下の海外上位勢・日本勢の最新動画およびReddit投稿を分析し、今まさに流行っている・注目されている強い構成（最大3つ）を日本語で厳選してJSONを作成してください。",
    "",
    "## 厳守する品質ルール",
    "1. 【重要】雑談・ネタ・愚痴だけで「実戦で使える具体的な構成・コンボ・戦略」が見当たらない場合は shouldPost を false にしてください。",
    "2. 海外上位勢のトレンドを軸にしつつ、日本勢の動画に有益な構成・工夫があれば必ず盛り込んでください。",
    "3. keyCards と supportCards のカード名は、末尾の「現行プールカード日英対応表」の正確な公式日本語名をそのまま使ってください（括弧やグレード表記は含めない）。",
    "4. requiredTribes は次の中から必要な種族コードだけ選んでください（種族縛りがなければ空配列 []）：UNDEAD, BEAST, MURLOC, QUILBOAR, PIRATE, MECHANICAL, DRAGON, ELEMENTAL, DEMON, NAGA, ABERRATION",
    "5. referenceUrl は必ず提供されたリスト内の実在URLをそのまま使ってください。",
    "",
    "## 出力JSONスキーマ",
    "{",
    '  "shouldPost": true,',
    '  "skipReason": "shouldPostがfalseのときのみ理由",',
    '  "headline": "今回の目玉トレンド要約（40文字以内）",',
    '  "patchNote": "パッチ更新があった場合のみ1行、なければ空文字",',
    '  "trendNotes": "海外・日本の環境トレンドの全体所感（150文字以内）",',
    '  "comps": [',
    "    {",
    '      "name": "構成名（例：溢れ召喚アンデッド）",',
    '      "tierLabel": "流行 / 急上昇 / 注目コンボ など",',
    '      "overlayTier": "S または A または B",',
    '      "requiredTribes": ["UNDEAD"],',
    '      "targetTavernTier": 5,',
    '      "sourceRegion": "海外上位勢 / 日本勢 / 海外・日本共通",',
    '      "keyCards": ["公式日本語名1", "公式日本語名2", "公式日本語名3"],',
    '      "supportCards": ["公式日本語名4", "公式日本語名5"],',
    '      "whyStrong": "なぜ今強いか・注目されている理由（100文字以内）",',
    '      "howToPlay": "移行トリガーや組み方のコツ（100文字以内）",',
    '      "positioningTip": "左からの配置のコツ（60文字以内）",',
    '      "referenceTitle": "参考にした動画・投稿タイトル",',
    '      "referenceUrl": "実在URL"',
    "    }",
    "  ]",
    "}",
    "",
    `## パッチ更新検知: ${hsCtx.patchUpdated ? `あり（新ビルド ${hsCtx.buildKey}）` : "なし"}`,
    "",
    "## 収集した最新ソース",
    materialLines.join("\n"),
    "",
    "## 現行プールカード日英対応表（翻訳リファレンス）",
    hsCtx.glossaryText || "（取得なし）",
  ].join("\n");

  const ai = await analyzeWithGemini(prompt);
  if (ai.quotaStopped) return;
  if (!ai.result) {
    console.log("AIレスポンスを取得できなかったため、今回は安全にスキップします。");
    return;
  }

  const newIds = [...ytVideos.map((v) => v.id), ...rdPosts.map((p) => p.id)];
  state.seenIds = [...new Set([...newIds, ...state.seenIds])].slice(0, 300);
  if (hsCtx.buildKey) state.lastBuildKey = hsCtx.buildKey;

  if (
    !ai.result.shouldPost ||
    !Array.isArray(ai.result.comps) ||
    ai.result.comps.length === 0
  ) {
    console.log(
      `品質ゲートにより配信をスキップしました: ${ai.result.skipReason || "有益な構成情報なし"}`
    );
    writeJson(STATE_PATH, state);
    return;
  }

  // オーバーレイ用の meta-comps.json を更新
  updateOverlayMetaFile(ai.result, hsCtx.validJaCardNames);

  // Discord へ配信
  await sendToDiscord(ai.result, {
    model: ai.model,
    ytCount: ytVideos.length,
    rdCount: rdPosts.length,
  });

  state.lastPostedAt = new Date().toISOString();
  writeJson(STATE_PATH, state);
  console.log(`Discordへ配信しました（構成数: ${ai.result.comps.length}）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
