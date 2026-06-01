# WebXR 多人 AI 場景編輯器平台

> WebXR Collaborative AI Scene Editor — 讓開發者在後台以視覺化方式與 AI 協作建立 XR 場景與互動腳本，並能即時將場景下發至多名玩家的 HMD，於執行階段進行同步的 XR/VR 場景切換與情節推進。

主力裝置 **Meta Quest 3 瀏覽器** 與桌面 Chromium（iOS Safari 不支援 WebXR，僅 passthrough 降級）。完整需求規格見 [`docs/系統需求規格書.md`](docs/系統需求規格書.md)（任何需求／驗收問題以該文件為準），工作脈絡指引見 [`CLAUDE.md`](CLAUDE.md)。

---

## 開發策略：純大腦 + 薄 adapter

整個 repo 的核心紀律，也是高測試覆蓋率的來源：

- **純大腦（barrel-exported，`src/index.ts`）** — 無 socket、無時鐘、無 I/O 的確定性邏輯，全程可無頭單測（測試金字塔 T1）。schema／驗證器／直譯器／狀態機／路由大腦全住這裡。
- **薄 adapter（barrel 外，仍在 `src/`）** — 真正碰 I/O 的傳輸層（`ws`、Babylon 引擎、z.ai HTTP、PostgreSQL、jose JWT）。各以**注入式介面**（`fetch`／`Queryable`／key／`XrSceneHost`）接縫，故 SQL 組裝／prompt 組裝／row-mapping 仍可用 fake 無頭測，真 I/O 路徑由 **env-gated** 整合測行使。`npm run verify` 永不發網路、不碰 DB。

> 換引擎／換傳輸＝實作該介面並維持既有契約測試綠燈，純大腦一行不動。

---

## 現況

**Phase 0／1 已封存**（2026-05-31，實機 Quest 3 手動驗證通過：整條同步切換鏈路像素正確、`adb logcat` 量得 FPS 89~91/90 穩定滿幀，遠超規格 ≥72 FPS 下限）。**Phase 2 大致完成**，**Phase 3 進行中**。

| Phase | 範圍 | 狀態 |
| --- | --- | --- |
| **0** | WebXR session 於 Quest 跑通 Babylon 場景；最小 WS 伺服器下發場景切換；最小資產下發 | ✅ 已封存（含實機驗證） |
| **1** | Layer 1 JSON schema + 直譯器；Layer 2 兩項難回頭決策定案；後台 CRUD + 版本化；審核→下發閘「核可後始可下發」 | ✅ 已封存 |
| **2** | 多房／等待房（純 `RoomRegistry` + 多房 ws 傳輸）；玩家位置同步（FR-X4）；資產壓縮管線（Draco／meshopt 幾何 + KTX2 貼圖，裝置能力感知變體選擇）；結構化日誌 | ✅ 核心完成（Colyseus／Redis／自託管 KTX2 解碼器為 LATER） |
| **3** | AI proxy（自然語言→已驗證 Layer 1 腳本）；RBAC；審核佇列；身分驗證 | 🚧 純大腦 + 三個 I/O adapter（AI proxy／DB／auth）均已落地並驗過 |
| **4** | 視覺化編輯器（3D gizmo）、腳本 diff、桌面預覽、版本回滾、審核分流 | ⏳ 未開始 |
| **5** | 語音／串流、完整可觀測性、Room 水平編排 | ⏳ 持續 |

**測試：** `src/` 共 25 個模組、34 個同位測試檔，全程 `npm run verify` 跑綠（typecheck `src` + `web` ＋ unit ＋ headless browser）。三個 I/O adapter 皆已 live 驗過：AI proxy（z.ai/GLM，on-line 真跑產出已驗證 scene）、DB（PostgreSQL，本機 live 整合測 34 綠）、auth（jose JWT，sign→verify 無頭測）。

---

## 系統架構

三端點：

1. **編輯器前台** — Web／React，透過 REST／WS 與後端溝通。
2. **後端伺服器** — Node.js + TypeScript + WebSocket；身兼資料儲存、AI 代理（LLM Proxy，不直接暴露給前端）、多人同步、權威伺服器與腳本即時下發。
3. **XR 客戶端／Runtime** — Quest／桌面瀏覽器，WebXR Runtime + 腳本直譯器。

### 分層腳本系統（最關鍵的安全設計）

**禁止** AI 或使用者直接產出任意 JavaScript 於 HMD 執行。採三層：

- **Layer 1 — 宣告式資料層（~80%）**：JSON 描述 entity／transform／trigger／action。最利於 AI 生成、人工審核與版本 diff。AI 預設只生成此層。
- **Layer 2 — 受限腳本層（~15%）**：跑在 WASM 沙箱的安全小語言，僅能呼叫白名單 API，須同時限制**執行時間＋記憶體＋API 白名單＋API 配額／速率**。產出標記為高審核成本。
- **Layer 3 — 原生擴充層（~5%）**：僅框架開發者以 plugin 寫入，再於 L1／L2 暴露為新 action／API。

