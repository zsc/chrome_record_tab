我会先把你给的文档里“录制/截取”的两条官方路径（`getDisplayMedia()` vs `chrome.tabCapture` + offscreen）拆开讲清楚各自的能力边界与限制；然后基于“纯音频录制、后台可持续、符合 MV3”给出一个可落地的实现机制；最后输出一份可直接交给 gemini-cli / codex 生成代码的 **SPEC.md**。

---

## 机制详解：为什么用 tabCapture + Offscreen 来录音

你给的页面其实给了两条路：

1. **Web 平台的 Screen Capture API：**`navigator.mediaDevices.getDisplayMedia()`（会弹出“选择要共享的标签页/窗口/屏幕”的系统对话框） ([Chrome for Developers][1])
2. **扩展专用的 Tab Capture API：**`chrome.tabCapture`（可在用户触发扩展后，直接捕获当前标签页媒体流） ([Chrome for Developers][1])

### A. 为什么不直接用 getDisplayMedia 做“纯音频录制”

`getDisplayMedia()` 适合“屏幕录制/共享”场景，但它有一个关键点：**它要求必须有视频轨**。MDN 明确说明：如果把 `video: false`，调用会直接 reject（`TypeError`）。所以它不适合“只录音频、完全不要视频轨”的纯音频录制目标。 ([MDN Web Docs][2])

当然也可以 `getDisplayMedia({audio:true, video:true})` 然后只用音轨、忽略视频轨（这是折中方案），并且它会一直显示共享提示 UI，这更偏“屏幕共享录制”，而不是“标签页音频录制工具”。 ([Chrome for Developers][1])

### B. 为什么用 chrome.tabCapture

`chrome.tabCapture` 的定位就是：**获得“当前标签页”的 MediaStream（含音频/视频）**，并且它**只能在用户调用扩展之后**使用（比如点击扩展 action 按钮），这符合浏览器对录制类能力的安全约束。 ([Chrome for Developers][3])

并且它有一个你做录音扩展非常需要的特性：

* **跨页面导航保持捕获**：在同一 tab 内导航不会自动断流；流会在 tab 关闭或你主动关闭 MediaStream 时停止。 ([Chrome for Developers][3])

### C. 为什么必须用 Offscreen Document（MV3 背景录音的关键）

Manifest V3 的 background 是 **Service Worker**，它没有 DOM，也容易被系统回收；而录音需要：

* `AudioContext`（为了保持声音继续播放给用户）
* `MediaRecorder`（编码录制）
* `URL.createObjectURL()`（生成可下载的 blob URL）

这些都需要 DOM/Window 环境，所以 Chrome 提供了 **Offscreen API**：允许扩展创建一个不可见的页面运行 DOM 能力。 ([Chrome for Developers][4])

同时注意一个非常重要的限制：

* **Offscreen document 只能用 `chrome.runtime` 相关扩展 API（主要用于消息）**，像 `chrome.downloads` 这种必须在 service worker（或普通扩展页面）里做。 ([Chrome for Developers][4])

### D. 录音时“标签页声音会消失”的坑，以及怎么解决

Chrome 文档明确写了：当你拿到 tab 的 MediaStream 后，这个 tab 的音频可能不会再播放给用户（类似屏幕共享里设置了抑制本地播放的效果）。解决方案是把捕获到的音频用 `AudioContext` 接回默认输出：

```js
const output = new AudioContext();
const source = output.createMediaStreamSource(stream);
source.connect(output.destination);
```

([Chrome for Developers][3])

### E. 录完怎么保存文件：为什么要“Offscreen 生成 blob URL → SW 触发下载”

在 MV3 的 service worker 里，**`URL.createObjectURL()` 在 Service Worker 环境不可用**（MDN 也明确提示“Service Workers 中不可用”）。 ([MDN Web Docs][5])

业内常用的 workaround 是：

1. Offscreen document 用 DOM API 把录音 Blob 转成 blob URL
2. 把 blob URL（字符串，很小）发给 service worker
3. service worker 用 `chrome.downloads.download({ url: blobUrl })` 触发下载
   这个思路在实践和讨论中被反复采用（比如 StackOverflow 上也明确给出“Offscreen 创建 blob URL → 传给 SW → downloads.download”的 workaround）。 ([Stack Overflow][6])

