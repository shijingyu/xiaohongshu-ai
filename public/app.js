const state = {
  note: null,
  rewrittenText: "",
  rewrittenImages: []
};

const els = {
  form: document.querySelector("#extractForm"),
  shareInput: document.querySelector("#shareInput"),
  extractBtn: document.querySelector("#extractBtn"),
  clearBtn: document.querySelector("#clearBtn"),
  rewriteBtn: document.querySelector("#rewriteBtn"),
  copyBtn: document.querySelector("#copyBtn"),
  parsedUrl: document.querySelector("#parsedUrl"),
  resultGrid: document.querySelector("#resultGrid"),
  noteMeta: document.querySelector("#noteMeta"),
  originalText: document.querySelector("#originalText"),
  originalImages: document.querySelector("#originalImages"),
  rewrittenText: document.querySelector("#rewrittenText"),
  rewrittenImages: document.querySelector("#rewrittenImages"),
  runtimeStatus: document.querySelector("#runtimeStatus"),
  progressNumber: document.querySelector("#progressNumber"),
  progressBar: document.querySelector("#progressBar"),
  steps: document.querySelector("#steps"),
  toast: document.querySelector("#toast")
};

const stepLabels = {
  extract: "正在解析",
  text: "正在润色文字",
  image: "正在生成图片",
  done: "已完成"
};
const idleStepLabels = {
  extract: "等待解析",
  text: "等待文字生成",
  image: "等待图片生成",
  done: "等待完成"
};
const doneStepLabels = {
  extract: "解析完成",
  text: "文字完成",
  image: "图片完成",
  done: "已完成"
};
const stepState = {
  extract: "idle",
  text: "idle",
  image: "idle",
  done: "idle"
};

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  await extractNote();
});

els.clearBtn.addEventListener("click", () => {
  state.note = null;
  state.rewrittenText = "";
  state.rewrittenImages = [];
  els.shareInput.value = "";
  els.originalText.value = "";
  els.rewrittenText.value = "";
  renderNoteMeta(null);
  els.originalImages.innerHTML = "";
  els.rewrittenImages.innerHTML = "";
  els.resultGrid.hidden = true;
  els.parsedUrl.hidden = true;
  setStatus("就绪");
  setProgress(0);
  resetSteps();
});

els.rewriteBtn.addEventListener("click", async () => {
  await rewriteNote();
});

els.copyBtn.addEventListener("click", async () => {
  if (!state.rewrittenText) {
    return;
  }
  await navigator.clipboard.writeText(state.rewrittenText);
  showToast("文字已复制");
});

async function extractNote() {
  const input = els.shareInput.value.trim();
  if (!input) {
    showToast("请先粘贴小红书分享内容");
    return;
  }

  setBusy(els.extractBtn, true, "解析中...");
  setStatus("解析中");
  setProgress(8);
  resetSteps();
  setStep("extract");

  try {
    const response = await fetch("/api/extract", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input })
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "解析失败");
    }

    state.note = data.note;
    state.rewrittenText = "";
    state.rewrittenImages = [];
    els.parsedUrl.hidden = false;
    els.parsedUrl.textContent = data.note.url;
    els.resultGrid.hidden = false;
    els.originalText.value = data.note.text || "";
    els.rewrittenText.value = "";
    els.copyBtn.disabled = true;
    renderNoteMeta(data.note);
    renderImages(els.originalImages, data.note.images, { downloadable: false });
    renderImages(els.rewrittenImages, []);
    setProgress(28);
    setStep("extract", true);
    setStatus("已解析");
    showToast("原博文已加载");
  } catch (error) {
    setStatus("解析失败");
    setStep("extract");
    showToast(error.message);
  } finally {
    setBusy(els.extractBtn, false, "解析博文");
  }
}

async function rewriteNote() {
  if (!state.note) {
    showToast("请先解析博文");
    return;
  }

  const text = els.originalText.value.trim();
  if (!text) {
    showToast("原博文没有可生成的文字");
    return;
  }

  setBusy(els.rewriteBtn, true, "生成中...");
  els.copyBtn.disabled = true;
  els.rewrittenText.value = "";
  renderImages(els.rewrittenImages, []);
  setStatus("生成中");
  setProgress(34);
  stepState.extract = "done";
  setStep("text");

  try {
    const response = await fetch("/api/rewrite-stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        images: state.note.images
      })
    });

    if (!response.ok || !response.body) {
      throw new Error("生成请求失败");
    }

    await readNdjson(response, handleRewriteEvent);
  } catch (error) {
    setStatus("生成失败");
    showToast(error.message);
  } finally {
    setBusy(els.rewriteBtn, false, "洗稿");
  }
}

