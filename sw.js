const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);

const RECORDING_BADGE_TEXT = "REC";
const BADGE_COLOR_RECORDING = "#d93025";

let isRecording = false;
const pendingDownloads = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setBadgeRecording(recording) {
  isRecording = recording;
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR_RECORDING });
  chrome.action.setBadgeText({ text: recording ? RECORDING_BADGE_TEXT : "" });
  chrome.action.setTitle({
    title: recording ? "Stop recording" : "Record tab audio",
  });
}

function getOffscreenContexts() {
  return new Promise((resolve, reject) => {
    chrome.runtime.getContexts(
      {
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [OFFSCREEN_URL],
      },
      (contexts) => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        resolve(contexts ?? []);
      },
    );
  });
}

async function hasOffscreenDocument() {
  const contexts = await getOffscreenContexts();
  return contexts.length > 0;
}

function createOffscreenDocument(reasons) {
  return new Promise((resolve, reject) => {
    chrome.offscreen.createDocument(
      {
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons,
        justification:
          "Record the current tab's audio via MediaRecorder and provide a blob URL for downloads.",
      },
      () => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        resolve();
      },
    );
  });
}

function closeOffscreenDocument() {
  return new Promise((resolve, reject) => {
    chrome.offscreen.closeDocument(() => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      resolve();
    });
  });
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  try {
    await createOffscreenDocument(["USER_MEDIA", "BLOBS", "AUDIO_PLAYBACK"]);
  } catch {
    await createOffscreenDocument(["USER_MEDIA", "BLOBS"]);
  }

  await waitForOffscreenReady();
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      resolve(response);
    });
  });
}

async function sendToOffscreen(message) {
  return await sendMessage({ target: "offscreen", ...message });
}

async function waitForOffscreenReady({ timeoutMs = 5000 } = {}) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    try {
      const res = await sendToOffscreen({ type: "PING" });
      if (res?.ok) return;
    } catch {}
    await sleep(50);
  }
  throw new Error("Offscreen document not responding");
}

async function getOffscreenStatus() {
  if (!(await hasOffscreenDocument())) return null;
  return await sendToOffscreen({ type: "STATUS" });
}

function getMediaStreamId(targetTabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      if (!streamId) return reject(new Error("Empty streamId"));
      resolve(streamId);
    });
  });
}

function startDownload({ blobUrl, mimeType }) {
  const ts = new Date()
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace("T", "-")
    .slice(0, 15);

  const extension = mimeType?.includes("webm") ? "webm" : "webm";
  const filename = `tab-audio-${ts}.${extension}`;

  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: blobUrl,
        filename,
        saveAs: true,
        conflictAction: "uniquify",
      },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        resolve(downloadId);
      },
    );
  });
}

async function maybeCloseOffscreenDocument() {
  if (isRecording) return;
  if (pendingDownloads.size > 0) return;
  if (!(await hasOffscreenDocument())) return;
  await closeOffscreenDocument();
}

chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (await hasOffscreenDocument()) {
      await waitForOffscreenReady({ timeoutMs: 750 }).catch(() => {});
    }

    const status = await getOffscreenStatus().catch(() => null);
    if (status?.isRecording) {
      setBadgeRecording(false);
      const res = await sendToOffscreen({ type: "STOP" });
      if (res?.ok === false) {
        throw new Error(res?.error ?? "Failed to stop recording");
      }
      return;
    }

    const tabId = tab?.id;
    if (typeof tabId !== "number") {
      throw new Error("No active tab to record");
    }

    const streamIdPromise = getMediaStreamId(tabId);
    const ensureOffscreenPromise = ensureOffscreenDocument();
    const [streamId] = await Promise.all([streamIdPromise, ensureOffscreenPromise]);

    const res = await sendToOffscreen({ type: "START", streamId, tabId });
    if (res?.ok === false) {
      throw new Error(res?.error ?? "Failed to start recording");
    }
    setBadgeRecording(true);
  } catch (err) {
    console.error("[sw] action click failed:", err);
    setBadgeRecording(false);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "sw") return;

  (async () => {
    if (msg.type === "REC_STARTED") {
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "REC_READY") {
      const { blobUrl, mimeType } = msg;
      if (typeof blobUrl !== "string" || blobUrl.length === 0) {
        throw new Error("REC_READY missing blobUrl");
      }

      setBadgeRecording(false);
      const downloadId = await startDownload({ blobUrl, mimeType });
      pendingDownloads.set(downloadId, blobUrl);
      sendResponse({ ok: true, downloadId });
      return;
    }

    if (msg.type === "ERROR") {
      console.error("[sw] offscreen error:", msg);
      setBadgeRecording(false);
      await maybeCloseOffscreenDocument().catch(() => {});
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type" });
  })().catch((err) => {
    console.error("[sw] message handler failed:", err);
    sendResponse({ ok: false, error: err?.message ?? String(err) });
  });

  return true;
});

chrome.downloads.onChanged.addListener((delta) => {
  const downloadId = delta?.id;
  if (typeof downloadId !== "number") return;
  if (!pendingDownloads.has(downloadId)) return;

  const state = delta?.state?.current;
  const hasError = typeof delta?.error?.current === "string";
  if (state !== "complete" && !hasError) return;

  const blobUrl = pendingDownloads.get(downloadId);
  pendingDownloads.delete(downloadId);

  sendToOffscreen({ type: "REVOKE", blobUrl }).catch(() => {});
  maybeCloseOffscreenDocument().catch(() => {});
});