---

## SPEC.md（给 gemini-cli / codex 的实现规格）

> 下面是一份可直接复制为 `SPEC.md` 的 Markdown。它把目标、架构、权限、消息协议、关键代码骨架、边界情况、测试验收都写清楚，适合丢给 codex / gemini-cli 生成完整工程。

````md
# SPEC: Chrome Extension — Tab Audio Recorder (MV3 + Offscreen)

## 0. 一句话概述
一个 Manifest V3 Chrome 扩展：点击扩展图标即可开始/停止录制“当前标签页音频”，录制完成后自动下载为音频文件（WebM/Opus）。

---

## 1. 目标与非目标

### 1.1 目标（Goals）
- 录制当前激活标签页（active tab）的音频（包含网页播放器/会议/视频通话的“对方声音”等 tab 输出）。
- 录音可在同一 tab 内导航后继续（不因页面跳转而自动中断）。
- 后台持续录音（不依赖 popup 常驻）。
- 停止录音后自动触发下载保存文件到本地（使用 `chrome.downloads`）。
- 录音过程中保持用户仍能听到标签页音频（避免“捕获后静音”的问题）。

### 1.2 非目标（Non-goals）
- 不支持静默/自动在无用户手势下开始录制。
- 不支持跨多个标签页同时录音（一期仅单录）。
- 不实现云端上传、转写、剪辑等功能（可留扩展点）。

---

## 2. 运行环境与约束

### 2.1 Chrome 版本
- 最低 Chrome 116（需要：Service Worker 获取 streamId 并在 offscreen 中消费的现代流程）。
- 使用 Manifest V3。

### 2.2 API 约束（务必遵守）
- `chrome.tabCapture` 只能在用户触发扩展后使用（action 点击属于用户手势）。
- Offscreen Document 只支持 `chrome.runtime` 扩展 API（其他扩展 API 放在 Service Worker）。
- MV3 Service Worker 不支持 `URL.createObjectURL()`，因此需要在 Offscreen 中创建 blob URL。

---

## 3. 用户体验（UX）

### 3.1 交互方式（最小可用）
- 点击扩展工具栏图标（action）：
  - 若当前未录音：开始录音，图标 badge 显示 `REC`
  - 若当前正在录音：停止录音，自动下载文件

### 3.2 可选增强（可实现，但不是必须）
- `popup.html` 显示录音状态、时长、开始/停止按钮。
- 支持快捷键（commands）开始/停止。

---

## 4. 架构设计

### 4.1 组件拆分
1) `service_worker`（sw.js）
- 负责：响应用户点击、申请 tabCapture streamId、创建/关闭 offscreen、触发下载、维护状态（recording/not recording）。
- 负责与 offscreen 的消息路由。

2) `offscreen document`（offscreen.html + offscreen.js）
- 负责：用 `getUserMedia` 消费 streamId 得到 MediaStream
- 负责：AudioContext 回放（保持用户能听到）
- 负责：MediaRecorder 编码录音并在 stop 后创建 Blob + blob URL
- 负责：把 blob URL 回传给 SW，等待 SW 通知后 revoke

---

## 5. 文件结构（Deliverables）

extension/
  ├─ manifest.json
  ├─ sw.js
  ├─ offscreen.html
  ├─ offscreen.js
  ├─ (optional) popup.html
  ├─ (optional) popup.js
  └─ icons/
      ├─ icon16.png
      ├─ icon32.png
      ├─ icon48.png
      └─ icon128.png

---

## 6. manifest.json 规格

### 6.1 必需字段
- `manifest_version: 3`
- `background.service_worker: "sw.js"`
- `action`：设置标题/图标（可选 popup）
- `permissions` 至少包含：
  - `tabCapture`
  - `offscreen`
  - `downloads`
  - `activeTab`

### 6.2 minimum_chrome_version
- 设置为 `"116"`