function handleRewriteEvent(event) {
  if (event.type === "status") {
    setStatus(event.message || "生成中");
    setProgress(event.progress || 40);
    setStep(event.step);
    return;
  }

  if (event.type === "text") {
    state.rewrittenText = event.text || "";
    els.rewrittenText.value = state.rewrittenText;
    els.copyBtn.disabled = !state.rewrittenText;
    setProgress(event.progress || 42);
    setStep("text", true);
    return;
  }

  if (event.type === "images") {
    state.rewrittenImages = Array.isArray(event.images) ? event.images : [];
    renderImages(els.rewrittenImages, state.rewrittenImages, { downloadable: true });
    setProgress(event.progress || 92);
    setStep("image", true);
    return;
  }

  if (event.type === "done") {
    state.rewrittenText = event.text || state.rewrittenText;
    state.rewrittenImages = Array.isArray(event.images) ? event.images : state.rewrittenImages;
    els.rewrittenText.value = state.rewrittenText;
    els.copyBtn.disabled = !state.rewrittenText;
    renderImages(els.rewrittenImages, state.rewrittenImages, { downloadable: true });
    setProgress(100);
    setStep("done", true);
    setStatus("已完成");
    if (Array.isArray(event.warnings) && event.warnings.length) {
      showToast(event.warnings.join(" "));
    } else {
      showToast("洗稿完成");
    }
    return;
  }

  if (event.type === "error") {
    throw new Error(event.message || "生成失败");
  }
}

async function readNdjson(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      onEvent(JSON.parse(trimmed));
    }
  }

  const tail = buffer.trim();
  if (tail) {
    onEvent(JSON.parse(tail));
  }
}

function renderImages(container, images, options = {}) {
  container.innerHTML = "";
  if (!images || images.length === 0) {
    const empty = document.createElement("div");
    empty.className = "image-card";
    const label = document.createElement("span");
    label.textContent = "暂无图片";
    empty.append(label);
    container.append(empty);
    return;
  }

  images.forEach((src, index) => {
    const card = document.createElement("figure");
    card.className = "image-card";

    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = `图片 ${index + 1}`;
    img.src = imageDisplayUrl(src);
    img.onerror = () => {
      card.classList.add("image-error");
      img.remove();
      const error = document.createElement("span");
      error.textContent = `图片 ${index + 1} 加载失败`;
      card.prepend(error);
    };
    card.append(img);

    if (options.downloadable) {
      const link = document.createElement("a");
      link.href = src;
      link.download = `xiaohongshu-rewrite-${index + 1}.png`;
      link.textContent = `下载图片 ${index + 1}`;
      card.append(link);
    } else {
      const label = document.createElement("span");
      label.textContent = `原图 ${index + 1}`;
      card.append(label);
    }

    container.append(card);
  });
}

function renderNoteMeta(note) {
  els.noteMeta.innerHTML = "";
  if (!note) {
    els.noteMeta.hidden = true;
    return;
  }

  const fields = [
    ["作者昵称", note.author],
    ["点赞数量", note.likeCount],
    ["收藏数量", note.favoriteCount],
    ["评论数量", note.commentCount],
    ["分享数量", note.shareCount],
    ["最后更新时间", note.updatedAt]
  ].filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "");

  if (fields.length === 0) {
    els.noteMeta.hidden = true;
    return;
  }

  for (const [label, value] of fields) {
    const item = document.createElement("div");
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = value;
    if (label === "最后更新时间") {
      item.classList.add("wide");
    }
    item.append(term, detail);
    els.noteMeta.append(item);
  }

  els.noteMeta.hidden = false;
}

function imageDisplayUrl(src) {
  if (!src || /^(data:|blob:|\/)/i.test(src)) {
    return src;
  }
  if (/^https?:\/\//i.test(src)) {
    return `/api/image?url=${encodeURIComponent(src)}`;
  }
  return src;
}

function setBusy(button, busy, text) {
  button.disabled = busy;
  button.querySelector("span") ? (button.querySelector("span").textContent = text) : (button.textContent = text);
}

function setStatus(text) {
  els.runtimeStatus.textContent = text;
}

function setProgress(value) {
  const progress = Math.max(0, Math.min(100, Number(value) || 0));
  els.progressNumber.textContent = `${Math.round(progress)}%`;
  els.progressBar.style.width = `${progress}%`;
}

function setStep(activeStep, done = false) {
  if (!activeStep) {
    resetSteps();
    return;
  }

  stepState[activeStep] = done ? "done" : "active";
  paintSteps();
}

function resetSteps() {
  Object.keys(stepState).forEach((step) => {
    stepState[step] = "idle";
  });
  paintSteps();
}

function paintSteps() {
  for (const item of els.steps.querySelectorAll("li")) {
    item.classList.remove("active", "done");
    const step = item.dataset.step;
    const status = stepState[step] || "idle";
    if (status === "done") {
      item.classList.add("done");
      item.textContent = doneStepLabels[step];
    } else if (status === "active") {
      item.classList.add("active");
      item.textContent = stepLabels[step];
    } else {
      item.textContent = idleStepLabels[step];
    }
  }
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => {
    els.toast.hidden = true;
  }, 3200);
}
