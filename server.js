const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

loadEnvFile(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC_DIR = path.join(__dirname, "public");
const XHS_API_BASE = stripTrailingSlash(process.env.XHS_API_BASE || "http://127.0.0.1:5556");
const XHS_COOKIE = process.env.XHS_COOKIE || "";
const XHS_PROXY = process.env.XHS_PROXY || "";
const OPENAI_BASE_URL = stripTrailingSlash(process.env.OPENAI_BASE_URL || "https://openrouter.fans/v1");
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_TEXT_MODEL = process.env.OPENAI_TEXT_MODEL || "gpt-4o-mini";
const OPENAI_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "Qwen/Qwen-Image-Edit-2509";
const OPENAI_IMAGE_SIZE = process.env.OPENAI_IMAGE_SIZE || "1024x1536";
const OPENAI_IMAGE_QUALITY = process.env.OPENAI_IMAGE_QUALITY || "high";
const OPENAI_IMAGE_LIMIT = Math.max(1, Math.min(Number(process.env.OPENAI_IMAGE_LIMIT || 16), 16));
const OPENAI_IMAGE_BATCH_SIZE = Math.max(1, Math.min(Number(process.env.OPENAI_IMAGE_BATCH_SIZE || 10), 10));
const OPENAI_IMAGE_INPUT_FIDELITY = process.env.OPENAI_IMAGE_INPUT_FIDELITY || "high";

const TEXT_PROMPT_PREFIX = "帮我完善语义，更符合小红书风格，只输出完善好的内容，其他字不要写：";
const IMAGE_PROMPT = "我上传的附图文案排版格式，生成与附图整体风格统一、图片数量一致，高质量的小红书笔记封面图";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon"
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "POST" && url.pathname === "/api/extract") {
      await handleExtract(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/rewrite-stream") {
      await handleRewriteStream(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/image") {
      await handleImageProxy(url, res);
      return;
    }

    if (req.method === "GET") {
      await serveStatic(url.pathname, res);
      return;
    }

    sendJson(res, 405, { ok: false, error: "Method not allowed" });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: toClientError(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Xiaohongshu AI rewriter running at http://${HOST}:${PORT}`);
});

async function handleExtract(req, res) {
  const body = await readJsonBody(req);
  const rawInput = String(body.input || body.url || "");
  const url = extractXhsUrl(rawInput);

  if (!url) {
    sendJson(res, 400, {
      ok: false,
      error: "没有从输入内容里解析到小红书链接，请确认包含 xhslink.com 或 xiaohongshu.com 地址。"
    });
    return;
  }

  const upstreamBody = compactObject({
    url,
    download: false,
    cookie: XHS_COOKIE || undefined,
    proxy: XHS_PROXY || undefined
  });

  const upstream = await fetch(`${XHS_API_BASE}/xhs/detail`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(upstreamBody),
    signal: AbortSignal.timeout(90_000)
  });
  const payload = await readJsonResponse(upstream, "XHS-Downloader");
  const note = normalizeXhsNote(payload, url, rawInput);

  if (!note.text && note.images.length === 0) {
    sendJson(res, 502, {
      ok: false,
      error: "XHS-Downloader 返回了数据，但没有识别到正文或图片地址。",
      raw: payload
    });
    return;
  }

  sendJson(res, 200, { ok: true, note, raw: payload });
}