### 6.3 示例 manifest（可直接用）
```json
{
  "manifest_version": 3,
  "name": "Tab Audio Recorder",
  "version": "0.1.0",
  "minimum_chrome_version": "116",
  "action": {
    "default_title": "Record tab audio"
  },
  "background": {
    "service_worker": "sw.js",
    "type": "module"
  },
  "permissions": [
    "activeTab",
    "tabCapture",
    "offscreen",
    "downloads"
  ],
  "icons": {
    "16": "icons/icon16.png",
    "32": "icons/icon32.png",
    "48": "icons/icon48.png",
    "128": "icons/icon128.png"
  }
}
````

---

## 7. Offscreen Document 创建策略

### 7.1 创建参数

* `url`: "offscreen.html"（必须是扩展包内静态 HTML）
* `reasons`: 同时包含：

  * `USER_MEDIA`（需要 getUserMedia 消费 tab capture stream）
  * `BLOBS`（需要 URL.createObjectURL 生成 blob URL）
* `justification`: 说明 “Record tab audio via MediaRecorder and produce blob URL for downloads”.

### 7.2 保证单实例

* 安装扩展只能同时存在一个 offscreen document。
* SW 在每次 start 前用 `chrome.runtime.getContexts({ contextTypes:['OFFSCREEN_DOCUMENT'], documentUrls:[offscreenUrl] })` 判断是否已存在。

---

## 8. 关键流程（Sequence）

### 8.1 Start Recording

1. 用户点击 action 图标

2. SW：

   * 获取当前 tabId（来自 action.onClicked 的 tab 参数）
   * 确保 offscreen 存在
   * 调用 `chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })` 获取 `streamId`
   * `chrome.runtime.sendMessage({ target:'offscreen', type:'START', streamId, tabId })`
   * 更新 badge：`REC`

3. Offscreen：

   * 收到 START
   * `navigator.mediaDevices.getUserMedia({ audio:{ mandatory:{ chromeMediaSource:'tab', chromeMediaSourceId: streamId } } })`
   * 创建 `AudioContext` 把捕获音频接到 `destination`（保持用户可听）
   * 创建 `MediaRecorder(stream, options)`，开始录制（可用 timeslice=1000ms）
   * 收集 `dataavailable` chunk 到数组
   * 回传 `REC_STARTED`

### 8.2 Stop Recording

1. 用户再次点击 action 图标

2. SW：发 `STOP` 给 offscreen

3. Offscreen：

   * `mediaRecorder.stop()`
   * onstop：`const blob = new Blob(chunks, {type:mimeType})`
   * `const blobUrl = URL.createObjectURL(blob)`
   * `chrome.runtime.sendMessage({ target:'sw', type:'REC_READY', tabId, blobUrl, mimeType, size })`
   * 注意：不要立刻 revoke；等 SW 下载完成后再 revoke

4. SW：

   * 收到 `REC_READY`
   * 生成文件名：`tab-audio-YYYYMMDD-HHMMSS.webm`（根据 mimeType 后缀）
   * 调用 `chrome.downloads.download({ url: blobUrl, filename, saveAs: true })`
   * 监听 `chrome.downloads.onChanged`，当 download complete：

     * `chrome.runtime.sendMessage({ target:'offscreen', type:'REVOKE', blobUrl })`
     * `chrome.offscreen.closeDocument()`（可选：仅当不再录音时关闭）
   * 清理 badge

---

## 9. 消息协议（Message Contract）

所有消息统一结构：

```ts
type Msg =
  | { target: 'offscreen', type: 'START', tabId: number, streamId: string }
  | { target: 'offscreen', type: 'STOP' }
  | { target: 'offscreen', type: 'REVOKE', blobUrl: string }
  | { target: 'sw', type: 'REC_STARTED', tabId: number }
  | { target: 'sw', type: 'REC_READY', tabId: number, blobUrl: string, mimeType: string, size: number }
  | { target: 'sw', type: 'ERROR', where: 'sw'|'offscreen', message: string };
