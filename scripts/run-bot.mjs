import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, "config", "sources.json");
const STATE_PATH = path.join(ROOT, "state", "last-run.json");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL?.trim();
const FORCE_RUN = process.env.FORCE_RUN === "true";

const MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
const HS_JA_URL = "https://api.hearthstonejson.com/v1/latest/jaJP/cards.json";
const HS_EN_URL = "https://api.hearthstonejson.com/v1/latest/enUS/cards.json";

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
      return { buildKey, patchUpdated, glossaryText: "" };
    }

    const [jaCards, enCards] = await Promise.all([jaRes.json(), enRes.json()]);
    const enById = new Map();
    for (const c of enCards) {
      if (c.id && c.name) enById.set(c.id, c.name);
    }

    const seenPairs = new Set();
    const lines = [];
    for (const c of jaCards) {
      if (!c.isBattlegroundsPoolMinion || !c.name || !c.techLevel) continue;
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
    };
  } catch (err) {
    console.warn("[HearthstoneJSON] 取得スキップ:", err.message);
    return { buildKey: prevBuildKey, patchUpdated: false, glossaryText: "" };
  }
}

async function analyzeWithGemini(prompt) {
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.3,
          responseMimeType: "application/json",
        },
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (res.status === 429) {
      console.log(
        `[Gemini] 無料枠のレート上限(429)に達したため、料金防止のため今回は安全に終了します (${model})。`
      );
      return { quotaStopped: true };
    }

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[Gemini] ${model} failed (${res.status}): ${errText.slice(0, 200)}`);
      continue;
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) continue;

    try {
      const parsed = JSON.parse(text);
      return { quotaStopped: false, model, result: parsed };
    } catch {
      console.warn(`[Gemini] JSONパース失敗 (${model})`);
    }
  }
  return { quotaStopped: false, result: null };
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
    "以下の海外上位勢・日本勢の最新動画およびReddit投稿を分析し、今まさに流行っている・注目されている強い構成（最大3つ）を日本語で厳選して紹介JSONを作成してください。",
    "",
    "## 厳守する品質ルール",
    "1. 【重要】雑談・ネタ・単なる愚痴・パッチ不満だけで「実戦で使える具体的な構成・コンボ・戦略」が見当たらない場合は、無理に配信せず shouldPost を false にしてください。",
    "2. 海外上位勢のトレンドを軸にしつつ、日本勢の動画に有益な構成・工夫があれば必ず盛り込んでください。",
    "3. 英語のカード名は、末尾の「現行プールカード日英対応表」を優先して正確な公式日本語名に訳してください（表にないカードは自然な日本語訳＋英語併記）。",
    "4. referenceUrl は必ず提供されたリスト内の実在URLをそのまま使ってください（URLを創作しないこと）。",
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
    '      "sourceRegion": "海外上位勢 / 日本勢 / 海外・日本共通",',
    '      "keyCards": ["キーカード1", "キーカード2", "キーカード3"],',
    '      "whyStrong": "なぜ今強いか・注目されている理由（120文字以内）",',
    '      "howToPlay": "移行トリガーや組み方のコツ（120文字以内）",',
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
    console.log("AIレスポンスを取得できなかったため、今回はスキップします。");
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