async function handleRewriteStream(req, res) {
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });

  const send = (event) => {
    res.write(`${JSON.stringify(event)}\n`);
  };

  try {
    const body = await readJsonBody(req);
    const text = String(body.text || "").trim();
    const images = uniqueStrings(Array.isArray(body.images) ? body.images : []).slice(0, OPENAI_IMAGE_LIMIT);
    const warnings = [];

    if (!OPENAI_API_KEY) {
      throw new Error("服务端还没有设置 OPENAI_API_KEY。");
    }

    if (!text) {
      throw new Error("没有可洗稿的原文内容。");
    }

    if (Array.isArray(body.images) && body.images.length > OPENAI_IMAGE_LIMIT) {
      warnings.push(`原图超过 ${OPENAI_IMAGE_LIMIT} 张，本次只处理前 ${OPENAI_IMAGE_LIMIT} 张。`);
    }

    send({ type: "status", step: "text", progress: 12, message: "正在润色文字..." });
    const rewrittenText = await rewriteText(text);
    send({ type: "text", progress: 42, text: rewrittenText });

    let rewrittenImages = [];
    if (images.length > 0) {
      send({
        type: "status",
        step: "image",
        progress: 52,
        message: `正在生成 ${images.length} 张图片...`
      });
      try {
        rewrittenImages = await rewriteImages(images, ({ completed, total }) => {
          send({
            type: "status",
            step: "image",
            progress: 52 + Math.round((completed / total) * 34),
            message: `已生成 ${completed}/${total} 张图片...`
          });
        });
      } catch (error) {
        warnings.push(`图片生成失败：${toClientError(error)}`);
        rewrittenImages = [];
      }
      send({ type: "images", progress: 92, images: rewrittenImages });
    } else {
      warnings.push("原笔记没有图片地址，因此没有生成图片。");
      send({ type: "images", progress: 92, images: [] });
    }

    send({
      type: "done",
      progress: 100,
      text: rewrittenText,
      images: rewrittenImages,
      warnings
    });
  } catch (error) {
    send({ type: "error", message: toClientError(error) });
  } finally {
    res.end();
  }
}

async function handleImageProxy(url, res) {
  const imageUrl = String(url.searchParams.get("url") || "");
  if (!imageUrl) {
    sendJson(res, 400, { ok: false, error: "缺少图片地址。" });
    return;
  }

  let parsed;
  try {
    parsed = new URL(imageUrl);
  } catch {
    sendJson(res, 400, { ok: false, error: "图片地址格式不正确。" });
    return;
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    sendJson(res, 400, { ok: false, error: "只支持 HTTP/HTTPS 图片地址。" });
    return;
  }

  const upstream = await fetch(parsed.href, {
    headers: {
      accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      referer: "https://www.xiaohongshu.com/",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    },
    signal: AbortSignal.timeout(45_000)
  });

  if (!upstream.ok) {
    sendJson(res, upstream.status, {
      ok: false,
      error: `图片加载失败：HTTP ${upstream.status}`
    });
    return;
  }

  const contentType = upstream.headers.get("content-type") || "image/jpeg";
  const contentLength = upstream.headers.get("content-length");
  const headers = {
    "content-type": contentType,
    "cache-control": "public, max-age=86400",
    "access-control-allow-origin": "*"
  };
  if (contentLength) {
    headers["content-length"] = contentLength;
  }

  res.writeHead(200, headers);
  const buffer = Buffer.from(await upstream.arrayBuffer());
  res.end(buffer);
}

async function rewriteText(text) {
  const response = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: openAIHeaders(),
    body: JSON.stringify({
      model: OPENAI_TEXT_MODEL,
      messages: [
        {
          role: "user",
          content: `${TEXT_PROMPT_PREFIX}${text}`
        }
      ]
    }),
    signal: AbortSignal.timeout(120_000)
  });
  const payload = await readJsonResponse(response, "OpenAI 文本接口");
  const output = extractOpenAIText(payload);

  if (!output) {
    throw new Error("OpenAI 文本接口没有返回可用内容。");
  }

  return output.trim();
}

async function rewriteImages(imageUrls, onProgress) {
  const output = [];
  for (let index = 0; index < imageUrls.length; index += OPENAI_IMAGE_BATCH_SIZE) {
    const count = Math.min(OPENAI_IMAGE_BATCH_SIZE, imageUrls.length - index);
    const batchImages = await createImageBatch(imageUrls, count);
    output.push(...batchImages);
    if (onProgress) {
      onProgress({ completed: Math.min(output.length, imageUrls.length), total: imageUrls.length });
    }
  }

  if (output.length === 0) {
    throw new Error("OpenAI 图片接口没有返回可用图片。");
  }

  return output.slice(0, imageUrls.length);
}

async function createImageBatch(referenceImages, count) {
  const images = [];
  const references = referenceImages.slice(0, 3);

  for (let index = 0; index < count; index += 1) {
    images.push(...(await createImageOnce(references)));
  }

  return images;
}

