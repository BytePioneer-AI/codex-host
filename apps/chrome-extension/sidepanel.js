const isZh = String(navigator.language || "")
  .toLowerCase()
  .startsWith("zh");

const COPY = isZh
  ? {
      share: "共享此页",
      unshare: "停止共享",
      unshareable: "当前页不可共享",
      stop: "断开",
      reload: "刷新界面",
      offlineTitle: "未连接到本机 CodexHost",
      offlineDesc: "请先在本机启动 CodexHost，然后点击重连即可直接在侧边栏对话并控制网页。",
      retry: "重新连接",
    }
  : {
      share: "Share tab",
      unshare: "Stop sharing",
      unshareable: "Cannot share",
      stop: "Stop",
      reload: "Reload",
      offlineTitle: "CodexHost is not connected",
      offlineDesc: "Start CodexHost on this computer, then reconnect to chat and share tabs here.",
      retry: "Reconnect",
    };

const statusDot = document.getElementById("statusDot");
const activeTabLabel = document.getElementById("activeTabLabel");
const shareToggleBtn = document.getElementById("shareToggleBtn");
const sharedDrawerBtn = document.getElementById("sharedDrawerBtn");
const sharedDrawer = document.getElementById("sharedDrawer");
const sharedList = document.getElementById("sharedList");
const reloadBtn = document.getElementById("reloadBtn");
const appFrame = document.getElementById("appFrame");
const offlineState = document.getElementById("offlineState");
const offlineTitle = document.getElementById("offlineTitle");
const offlineDesc = document.getElementById("offlineDesc");
const retryBtn = document.getElementById("retryBtn");

reloadBtn.title = COPY.reload;
offlineTitle.textContent = COPY.offlineTitle;
offlineDesc.textContent = COPY.offlineDesc;
retryBtn.textContent = COPY.retry;

let currentState = null;
let loadedUrl = null;

function sendMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      resolve(response || { ok: false, error: chrome.runtime.lastError?.message || "No response" });
    });
  });
}

function formatHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url || "CodexHost";
  }
}

function render(state) {
  currentState = state;
  statusDot.dataset.connected = state.connected ? "true" : "false";

  const active = state.activeTab;
  if (!active) {
    activeTabLabel.textContent = "CodexHost";
    shareToggleBtn.disabled = true;
    shareToggleBtn.dataset.shared = "false";
    shareToggleBtn.textContent = COPY.unshareable;
  } else {
    activeTabLabel.textContent = active.title || formatHost(active.url);
    shareToggleBtn.disabled = !active.shareable && !active.shared;
    shareToggleBtn.dataset.shared = active.shared ? "true" : "false";
    shareToggleBtn.textContent = active.shared
      ? COPY.unshare
      : active.shareable
        ? COPY.share
        : COPY.unshareable;
  }

  const tabs = Array.isArray(state.sharedTabs) ? state.sharedTabs : [];
  sharedDrawerBtn.hidden = tabs.length === 0;
  sharedDrawerBtn.textContent = String(tabs.length);
  if (tabs.length === 0) sharedDrawer.hidden = true;

  sharedList.innerHTML = "";
  for (const tab of tabs) {
    const li = document.createElement("li");
    li.className = "drawer-row";

    const title = document.createElement("span");
    title.className = "drawer-title";
    title.textContent = tab.title || tab.url || `Tab #${tab.tabId}`;
    title.addEventListener("click", async () => {
      await sendMessage({ type: "popup:focusTab", tabId: tab.tabId });
    });

    const stopBtn = document.createElement("button");
    stopBtn.className = "icon-btn";
    stopBtn.type = "button";
    stopBtn.textContent = COPY.stop;
    stopBtn.addEventListener("click", async () => {
      await sendMessage({ type: "popup:unshareTab", tabId: tab.tabId });
      await refresh();
    });

    li.append(title, stopBtn);
    sharedList.append(li);
  }

  if (state.connected && state.webAppUrl) {
    offlineState.hidden = true;
    appFrame.hidden = false;
    if (loadedUrl !== state.webAppUrl) {
      loadedUrl = state.webAppUrl;
      appFrame.src = state.webAppUrl;
    }
  } else {
    appFrame.hidden = true;
    offlineState.hidden = false;
    if (!state.connected) {
      loadedUrl = null;
      appFrame.removeAttribute("src");
    }
  }
}

async function refresh() {
  const res = await sendMessage({ type: "popup:getState" });
  if (res.ok) render(res);
}

shareToggleBtn.addEventListener("click", async () => {
  const active = currentState?.activeTab;
  if (!active || typeof active.tabId !== "number") return;
  shareToggleBtn.disabled = true;
  await sendMessage({
    type: active.shared ? "popup:unshareTab" : "popup:shareTab",
    tabId: active.tabId,
  });
  await refresh();
});

sharedDrawerBtn.addEventListener("click", () => {
  sharedDrawer.hidden = !sharedDrawer.hidden;
});

reloadBtn.addEventListener("click", () => {
  if (currentState?.webAppUrl) {
    loadedUrl = currentState.webAppUrl;
    appFrame.src = currentState.webAppUrl;
  } else {
    void sendMessage({ type: "popup:reconnect" }).then(refresh);
  }
});

retryBtn.addEventListener("click", async () => {
  retryBtn.disabled = true;
  await sendMessage({ type: "popup:reconnect" });
  retryBtn.disabled = false;
  await refresh();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "ui:stateChanged") {
    void refresh();
  }
});

void refresh();