```

---

## 10. MediaRecorder 选型细节（必须）

### 10.1 MIME type 选择策略

在 offscreen 里按优先级选择：

1. `audio/webm;codecs=opus`
2. `audio/webm`
3. 让浏览器默认（不传 mimeType）

使用 `MediaRecorder.isTypeSupported()` 进行探测。

### 10.2 录制参数

* timeslice: 1000ms（每秒一个 chunk，降低长时间录制的内存峰值）
* 可选：`audioBitsPerSecond`（例如 128000）

---

## 11. 错误处理与边界情况

### 11.1 tabCapture 失败

* 常见原因：未获得 activeTab、用户未触发扩展、tab 不允许捕获（比如某些内置页面）。
* SW 捕获异常后发 badge 清理，并给用户一个可见提示（最小可用：console + badge 清空）。

### 11.2 音频轨结束

* 如果 tab 关闭或媒体轨 ended：

  * offscreen 触发 stop 流程并回传 `REC_READY`（若已有数据）
  * SW 清理状态

### 11.3 blobUrl 生命周期

* SW 触发下载之前，offscreen 不得 revoke
* 下载完成后才 revoke
* 若下载中断或失败，也应 revoke 并提示

---

## 12. 安全与合规（必须写在 README 或描述里）

* 录音必须由用户明确触发（action 点击）。
* 不记录与上传任何数据到服务器（一期）。
* 明确告知录音来源：当前标签页音频。

---

## 13. 测试用例（Manual QA Checklist）

1. 打开一个播放音频的网站（YouTube/播客/会议）
2. 点击扩展图标开始录音

   * badge 显示 `REC`
   * 用户仍能听到声音（没有变成静音）
3. 在同一 tab 内导航到另一个页面，继续播放声音

   * 录音不中断
4. 再次点击扩展图标停止

   * 弹出保存/下载
   * 文件可播放，时长合理
5. 录音中关闭 tab

   * 自动停止并尝试保存（或至少正确清理状态）
6. 在 `chrome://extensions` 内查看 service worker 日志无报错

---

## 14. 验收标准（Acceptance Criteria）

* 点击 action 可稳定开始/停止录音
* 停止后稳定生成可播放音频文件并下载
* 录音期间用户可持续听到 tab 音频
* 不依赖 popup 常驻
* 不使用任何非必要权限（至少：activeTab/tabCapture/offscreen/downloads）

```

---

## 参考依据（你给的能力 + 关键 API 文档）
- Chrome Extensions “录音和屏幕截图 / tabCapture + offscreen 示例（含后台录制思路）”。 :contentReference[oaicite:11]{index=11}  
- `chrome.tabCapture`：只能在用户触发扩展后使用；以及“捕获后音频可能不再播放、需 AudioContext 接回输出”。 :contentReference[oaicite:12]{index=12}  
- `chrome.offscreen`：Offscreen 的目的、只允许 runtime API、只能单实例、reasons 枚举（含 `USER_MEDIA` / `DISPLAY_MEDIA` / `BLOBS`）。 :contentReference[oaicite:13]{index=13}  
- MDN `getDisplayMedia()`：`video:false` 会失败（因此不适合“纯音频”）。 :contentReference[oaicite:14]{index=14}  
- MDN `URL.createObjectURL()`：在 Service Worker 中不可用。 :contentReference[oaicite:15]{index=15}  
- “MV3 下载 Blob 的通用 workaround：Offscreen 创建 blob URL → 交给 SW downloads.download”。 :contentReference[oaicite:16]{index=16}  

希望录的是“标签页声音”

[1]: https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture?hl=zh-cn&utm_source=chatgpt.com "录音和屏幕截图  |  Chrome Extensions  |  Chrome for Developers"
[2]: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia "MediaDevices: getDisplayMedia() method - Web APIs | MDN"
[3]: https://developer.chrome.com/docs/extensions/reference/api/tabCapture "chrome.tabCapture  |  API  |  Chrome for Developers"
[4]: https://developer.chrome.com/docs/extensions/reference/api/offscreen "chrome.offscreen  |  API  |  Chrome for Developers"
[5]: https://developer.mozilla.org/en-US/docs/Web/API/URL/createObjectURL_static?utm_source=chatgpt.com "URL: createObjectURL() static method - Web APIs | MDN"
[6]: https://stackoverflow.com/questions/73348151/downloading-a-large-blob-to-local-file-in-manifestv3-service-worker "google chrome extension - Downloading a large Blob to local file in ManifestV3 service worker - Stack Overflow"