async function createImageOnce(referenceImages) {
  const preparedImages = [];
  for (const imageUrl of referenceImages.slice(0, 3)) {
    preparedImages.push(await imageToDataUrl(imageUrl));
  }

  const response = await fetch(`${OPENAI_BASE_URL}/images/generations`, {
    method: "POST",
    headers: openAIHeaders(),
    body: JSON.stringify(imageGenerationBody(preparedImages)),
    signal: AbortSignal.timeout(300_000)
  });
  let payload;
  try {
    payload = await readJsonResponse(response, "OpenAI 图片接口");
  } catch (error) {
    throw new Error(`图片模型 ${OPENAI_IMAGE_MODEL} 调用失败：${toClientError(error)}`);
  }
  const data = Array.isArray(payload.images) ? payload.images : Array.isArray(payload.data) ? payload.data : [];
  const images = data
    .map((item) => {
      if (item && typeof item.b64_json === "string") {
        return `data:image/png;base64,${item.b64_json}`;
      }
      if (item && typeof item.url === "string") {
        return item.url;
      }
      return "";
    })
    .filter(Boolean);

  if (images.length === 0) {
    throw new Error(`图片模型 ${OPENAI_IMAGE_MODEL} 没有返回可用图片。`);
  }

  return images;
}

function imageGenerationBody(referenceImages) {
  const body = {
    model: OPENAI_IMAGE_MODEL,
    prompt: IMAGE_PROMPT,
    batch_size: 1,
    image_size: OPENAI_IMAGE_SIZE,
    num_inference_steps: Number(process.env.OPENAI_IMAGE_STEPS || 30),
    guidance_scale: Number(process.env.OPENAI_IMAGE_GUIDANCE_SCALE || 7.5)
  };

  referenceImages.slice(0, 3).forEach((imageUrl, index) => {
    body[index === 0 ? "image" : `image${index + 1}`] = imageUrl;
  });

  return body;
}