**兩項已定案的難回頭決策**（落地於 `src/script-primitives/`）：① Layer 2 API 原語最小正交集（`worldSet`／`loadScene`／`spawn`／`despawn` 權威 ＋ `playAnim`／`playSound`／`setVisible` 表現性）；② 執行位置 — 預設 client 沙箱求值，凡變更權威狀態的原語以**型別化 intent** 交伺服器裁決／廣播，純表現性效果本地立即跑。

---

## 模組地圖

### `src/` 純大腦（barrel 匯出）

| 模組 | 職責 |
| --- | --- |
| `scene-schema` | Layer 1 場景腳本 Zod schema，型別單一來源（無界數值全走 `.finite()` 閘） |
| `validation` | 結構 + 語意驗證器（id 唯一性、引用完整性、動作白名單），回型別化 Result |
| `interpreter` | `(scene, event) → Effect[]` 純直譯器，權威 `intent`／本地 `command` 分流 |
| `script-primitives` | Layer 2 原語白名單詞彙 + 權威／表現性分流（`routePrimitives`） |
| `sandbox` | Layer 2 沙箱「host 大腦」：API 呼叫配額（anti-spam）純算術 |
| `interaction` | 凝視停留偵測器 `GazeTracker`（有狀態、無時鐘，每幀餵 `(target, dt)`） |
| `runtime` | `XrSceneHost` 契約 + `FakeSceneRuntime` + Babylon `NullEngine` 無頭適配器 |
| `scene-sync` | 場景切換「全員就緒」握手狀態機（逾時／早退 abort） |
| `asset-budget` | 資產預算檢查器（三角面數／貼圖記憶體計價） |
| `assets` | 資產管線規劃半邊（`resolveSceneAssets`／`planPrefetch`）+ 裝置能力感知變體選擇 + byte 載入器（LRU 預算） |
| `scene-diff` | 場景版本結構化 diff（entity 依 id 配對） |
| `scene-repository` | 後台 CRUD + append-only 版本庫（讀寫對稱快照紀律） |
| `review` | 腳本審核／核可生命週期狀態機（驗證閘 + 編輯不自動下發） |
| `scene-publishing` | 下發閘「核可後始可下發」整合（縫合 repository + review + validation） |
| `review-diff` | 審核變更集「相對現可下發內容淨改了什麼」 |
| `review-queue` | 審核佇列（跨多專案編排 review-workflow + reviewDiff + RBAC 閘） |
| `rbac` | RBAC 政策矩陣（4 角色 × 11 權限，分權不變式） |
| `room-snapshot` | 房間 session 快照（遲到加入／重連 + 玩家 pose／spawn 追蹤） |
| `room-registry` | 多房路由大廠（lazy-create／recycle／等待房 lobby／host 模型／人數上限） |
| `server`／`client` | 房間伺服器／客戶端純大腦（`RoomServerLogic`／`RoomClientLogic`） |
| `observability` | 結構化日誌契約（`Logger`／`MemoryLogger`，純大腦不碰日誌） |
| `ai-proxy` | AI proxy 編排大腦（自然語言→**已驗證** Layer 1，generate→parse→validate→retry） |

### `src/` 薄 adapter（barrel 外，注入式，仍有無頭測 + env-gated live 測）

| Adapter | 接縫 |
| --- | --- |
| `server/websocket-room-server`・`multi-room-websocket-server` | `ws` 真 socket 傳輸（單房／多房） |
| `client/websocket-room-client` | 瀏覽器原生 `WebSocket` 對應 |
| `ai-proxy/zai-llm-client` | z.ai／GLM OpenAI 相容 client（注入 `fetch`，JSON-mode，FR-A4 修復 prompt） |
| `db/queryable`・`pg-scene-repository`・`pg-review-store` | PostgreSQL 持久化（注入 `Queryable`，JSONB，append-only） |
| `auth/jwt-auth` | 自架 jose JWT 驗證／簽發（HS256／EdDSA，型別化 `VerifyResult`） |
| `observability/pino-logger` | pino NDJSON sink |

### `web/` 瀏覽器接縫（不進 barrel／不進 verify coverage，Preview/MCP + headless browser 冒煙）

Phase 0 真實 WebXR 前端頁面：真 `BabylonSceneRuntime`（WebGL/WebXR）接真房間客戶端走真 socket。含 `scene-view.ts`（引擎／camera／render-loop／XR session）、`browser-room-client.ts`（瀏覽器 WS 傳輸）、`glb-mesh-factory.ts`（glb byte→mesh adapter + Draco/KTX2/meshopt 解碼器接線）、`asset-capabilities.ts`（裝置能力偵測）、`main.ts`（lobby UI + HUD + 凝視膠水 + 資產預取）、`dev-server.ts`（多房 WS 伺服器）、`gen-models.mjs`／`gen-compressed.mjs`（產 placeholder 與真壓縮 glb 資產）。

---

## 測試金字塔

