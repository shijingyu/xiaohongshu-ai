# 小红书洗稿工具 H5

一个零依赖的本地 H5 工具：输入小红书分享文案或链接，后端通过 XHS-Downloader 的 API 采集笔记正文和图片地址，再调用 OpenAI 生成洗稿后的文字与图片。

## 启动

1. 启动 XHS-Downloader 的 API 服务：

```bash
python main.py api
```

默认服务地址是 `http://127.0.0.1:5556`，并确认能访问 `http://127.0.0.1:5556/docs`。
2. 配置环境变量：

```bash
cp .env.example .env
```

3. 填写 `.env` 里的 `OPENAI_API_KEY`。默认大模型接口地址为 `https://openrouter.fans/v1`；如果 XHS-Downloader 需要登录态，也填写 `XHS_COOKIE`。
4. 启动本工具：

```bash
npm run dev
```

打开 `http://127.0.0.1:3000`。

## 接口说明

- `POST /api/extract`：从输入文本里解析 `xhslink.com` 或 `xiaohongshu.com` 链接，调用 `XHS_API_BASE + /xhs/detail`，返回正文和图片地址。
- `POST /api/rewrite-stream`：以 NDJSON 流式返回生成进度、洗稿文字和生成图片；图片使用 `/images/generations`，尽量保持与原图数量一致。

## 默认模型与提示词

- 文字模型：`gpt-4o-mini`
- 图片模型：`Qwen/Qwen-Image-Edit-2509`
- 文字提示词：`帮我完善语义，更符合小红书风格，只输出完善好的内容，其他字不要写：` + 原博文文字
- 图片提示词：`我上传的附图文案排版格式，生成与附图整体风格统一、图片数量一致，高质量的小红书笔记封面图`

如果你的 OpenAI 账号暂未开放默认图片模型，可以通过 `.env` 修改 `OPENAI_IMAGE_MODEL`。
