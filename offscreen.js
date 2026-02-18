const RECORDING_TIMESLICE_MS = 1000;
const AUDIO_BITS_PER_SECOND = 128000;
const BLOB_URL_FALLBACK_REVOKE_MS = 60 * 60 * 1000;

let mediaRecorder = null;
let recordedChunks = [];
let capturedStream = null;
let audioContext = null;
let audioSource = null;
let stopRequested = false;
let recordingTabId = null;

const activeBlobUrls = new Map();

function isRecording() {
  return mediaRecorder && mediaRecorder.state !== "inactive";
}

function postToSw(message) {
  chrome.runtime.sendMessage({ target: "sw", ...message }).catch(() => {});
}

function chooseMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm"];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return "";
}

async function startRecording({ streamId, tabId }) {
  if (isRecording()) throw new Error("Already recording");

  stopRequested = false;
  recordingTabId = tabId;
  recordedChunks = [];

  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  };

  capturedStream = await navigator.mediaDevices.getUserMedia(constraints);
  for (const track of capturedStream.getTracks()) {
    track.addEventListener(
      "ended",
      () => {
        stopRecording();
      },
      { once: true },
    );
  }

  audioContext = new AudioContext();
  audioSource = audioContext.createMediaStreamSource(capturedStream);
  audioSource.connect(audioContext.destination);
  await audioContext.resume().catch(() => {});

  const mimeType = chooseMimeType();
  const options = { audioBitsPerSecond: AUDIO_BITS_PER_SECOND };
  if (mimeType) options.mimeType = mimeType;

  mediaRecorder = new MediaRecorder(capturedStream, options);
  mediaRecorder.addEventListener("dataavailable", (e) => {
    if (!e.data || e.data.size === 0) return;
    recordedChunks.push(e.data);
  });
  mediaRecorder.addEventListener("error", (e) => {
    const message = e?.error?.message ?? "MediaRecorder error";
    postToSw({ type: "ERROR", where: "offscreen", message });
  });
  mediaRecorder.addEventListener("stop", () => {
    try {
      if (recordedChunks.length === 0) {
        postToSw({
          type: "ERROR",
          where: "offscreen",
          message: "No audio data captured",
        });
        return;
      }

      const blob = new Blob(recordedChunks, { type: mimeType || undefined });
      const blobUrl = URL.createObjectURL(blob);

      const fallbackTimerId = setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        activeBlobUrls.delete(blobUrl);
      }, BLOB_URL_FALLBACK_REVOKE_MS);

      activeBlobUrls.set(blobUrl, fallbackTimerId);

      postToSw({
        type: "REC_READY",
        tabId: recordingTabId ?? tabId,
        blobUrl,
        mimeType: blob.type || mimeType || "audio/webm",
        size: blob.size,
      });
    } finally {
      cleanupCapture();
      recordedChunks = [];
      mediaRecorder = null;
      stopRequested = false;
      recordingTabId = null;
    }
  });

  mediaRecorder.start(RECORDING_TIMESLICE_MS);
  postToSw({ type: "REC_STARTED", tabId });
}

function stopRecording() {
  if (!mediaRecorder) return;
  if (stopRequested) return;
  stopRequested = true;

  if (mediaRecorder.state === "inactive") return;
  try {
    mediaRecorder.stop();
  } catch (err) {
    postToSw({
      type: "ERROR",
      where: "offscreen",
      message: err?.message ?? String(err),
    });
  }
}

function cleanupCapture() {
  if (audioSource) {
    try {
      audioSource.disconnect();
    } catch {}
    audioSource = null;
  }

  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
  }

  if (capturedStream) {
    for (const track of capturedStream.getTracks()) track.stop();
    capturedStream = null;
  }
}

function revokeBlobUrl(blobUrl) {
  const timerId = activeBlobUrls.get(blobUrl);
  if (timerId) clearTimeout(timerId);
  activeBlobUrls.delete(blobUrl);
  try {
    URL.revokeObjectURL(blobUrl);
  } catch {}
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;

  (async () => {
    if (msg.type === "PING") {
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "STATUS") {
      sendResponse({
        ok: true,
        isRecording: isRecording(),
        tabId: recordingTabId,
        pendingBlobUrls: activeBlobUrls.size,
      });
      return;
    }

    if (msg.type === "START") {
      await startRecording({ streamId: msg.streamId, tabId: msg.tabId });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "STOP") {
      stopRecording();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "REVOKE") {
      revokeBlobUrl(msg.blobUrl);
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type" });
  })().catch((err) => {
    postToSw({
      type: "ERROR",
      where: "offscreen",
      message: err?.message ?? String(err),
    });
    sendResponse({ ok: false, error: err?.message ?? String(err) });
  });

  return true;
});