async function imageToDataUrl(imageUrl) {
  if (/^data:/i.test(imageUrl)) {
    return imageUrl;
  }

  const response = await fetch(imageUrl, {
    headers: {
      accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      referer: "https://www.xiaohongshu.com/",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    },
    signal: AbortSignal.timeout(45_000)
  });

  if (!response.ok) {
    throw new Error(`参考图片下载失败：HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") || "image/jpeg";
  const buffer = Buffer.from(await response.arrayBuffer());
  return `data:${contentType};base64,${buffer.toString("base64")}`;
}

function extractOpenAIText(payload) {
  const choiceText = payload.choices?.[0]?.message?.content;
  if (typeof choiceText === "string") {
    return choiceText;
  }

  if (typeof payload.output_text === "string") {
    return payload.output_text;
  }

  if (!Array.isArray(payload.output)) {
    return "";
  }

  const parts = [];
  for (const item of payload.output) {
    if (!Array.isArray(item.content)) {
      continue;
    }
    for (const content of item.content) {
      if (typeof content.text === "string") {
        parts.push(content.text);
      } else if (typeof content.output_text === "string") {
        parts.push(content.output_text);
      }
    }
  }
  return parts.join("\n").trim();
}

function normalizeXhsNote(payload, url, rawInput) {
  const source = unwrapData(payload);
  const title = stringify(
    pickFirst(source, ["作品标题", "标题", "title", "note_title", "display_title"])
  );
  const description = stringify(
    pickFirst(source, ["作品描述", "描述", "desc", "description", "note_desc", "content"])
  );
  const author = stringify(pickFirst(source, ["作者昵称", "作者", "昵称", "nickname", "user_name"]));
  const type = stringify(pickFirst(source, ["作品类型", "类型", "type"]));
  const favoriteCount = stringify(pickFirst(source, ["收藏数量", "收藏数", "favorite_count", "collect_count"]));
  const commentCount = stringify(pickFirst(source, ["评论数量", "评论数", "comment_count"]));
  const shareCount = stringify(pickFirst(source, ["分享数量", "分享数", "share_count"]));
  const likeCount = stringify(pickFirst(source, ["点赞数量", "点赞数", "like_count"]));
  const updatedAt = stringify(pickFirst(source, ["最后更新时间", "更新时间", "last_update_time", "updated_at"]));
  const images = uniqueStrings([
    ...extractUrls(pickFirst(source, ["下载地址", "图片地址", "图集地址", "images", "image_urls"])),
    ...extractUrls(deepPick(source, ["下载地址", "图片地址", "图集地址", "images", "image_urls"]))
  ]);
  const text = [title, description].filter(Boolean).join("\n\n");

  return {
    url,
    rawInput,
    title,
    description,
    author,
    type,
    favoriteCount,
    commentCount,
    shareCount,
    likeCount,
    updatedAt,
    text,
    images
  };
}

function unwrapData(payload) {
  if (payload && payload.data && payload.data.data && typeof payload.data.data === "object") {
    return payload.data.data;
  }
  if (payload && payload.data && typeof payload.data === "object") {
    return payload.data;
  }
  return payload && typeof payload === "object" ? payload : {};
}

function pickFirst(source, keys) {
  if (!source || typeof source !== "object") {
    return undefined;
  }
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] != null) {
      return source[key];
    }
  }
  return undefined;
}

function deepPick(value, keys, depth = 0) {
  if (!value || typeof value !== "object" || depth > 4) {
    return [];
  }

  const found = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      found.push(...deepPick(item, keys, depth + 1));
    }
    return found;
  }

  for (const [key, item] of Object.entries(value)) {
    if (keys.includes(key)) {
      found.push(item);
    }
    if (item && typeof item === "object") {
      found.push(...deepPick(item, keys, depth + 1));
    }
  }
  return found;
}

function extractUrls(value) {
  const urls = [];

  if (Array.isArray(value)) {
    for (const item of value) {
      urls.push(...extractUrls(item));
    }
    return urls;
  }

  if (value && typeof value === "object") {
    for (const key of ["url", "image_url", "href", "download_url", "origin", "src"]) {
      if (typeof value[key] === "string") {
        urls.push(value[key]);
      }
    }
    return urls;
  }

  if (typeof value !== "string") {
    return urls;
  }

  const matches = value.match(/https?:\/\/[^\s"'<>，。；！？、]+/gi) || [];
  for (const match of matches) {
    urls.push(cleanUrl(match));
  }

  return urls;
}

function extractXhsUrl(input) {
  const text = String(input || "");
  const match = text.match(/(?:https?:\/\/)?(?:www\.)?(?:xhslink\.com|xiaohongshu\.com)\/[^\s"'<>，。；！？、]+/i);
  if (!match) {
    return "";
  }
  const url = cleanUrl(match[0]);
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

function cleanUrl(url) {
  return String(url)
    .trim()
    .replace(/&amp;/g, "&")
    .replace(/[),.，。；;！!？?]+$/g, "");
}

function stringify(value) {
  if (value == null) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.map(stringify).filter(Boolean).join(" ");
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value).trim();
}

function uniqueStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const clean = cleanUrl(value);
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      throw new Error("请求内容太大。");
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("请求 JSON 格式不正确。");
  }
}

async function readJsonResponse(response, label) {
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }

  if (!response.ok) {
    const message =
      payload.error?.message ||
      payload.message ||
      payload.detail ||
      payload.raw ||
      `${label} 请求失败：HTTP ${response.status}`;
    throw new Error(message);
  }

  return payload;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

async function serveStatic(pathname, res) {
  const safePath = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME_TYPES[ext] || "application/octet-stream",
    "cache-control": "no-cache"
  });
  fs.createReadStream(filePath).pipe(res);
}

function openAIHeaders() {
  return compactObject({
    "content-type": "application/json",
    authorization: `Bearer ${OPENAI_API_KEY}`,
    "http-referer": safeHeaderValue(process.env.OPENAI_HTTP_REFERER),
    "x-title": safeHeaderValue(process.env.OPENAI_APP_TITLE),
    "openai-organization": process.env.OPENAI_ORG || undefined,
    "openai-project": process.env.OPENAI_PROJECT || undefined
  });
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== ""));
}

function safeHeaderValue(value) {
  if (!value) {
    return undefined;
  }

  const text = String(value);
  return /^[\x00-\xff]*$/.test(text) ? text : encodeURIComponent(text);
}

function stripTrailingSlash(value) {
  return String(value).replace(/\/+$/, "");
}

function toClientError(error) {
  const message = String(error && error.message ? error.message : error);
  return (OPENAI_API_KEY ? message.replace(OPENAI_API_KEY, "[OPENAI_API_KEY]") : message).slice(0, 1000);
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const index = trimmed.indexOf("=");
    if (index === -1) {
      continue;
    }

    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) {
      continue;
    }

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
  }
}