把真正測不了的面積（XR session 膠水 + 像素）壓到最小，全藏在 `XrSceneHost` 接縫之後；其上每一層保持無頭可測。

| 層 | 測什麼 | 怎麼測 | 現況 |
| --- | --- | --- | --- |
| 純邏輯（T1） | schema／validator／interpreter／狀態機 | Node + Vitest | ✅ |
| 引擎場景圖（T2） | adapter 真的建 mesh／切可見性／跑動畫 | `FakeSceneRuntime` 與 Babylon `NullEngine` 共用同套契約測試 | ✅ CI 無頭 |
| WebXR session（T3） | immersive session 生命週期 | IWER（Meta WebXR 模擬 runtime）+ Vitest Browser Mode（Playwright headless Chromium，SwiftShader WebGL） | ✅ 已併入 verify |
| 像素／72 FPS／體感 | 實際畫面與效能 | 真機 Quest 手動（`adb logcat -s VrApi`） | ✅ 已驗（無法 CI） |

---

## 開發與自我驗證

每個模組都要能**自我驗證**：寫程式碼 → 寫同位測試（`x.ts` 配 `x.test.ts`）→ 跑 `npm run verify` 直到全綠，才算交付。

```bash
npm install                 # 安裝相依
npm run verify              # typecheck(src+web) + unit + headless browser —— CI 與本機單一事實來源
npm test                    # 只跑一次 unit
npm run test:watch          # 監看模式
npm run test:browser        # 只跑 headless WebXR browser 測（需先 npx playwright install chromium）
npm run coverage            # 覆蓋率（門檻 lines/functions/statements 90%、branches 85%）

npm run dev:server          # 起多房 WS 房間伺服器（固定埠 8787）
npm run dev:web             # 起 Vite 頁面（:5191）
npm run gen:models          # 重產 web/models/*.glb（placeholder + 真壓縮資產）
```

> **CI 前置：** browser 測需先 `npx playwright install chromium`。

### 慣例

- 一模組一資料夾於 `src/<module>/`，原始碼與測試同位。
- **Schema 單一來源**：以 Zod 定義契約，TS 型別一律 `z.infer` 推導，禁止手寫平行型別。
- 驗證器回**型別化 Result**（`{ ok: true } | { ok: false, issues }`），不丟例外當控制流。
- 嚴格 TS 已開（`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`）；型別匯入用 `import type`，相對匯入帶 `.js` 副檔名。

---

## 技術選型（建議，部分未最終定案）

| 層級 | 方案 |
| --- | --- |
| XR Runtime | **Babylon.js**（已採用） |
| 多人同步 | Colyseus（建議，LATER；現有純 `RoomRegistry` 不綁特定傳輸） |
| 即時傳輸 | WebSocket（指令／腳本）+ WebRTC（語音／高頻同步，選配 LATER） |
| 後端 | Node.js + TypeScript |
| Schema | **Zod**（單一定義產出 TS 型別 + JSON Schema） |
| AI 引擎 | LLM API 後端代理（**z.ai／GLM** adapter 已落地）；結構化輸出 + prompt caching |
| 身分驗證 | **自架 jose JWT**（已採用，第三方 IdP 刻意不採） |
| 資料庫 | **PostgreSQL**（JSONB，adapter 已落地）+ Redis presence（LATER） |
| 資產管線 | glb（Draco／meshopt）+ 貼圖 KTX2／Basis + CDN + 預載 |
| 可觀測性 | 結構化日誌（pino，已落地）+ OpenTelemetry／Sentry（LATER） |

---

## 必守原則（非功能需求）

- **安全**：禁止執行任意 JS；Layer 2 沙箱須限制時間＋記憶體＋API 白名單＋配額。所有 AI 輸出須先過 JSON Schema 驗證＋動作白名單，**未驗證內容不得上線**。
- **效能／資產**：Quest 3 維持 ≥ 72 FPS；場景切換 < 1 秒（不含資產下載）。資產管線是一級工作，與腳本引擎同期。
- **即時性**：腳本下發端到端延遲（同區域）< 300 ms。
- **同步一致性**：場景切換採權威伺服器 + 「全員就緒」握手，避免有人卡舊場景。
- **審核**：**核可後腳本始可下發**；Layer 1／Layer 2 分流呈現，後者重點審核。

---

## 安全注意

- 機密（API key／DB 連線字串）**絕不寫入任何檔案、絕不 commit**；adapter 一律從環境變數讀取（`ZAI_API_KEY`／`DATABASE_URL`），live 路徑僅由 inline env 注入、用後輪替。
- `.gitignore` 已排除 `.env*`、`.claude/settings.local.json`。
- `guohua.html` 是一個與本專案**無關**的獨立 p5.js 國畫作品，不屬專案結構（已於 `.gitignore` 排除）。

---

## 功能需求編號對照

規格書以編號追蹤需求：`FR-E*` 編輯器前台、`FR-S*` 後端、`FR-A*` AI 引擎、`FR-X*` XR 客戶端、`FR-R*` 審核流程、`FR-AS*` 資產管線。
