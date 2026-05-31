# CLAUDE.md

本檔案為 Claude Code 在此 repo 工作時的脈絡指引。

## 專案

**WebXR 多人 AI 場景編輯器平台**（WebXR Collaborative AI Scene Editor）— 規劃階段（v1.1 Draft）。

讓開發者在後台以視覺化方式與 AI 協作建立 XR 場景與互動腳本，並能即時將場景下發至多名玩家的 HMD，於執行階段進行同步的 XR/VR 場景切換與情節推進。

完整規格：[docs/系統需求規格書.md](docs/系統需求規格書.md)。任何需求／驗收問題以該文件為準。

## 現況

- 已建立 TypeScript + Vitest 自我驗證骨架，目前完成十七個可測模組，全程無頭可在 `npm run verify` 跑綠：
  - `src/scene-schema/` — Layer 1 場景腳本 **schema（Zod）**，型別單一來源（FR-A3）。entity 帶選用 `visible?: boolean`（省略＝初始可見），讓場景可宣告初始隱藏、由 `setVisible` 觸發稍後揭示的 entity。
  - `src/validation/` — **驗證器**（結構 + 語意：id 唯一性、引用完整性、動作白名單），回傳型別化 Result（FR-S2）。
  - `src/interpreter/` — **直譯器**：`(scene, event) → Effect[]` 純函式，含 dwell 判定與動作預設值；權威狀態（`loadScene`）標記為 `intent` 交伺服器，純表現性效果為本地 `command`（規格 §3.2.1）。`applyEffects` 把 effect 派送到 `SceneRuntime` 接縫。
  - `src/script-primitives/` — **Layer 2 沙箱 API 原語詞彙 + 權威/表現性分流**（`ScriptPrimitiveSchema` Zod whitelist + `parsePrimitive`／`primitiveKind`／`classifyPrimitive`／`routePrimitives` 純函式）：**定案兩項最難回頭的 Phase 1 決策**（規格 §3.2「設計重點」+ §3.2.1）。**決策①——API 原語最小正交集（框架能力天花板）**：不窮舉 action，而提供一組正交、可組合、粗粒度（不可 per-frame）的原語——`worldSet`（寫共享權威**純量** KV：分數/進度/持有物/旗標皆 reduce 成 scalar KV，單一原語全包）、`loadScene`（場景推進）、`spawn`／`despawn`（共享場景 entity 生命週期）為**權威**；`playAnim`／`playSound`／`setVisible`（與 Layer 1 action 同形，故走**完全相同的 `Command` 派送面**）為**表現性**。白名單外一律由 `parsePrimitive` 回型別化 Result 拒絕（同 Layer 1 action 白名單，FR-S2／FR-S10）。讀取／控制流（`world.get`／`getEntity`／`on(event,cb)`）在沙箱內對 client 複製的 world 快照求值，不跨界成狀態變更，故不需白名單化或權威路由，刻意不建模。**決策②——執行位置（§3.2.1）**：定案預設為 **client 沙箱求值**；任何變更權威狀態的原語以**型別化 intent** 交伺服器驗證／裁決／廣播（伺服器**不跑**不信任腳本——面小且安全，單線程 Node 路徑上不放 QuickJS），純表現性原語本地立即跑為 `command`、無伺服器往返。此即 Layer 1 直譯器已有的 `intent`／`command` 分流——`classifyPrimitive` 把每個 Layer 2 原語映到同一套（presentational 重用直譯器的 `Command`、defaults 對齊），`routePrimitives` 對一批沙箱求值出的原語做 §3.2.1 拆分（`commands` 本地跑／`intents` 送伺服器／`rejected` 白名單外）。純、無頭、確定性（§5.2 T1）：無沙箱、無時鐘、無 I/O；真 QuickJS/WASM 沙箱（時間/記憶體/配額上限）與伺服器裁決是後話 adapter，*消費*此詞彙。**`WorldValue` 不重複定義——type-only import 自 `room-snapshot`（worldSet 寫入的正是 session 那張 world 圖），避免平行型別漂移。**
  - `src/sandbox/` — **Layer 2 沙箱「host 大腦」**（`ScriptSandbox` 類 + `runSandbox` 純函式 + `SandboxLimits`／`SandboxResult`／`SandboxCallOutcome` 介面）：`script-primitives` 定了**詞彙**與**路由**，本模組定其**資源紀律**。規格要求 Layer 2 沙箱須界定**時間＋記憶體＋API 白名單＋API 配額/速率**四道閘（「光限時不夠，要防記憶體耗盡與透過合法 API 洗版/騷擾」）。四者中三道需真引擎、屬薄 adapter 的事——**時間**（QuickJS interrupt handler）、**記憶體**（QuickJS heap 上限）、**白名單注入**（沙箱 global 只存在我們注入的 host functions）；第四道——**API 呼叫配額（anti-spam call budget）**——是對腳本呼叫流的純算術，故住這裡完全可單測（無引擎、無時鐘、無 I/O，§5.2 T1），同全 repo 接縫哲學（純大腦 + 薄傳輸）。真 adapter 把每個白名單 host function（腳本可呼叫的 `worldSet`／`spawn`／`playAnim`…）接到 `ScriptSandbox.call`：host **先扣配額再驗白名單**（故狂丟 malformed 也躲不掉 budget），通過則 buffer；超過 `maxCalls` 後的呼叫一律 drop 並標記 `quota_exceeded`（adapter 應據此 abort 腳本）。腳本**讀回**的 read/control 面（`world.get(key)`／`getEntity(id)`）由 `worldGet`／`getEntity` 對**注入的唯讀 world 快照**求值，不跨界成狀態變更，**不計入 mutation 配額**（read-spam 由引擎的*時間*閘擋，非 call budget）；`on(event,cb)` 在沙箱內持有 JS closure 故純引擎側，刻意不建模（同 `script-primitives` 畫的界）。腳本結束時 `finish()` 把 buffer（已驗證）做 §3.2.1 拆分為本地 `commands`／伺服器 `intents`（與 `classifyPrimitive` 同形，故 sandbox-eval 餵下游與 Layer 1 直譯完全一致），並回報 `rejected`（含 per-eval 索引）／`callCount`／`quotaExceeded` 供稽核。`reset()` 供跨 eval 重用（保留快照、清呼叫流與配額）。`runSandbox(calls, limits)` 為一次跑完整批的便利版（同 `routePrimitives` 形狀但套用 budget）。真 QuickJS/WASM evaluator 與伺服器端 intent 裁決是後話 adapter，*消費*本模組。**`SandboxLimits` 為政策單一來源（`maxCalls` 本模組強制；`maxMillis`／`maxMemoryBytes` 宣告於此但由引擎 adapter 強制）；型別重用 `script-primitives` 的 `ScriptPrimitive`／`AuthoritativeIntent`／`RejectedPrimitive` 與直譯器 `Command`，不另開平行型別。**
  - `src/interaction/` — **凝視停留偵測器 `GazeTracker`**（有狀態、但無時鐘無頭：每幀餵 `(target, dt)`）。直譯器是 per-event 無狀態的，故「dwell 累積」與「每次停留只觸發一次」的守衛必須住在這個有狀態模組——否則每幀都丟 `gaze` 會把觸發的動作（如動畫）每幀從第 0 格重啟。`update(target, dt)` 在累積停留**首度**跨過該 entity 門檻的那一幀**恰好回傳一個** `gaze` RuntimeEvent，之後保持安靜直到凝視離開再回來才 re-arm；門檻 per-entity 由建構子注入（`dwellSeconds(id)`，無 gaze 觸發的 entity 回 `Infinity` 故永不觸發），保持 scene-agnostic。**首幀只 arm（held 歸零、丟棄該幀 dt），下一幀才開始累積**；時間由 `dt` 注入故完全確定性可單測（T1）。`reset()` 供場景切換時清狀態。頁面的 render-loop 凝視膠水餵它、把它吐的事件丟進同一條 `client.interact` 路徑。
  - `src/runtime/` — **`XrSceneHost` 契約 + `FakeSceneRuntime` + `BabylonSceneRuntime`**：契約定義於 `scene-host-contract.ts`（共用 `runSceneHostContract` 測試套），由 (a) runtime 無關的記憶體內替身 `FakeSceneRuntime`，與 (b) **Babylon `NullEngine` 無頭適配器 `BabylonSceneRuntime`**（建真 mesh／切 `isVisible`／跑真 `Animation`，無 GPU/browser，§5.2 T2 層）**通過同一套契約測試**。讓「schema→validate→interpret→apply→引擎」整條鏈路端到端自動化測試。換引擎＝實作 `XrSceneHost` 並維持綠燈。**`loadScene` 完整套用宣告 transform——position＋rotation（Euler 弧度）＋scale，省略則 fallback 為 identity（rotation [0,0,0]／scale [1,1,1]）；並套用 entity 的選用 `visible`（省略＝true）為初始可見性**；`getEntity` 一併回傳 rotation／scale／visible，由 `runSceneHostContract` 對兩個 host 同時釘住（含一個 `visible:false` 的隱藏 entity）。**契約另含 `spawn(entity)`／`despawn(id)`——Layer 2 `spawn`／`despawn` 廣播的引擎側**：`spawn` 把單一 runtime entity *增量* 建入當前場景（同宣告 entity：完整 transform＋初始 visible，但不擾動其餘世界；re-spawn 同 id 原地替換，Babylon 先 dispose 舊 mesh 防洩漏），`despawn` 移除單一 entity（never-built 為 no-op），下一個 `loadScene` 一律清掉所有 spawn——六個契約測對兩 host 同時釘住（default-transform spawn／full-transform spawn／re-spawn replace／despawn／no-op despawn／loadScene 清場）。**這是「更豐富場景內容」的引擎接縫基礎**：同一顆 unit box 經不同 transform 就成地板厚板／細柱／門板等可辨識幾何，無需資產管線（無頭 CI 走 box；真 glb 由下述 `EntityMeshFactory` 接縫於 `web/` 注入）；初始隱藏的 entity（`visible:false`）則可被 `setVisible` 觸發稍後揭示（reveal）。**第二道建構子接縫 `EntityMeshFactory`（選用 `(entity, scene) => AbstractMesh | undefined`）是真 glb 幾何的注入點**：on-device 由頁面傳入一個 factory，clone 一個已從 `AssetLoader` bytes 解析好的 glb 模板；回 `undefined` 即 fallback 為 box（模型 bytes 尚未下載）。省略 factory（CI／預設路徑）則每個 entity 都是 placeholder box。無論回來的是 box 還是 glb，runtime 一律接管其 name（改名為 entity id）／transform／visibility／生命週期，故此接縫之上沒人分得出 box 與 glb；`loadScene` 維持同步（不把 async 漣漪推進契約／applyEffects／client）。三個無頭測（注入 scene＋spy factory）釘住：factory 逐 entity 被諮詢、其 mesh 被採用並改名、回 `undefined` 落 box、換場景時 factory mesh 同樣被 dispose。**真正的 glb byte→mesh 解析（這道接縫後唯一無頭測不了的最後一哩）現已落地於 `web/glb-mesh-factory.ts`（`GlbMeshFactory`，用 `@babylonjs/loaders` 解析真 glb），以真 glb 瀏覽器冒煙驗過——見 `web/` 條。**
  - `src/scene-sync/` — **場景切換「全員就緒」握手狀態機**（`reduce` 純函式 + `SceneSwitchCoordinator` 類）：`loadScene` intent → `requestSwitch` → 廣播 prepare → 收齊所有玩家 ready → 廣播 commit。逾時則 **abort 並停留在現場景**（寧可全員一起、不讓落單者卡舊場景）；玩家中途離線不再卡住握手。時間由事件注入（無真時鐘），完全確定性可測。
  - `src/asset-budget/` — **資產預算檢查器**（`checkAssetBudget` 純函式）：以外部「資產成本清單」（model→{triangles, textureMB}）為 scene 計價，**三角面數依 entity 實例累加（算繪成本）、貼圖記憶體依唯一 model 去重累加（VRAM 成本）**，比對 `scene.assetBudget` 回傳型別化 Result（usage + violations：unknown_asset／triangles_exceeded／texture_exceeded）。落實 FR-AS5／FR-E7、規格 §3.3／§5.2；違規為**警告性**，下發與否由呼叫端裁量。
  - `src/assets/` — **資產管線「規劃半邊」**（`resolveSceneAssets`／`planPrefetch` 純函式 + Zod `AssetManifestSchema`）：真實 glb 下發的**無頭可測核心**（FR-AS*、規格 §3.3、§5.2 T1）。Layer 1 場景只用 model 名 *引用* 模型（`entity.model = "door.glb"`），bytes 住在 CDN（content-addressed、壓縮）；本模組是兩者間的純橋——**asset manifest**（model id → `{url, bytes?, integrity?}`）說每個模型從哪載，兩個純函式回答「這場景需要什麼」與「下一步該預載什麼」。刻意 **engine-free**，是 `XrSceneHost` 藏引擎的資產類比：真正的 byte fetch＋glb 實例化是薄 adapter（*消費* 此 plan），故所有不靠網路就可決定的事（去重、cache 命中、prefetch 集合）全留在可單測範圍。`resolveSceneAssets` 對 manifest 解析場景需要的唯一資產（依 model 首現順序去重——兩扇門共用一次下載；manifest 沒列的 model 進 `missing`，呼應 client 的 `missingScenes`）。`planPrefetch({current, catalog, manifest, cached?})` 預取 `current` 經各 entity `loadScene` 觸發可達的下一場景所需模型（§3.3「預取下一場景」）：union 各可達場景的唯一 model、**現場景自身 model 視為已 cache**（世界在畫面上故已載，故跨場景共用的 model——門同時在兩房——不重抓）、去重、解析 manifest，回穩定順序的 `prefetch` 並報 `unknownScenes`（catalog 沒有的 `loadScene` 目標）與 `missing`（manifest 沒列）。與 `asset-budget`（為場景資產計價）及 client 的 `SceneCatalog`（id→內容）成對。**「載入半邊」`asset-loader.ts`**——規劃半邊的引擎面 *byte* 對應（同 `RoomServerLogic`＋`ws`、`XrSceneHost`＋Babylon 的「純大腦＋薄傳輸」切法）：(a) **`AssetSource`** 介面（`fetch(asset)→ArrayBuffer`）是薄傳輸——bytes 從哪來（`fetch`／檔案／測試替身）是環境膠水；附 `createFetchAssetSource(fetchFn?)` 為正式 HTTP 來源（注入 `fetch` 故可單測）。(b) **`AssetLoader`** 是大腦：包一個 source，保證每個 model **至多抓一次**——去重 *已 cache* 與 *in-flight 並發*（同一扇門被引用兩次、或預載途中又被需要，都不重抓）；`load(asset)` 隨需抓（失敗不 cache、清 in-flight 故可 retry、錯誤上拋讓呼叫端 box-fallback 或 withhold ready），`prefetch(assets)` best-effort 暖機（吞單一失敗、回 `{loaded, failed}`，speculative 預載失敗不該炸整批）。消費規劃半邊輸出：`loader.prefetch(plan.prefetch)`／`loader.load(resolution.assets[i])`。純協調無網路，以 fake source 全單測。Phase 0 不 evict（LRU／byte-budget 為後話）。**最後一哩——bytes→Babylon mesh 的 glb 實例化 adapter——現已落地於 `web/glb-mesh-factory.ts`（`GlbMeshFactory`），消費本模組輸出（`loader.load` 取 bytes、`resolveSceneAssets`／`planPrefetch` 決定暖機/預取哪些），用 `@babylonjs/loaders` 解析 glb→依 entity id 命名 mesh、無 bytes 時 box-fallback，住在 `XrSceneHost` 接縫後，以真 glb 瀏覽器冒煙驗（非單測）——見 `web/` 條。**
  - `src/review/` — **腳本審核／核可生命週期狀態機**（`reduce` 純函式 + `ReviewWorkflow` 類）：draft →（submit）→ pending →（approve／reject）。兩條安全不變式：① **驗證閘**——draft 須 `validated` 才能 submit（接 `validateSceneScript`，未驗證不得進審核）；② **編輯不會自動下發**——`approvedVersion` 記住最後核可版本即可下發產物，核可後再編輯會 bump 出更高、未核可的新版本（`canDeploy`／`deployableVersion` 仍指向舊核可版本），杜絕未審改動外洩給玩家。落實 FR-R1/R2/R3、必守原則「核可後始可下發」、規格 §3.2.1／§5.2。**barrel 將其 `reduce` 別名為 `reduceReview`**（避免與 scene-sync 的 `reduce` 撞名）。
  - `src/scene-diff/` — **場景版本差異**（`diffScenes` 純函式 + `hasChanges`）：比對同一場景兩版本，回傳結構化 diff（sceneId 改名／assetBudget 增刪改／entities added・removed・changed）。**entity 依 `id` 配對（非陣列位置），故重排不算變更**；欄位以深度相等比較（忽略鍵序），changed 列出 model／transform／triggers 何者變動（穩定順序）。供審核 diff 與版本回滾用，落實 FR-E5、規格 §3.1／§5.2。
  - `src/scene-repository/` — **場景專案版本庫（後台 CRUD + 版本化）**（`emptyStore`／`createScene`／`saveVersion`／`rollback`／`deleteScene`／`getLatest`／`getVersion`／`getHistory`／`listScenes` 純函式 + 有狀態 `SceneRepository` 門面）：場景專案為隨時間演進的 Layer 1 腳本，本模組為每個專案保存**append-only** 修訂歷史，落實 FR-S1（CRUD API + 版本儲存）、FR-E1（建立／開啟／儲存／列出）、FR-E5（歷史 + diff + 回滾）。同全 repo 接縫哲學：store 是純記憶體、確定性、無時鐘的值（§5.2 T1 層），每條 CRUD／版本化規則皆可無頭單測；真持久化（PostgreSQL JSONB）是後話 adapter，*消費*這些純函式、本模組不碰 I/O。兩條不變式讓它不只是個 `Map`：① **歷史只增不改**——每次 `createScene`／`saveVersion`／`rollback` 都 append 一個更高、單調遞增的修訂（per-project 從 1 起），既有修訂永不被改寫或刪除；`rollback` 把舊*內容*還原成全新修訂（標 `restoredFrom`），故審計軌跡——與任何已對舊修訂授予的核可（見 `review-workflow`）——保持完整。② **儲存內容為快照**——寫入時對 scene 深拷貝（`structuredClone`），故呼叫端續編傳入的物件無法回頭污染已提交的修訂。失敗操作回**型別化 Result**（`scene_exists`／`scene_not_found`／`version_not_found`），不丟例外當控制流。**建立與儲存刻意分離**（`createScene` 對已存在 id 回 `scene_exists`），故打錯字不會默默 fork 蓋掉既有專案。與 `scene-diff`（取任兩版本相比）、`review-workflow`（核可閘以這些 per-scene 版號為鍵）、client `SceneCatalog`（版本庫餵的 id→內容圖）成對。**刻意不 import `scene-diff`**（避免耦合——呼叫端自取兩版本再外部 diff）。
  - `src/scene-publishing/` — **下發閘「核可後始可下發」的整合執行點**（`resolveDeployable`／`buildDeployCatalog` 純函式 + `PublishRegistry` 讀模型門面）：把先前各自獨立、各自測過、卻沒人接起來的三個模組——`scene-repository`（版本化*內容*）、`review-workflow`（核可*狀態*：哪個修訂被簽核）、`validation`（schema＋語意閘）——縫成部署路徑真正需要的單一權威答案：「專案 X 已核可且有效的 Scene 內容是什麼、到底可不可以發給玩家」。落實必守原則「核可後腳本始可下發」、FR-R*／FR-S2／規格 §3.2.1。同全 repo 接縫哲學：純、確定性、無時鐘、無 I/O 的 (store, reviews) 讀模型（§5.2 T1 層），真後端把 PostgreSQL store＋reviews 表接進這些函式、本模組不碰 DB。**據此只用已核可修訂建出 deploy-only catalog（id→Scene），故 room/client `SceneCatalog` 從此餵入——未審核場景在部署面上結構性缺席，而非靠某個有人會忘記檢查的旗標把關**。三條安全性質讓它不只是個 join：① **核可閘**——僅當某修訂 `approvedVersion !== null` 才入 catalog，draft／pending／rejected 專案結構性不在部署面上；② **發已核可內容、非最新**——以 `getVersion(store, id, approvedVersion)` 解出*已核可修訂*內容，絕非 `getLatest`，故核可後再編輯（更高修訂）**不會自動下發**——這把 `review-workflow` 的「編輯不自動下發」不變式從**版號**層級落實到**內容**層級（審核紀錄只記版號，這裡才把版號解引用成真 Scene）；③ **最終驗證閘**——解出的內容在放行前再跑一次 `validateSceneScript`，內容抵達玩家前的最後一道字面執行「未驗證內容不得上線」，未過則連同 issues 一併扣留、絕不默默下發。失敗以**型別化 `DeployBlock`**回（`not_found`／`no_review`／`not_approved`／`approved_version_missing`／`invalid`），不丟例外。解出的 Scene 是最終閘重新驗證產出的*新物件*（Zod parse 產新值），故**不別名**版本庫——部署面交出的內容無法回頭污染版本庫（同 `scene-repository` 寫入時的快照紀律）。`PublishRegistry` 為 (store, reviews) 的薄讀模型門面（`resolve`／`canDeploy`／`catalog`／`update`），每次呼叫即時自持有引用 re-derive，是*視圖*非 store。**這是 MVP 鏈路「AI 出 Layer 1 → 審核 → 多人下發 → 同步切換」裡『審核→下發』那一棒的接縫**：上游 `review-workflow` 簽核、下游 `RoomServerLogic`／client 走握手切換，本模組是中間「可不可以發、發哪個版本」的權威裁決。
  - `src/room-snapshot/` — **房間 session 快照（遲到加入／重連）**（`RoomSession` 不可變 mutators + `snapshot`／`reconcile`／`needsResync`）：伺服器權威 session（currentScene + world 共享狀態 + **runtime-spawned `entities`** + players presence），每次變更 bump 單調 `revision`。**遲到加入（FR-X7）直接採用快照當前場景＋world＋entities，不重播事件**；**重連（FR-X6）以 `reconcile` 比對本地 stale 場景、re-sync 至權威 `currentScene`**。落實 FR-X6/X7/S9、規格 §3.2／§5.2。**`spawnEntity`／`despawnEntity` mutator**（同 `addPlayer`／`setWorld` 不變式：immutable、bump revision、值未變回 same-ref no-op，深度比對 transform 含選用 rotation/scale）追蹤 Layer 2 `spawn`／`despawn` intent 在當前場景累積的 `SpawnedEntity`（id／model／transform，同 spawn 原語同形）；**`switchScene` 真正換場景時清空 `entities`**（新場景從自身宣告內容起算，遲到者快照不帶上一場景殘留的 spawn）；`snapshot` 對 entities 深拷貝（不與 session live transform 別名）。**命名注意：scene-sync 已占用 `RoomState`／`initialRoomState`（暫態握手 FSM），本模組為持久 session 故用 `RoomSession`／`initialRoomSession`。**
  - `src/server/` — **Phase 0 最小 WS 房間伺服器**（伺服器下發場景切換至客戶端，關鍵路徑）。同引擎適配器的接縫哲學，切成兩層：(a) **純大腦 `RoomServerLogic`**——無 socket、無時鐘（`now` 由參數注入），把 `RoomSession`（room-snapshot）＋`SceneSwitchCoordinator`（scene-sync）接起來，`handleJoin/handleReady/handleRequestSwitch/handleLeave/handleTimeout` 回傳 `Directive[]`（send／broadcast／armTimeout）；inbound 以 **Zod `ClientMessageSchema` 驗證**（安全邊界，未驗證 bytes 不得變權威狀態），commit 時同步 `RoomSession.currentScene` 讓遲到者快照正確（T1 全確定性可測）。**Layer 2 權威 intent 裁決（§3.2.1，伺服器是唯一把不信任腳本的權威原語變成真狀態的地方）`handleIntent(primitive, now)`**：inbound `{type:"intent", primitive}` 以**同一張 `ScriptPrimitiveSchema` 白名單**再驗一次（客戶端無法擴張 Layer 2 詞彙）；`worldSet`／`spawn`／`despawn` 套到 `RoomSession`（`setWorld`／`spawnEntity`／`despawnEntity`）並**僅在真的改了狀態時**廣播對應 `worldSet`／`spawn`／`despawn` ServerMessage（no-op mutation 不廣播、不 bump revision）；`loadScene` **不直接套用**，改委派 `handleRequestSwitch` 走全員握手（不讓任何人卡半途）；表現性原語（playAnim／playSound／setVisible）本不該以 intent 抵達（client 本地跑），萬一漏過邊界即忽略回 `[]`。客戶端對這些新 ServerMessage 的消費（worldSet／spawn／despawn → 套到本地 world 複製／`XrSceneHost.spawn`/`despawn`，welcome 快照重播 `entities`）**現已落地於 `src/client/`**（見該條），故 §3.2.1 權威路由閉環兩端齊備。**握手途中加入者（mid-handshake join）現已折入進行中的切換**：`handleJoin` 在送出 welcome 後，對 coordinator 發 `playerJoined` 事件——若正 `preparing`，把新加入者**併入 `expected`**（房間續等全員，全員就緒不破）並回他一則**定向 `prepareScene`**（send 給該人，非 broadcast）令其預載目標場景；idle 時為 no-op（welcome 快照的當前場景已足夠）。否則切換可能在不等他的情況下 commit、把他擱在舊場景。原 deadline 仍框住整場切換——latecomer 來不及就讓它 abort、全員一起留在原場景。(b) **薄 `ws` 傳輸 `WebSocketRoomServer`**——只做 socket 接線（接受連線／解析＋驗證 JSON／socket↔player 映射／執行 directive／`armTimeout`→`setTimeout`，`route` 含 `intent` case 要求先 join 綁定），用真 socket＋臨時埠整合測（含 worldSet intent 廣播給全員＋遲到者快照見值）。**barrel 只匯出純 `RoomServerLogic`，刻意不匯出 `ws` 傳輸層**（避免無頭/瀏覽器 consumer 拉進 `ws`，同 Babylon 處理）。落實 FR-S*、規格 §3.2／§3.2.1。**已知簡化：單一房間（多房路由為 Phase 2 Colyseus 之事）；reconnect-during-handshake 的 ready 狀態重置等細節尚未建模。**
  - `src/client/` — **Phase 0 客戶端大腦**（`RoomServerLogic` 的鏡像，補完 server↔client 同步切換閉環）。同樣兩層：(a) **純大腦 `RoomClientLogic`**——無 socket、無時鐘，把伺服器訊息驅動到本地 `XrSceneHost`（Babylon 適配器或替身），把本地互動轉成 outbound `ClientMessage`；inbound 以 **Zod `ServerMessageSchema` 驗證**。**權威狀態路由（§3.2.1）的客戶端半邊**：本地 `loadScene` intent **絕不本地套用**，改發 `requestSwitch` 給伺服器，由全員握手後一起 commit；純表現性效果（playAnim／playSound／setVisible）立即跑在 host。伺服器只說場景 *id*（權威單位），客戶端透過 **`SceneCatalog`**（Phase 0 資產下發的暫代）把 id 解析為場景 *內容*；缺資產時**withhold `ready` 並記入 `missingScenes`**——讓房間安全 abort 而非把玩家擱在沒有的資產上。**Layer 2 權威廣播的客戶端消費（補完 §3.2.1 閉環）**：`ServerMessageSchema` 擴張容納 `worldSet`／`spawn`／`despawn`，`receive` 把它們驅動到本地——`worldSet` 更新 client 的 world 複製（`worldState` getter 公開唯讀，沙箱 read 面 `world.get` 即對它求值）、`spawn`／`despawn` 直接呼叫 `XrSceneHost.spawn`／`despawn`（無 outbound 回覆，純套用權威結果）；**welcome 快照不只建場景，還採用權威 `world`＋重播 `entities`**（遲到加入 FR-X7：先 seed world，建好基底場景後逐一 `host.spawn` 補回 runtime-spawned entity，使遲到者見全狀態；基底場景缺資產時不重播，避免把 entity 灑進未建的世界）。**Layer 2 沙箱求值的客戶端 *send* 半邊（§3.2.1，`interact` 的鏡像，補完權威路由送出端）`dispatchScript(routing)`**：吃 `runSandbox`／`routePrimitives` 拆好的 `{commands, intents}` 分流——純表現性 `commands` 經 `applyEffects` 立即跑在本地 host（與 Layer 1 `interact` 同一套 `SceneRuntime` 派送面），每個權威 `intent` 轉成 outbound `{type:"intent", primitive}` 交伺服器驗證／裁決／廣播，**絕不本地套用**（`loadScene` 同樣以 intent 送出、由伺服器跑全員握手，本地場景不切）；`SandboxResult` 另帶的 `rejected`／配額帳是沙箱 adapter 的事，此處忽略。以 `runSandbox(...)→dispatchScript(...)` 端到端測釘住（一批沙箱原語：表現性本地跑、權威依呼叫序成 intent 送出）。(b) **薄 `ws` 傳輸 `WebSocketRoomClient`**——只做連線／on-open 送 join／解析 inbound JSON 餵 logic／推 outbound，同樣**刻意不進 barrel**。**真 socket 端到端整合測**：`WebSocketRoomServer` ＋兩個 `WebSocketRoomClient` 跑真關鍵路徑——一玩家 select 門→權威 scene-switch→全員握手→**每個 client 一起 commit 新場景**；其中一例把記憶體替身換成真 **Babylon `NullEngine`** 適配器，證明接縫端到端 engine-agnostic。落實 FR-X*／FR-S*、規格 §3.2／§3.2.1。
- `web/`（**非 `src/` 模組、不進 barrel、不進 `npm run verify`／coverage 的瀏覽器接縫**）— **Phase 0 真實 WebXR 前端頁面**，第一處讓整條 stack 在真瀏覽器跑起來。把**真** `BabylonSceneRuntime`（WebGL/WebXR，非 `NullEngine`）接上**真**房間客戶端走真 socket：一玩家 select 門→權威 scene-switch 握手→引擎換世界，就是無頭 e2e 測證過的同一條路徑，現在有像素與 immersive session。組成：`scene-view.ts`（自有 `Engine`／camera／light／render-loop／`createDefaultXRExperienceAsync`，把 scene＋選用 `EntityMeshFactory` **注入** `BabylonSceneRuntime`）、`browser-room-client.ts`（`RoomClientLogic` 的瀏覽器原生 `WebSocket` 傳輸，對應 `ws` 版 `WebSocketRoomClient`）、**`glb-mesh-factory.ts`（`GlbMeshFactory`——on-device 的 glb byte→mesh adapter，見下）**、`main.ts`（IWER 注入 Quest 3 讓桌面 Chromium 報 `immersive-vr` supported＋場景 catalog＋HUD＋Select door／Enter VR＋建 `AssetLoader`/manifest/`GlbMeshFactory` 並驅動暖機/預取）、`dev-server.ts`（固定埠 8787 起 `WebSocketRoomServer`）、`gen-models.mjs`（零依賴產生 placeholder glb→`web/models/*.glb`）、`index.html`。指令：`npm run dev:server`（WS 房間伺服器）＋`npm run dev:web`（Vite 頁面，:5191）＋`npm run gen:models`（重產 `web/models/*.glb`）。**catalog 現為多 entity 房間**（room-1：floor 厚板＋兩根 pillar＋door 門板；room-2：旋轉 floor＋pedestal＋relic＋初始隱藏的 rune＋door），藉新的 transform 完整套用把 unit box 變成可辨識幾何；**door 在兩房同 id `door`，故單一 HUD「Select door」按鈕成 room-1↔room-2 來回切換**（每次 select 都是權威 requestSwitch→全員握手→一起 commit）。**頁面現有即時頭部凝視（head-gaze）互動**：`scene-view.ts` 的 `gazeTarget()` 每幀對 active camera 前向射線做 raycast（桌面 `ArcRotateCamera` 與 in-VR `WebXRCamera` 共用），回傳命中 mesh 的 name（＝entity id）；`main.ts` 在 render-loop 把 `(target, dt)` 餵 `GazeTracker`、把吐出的 `gaze` 事件丟進同一條 `client.interact` 路徑（dwell 門檻由當前場景的 `gaze` 觸發 `duration` 即時推導，scene 切換時 `reset()` re-arm，並把當前 gaze target 顯示在 HUD）。room-2 的 **relic 帶 1s `gaze` 觸發 → `playAnim`(spin, loop) ＋ `setVisible`(rune→true)**，兩者皆純表現性故**本地立即跑、不發伺服器**。**已在真瀏覽器冒煙驗過**（Preview/Chrome MCP）：WebGL2 在真 Metal 硬體建多 entity 房間（mesh transform 經 eval 確認 position/rotation/scale 正確）、WS connect→welcome→建場景、Select door→權威來回切換 room-1⇄room-2（mesh 集合整批換、截圖確認渲成房間而非單一方塊）、**對 relic 持續凝視 >1s → relic 開始旋轉（runningAnimationCount=1）＋初始隱藏的 rune 揭示為可見，且 `sceneChangeRequests` 維持空（證實表現性效果走本地、未誤觸伺服器路由）**、IWER 下 Enter VR 成功進 immersive-vr（Babylon active camera 變 `WebXRCamera`、渲出 Quest 3 手把與射線）。**on-device glb byte→mesh adapter（`glb-mesh-factory.ts`）已收口「真實 glb 下發」最後一哩**：`GlbMeshFactory` 包 `AssetLoader`，`warm`/`warmAll` 用 `@babylonjs/loaders` 的 `SceneLoader.LoadAssetContainerAsync` 解析 glb bytes（經 `URL.createObjectURL` Blob URL——正是無頭測不了的原因，Node 無此 API），`Mesh.MergeMeshes` 把 glTF→Babylon 的 `__root__` handedness flip 烘進單一 mesh（保住接縫契約：runtime 拿到剛好一顆可命名/transform/pick 的 mesh），存成停用模板；其同步 `factory()` 逐 entity clone 已解析模板、未解析回 `undefined` 落 box。`main.ts` 以 manifest（model id→`/models/*.glb`）接 `resolveSceneAssets`（暖當前場景）＋`planPrefetch`（預取下一可達場景），keyed on committed-scene id：暖好即 re-apply `loadScene` 讓 box 原地升級為 glb。glb 是 `npm run gen:models` 產的零依賴 placeholder cube（每 model 一 palette 色，故 glb mesh 與 fallback grey box 視覺可辨）。**真瀏覽器冒煙（Preview MCP）驗過**：六模板全解析、room-1 四顆可見 entity 帶 glb `PBRMaterial` 且 albedo 精確命中 palette（floor [0.4,0.45,0.52]／door [0.5,0.32,0.2]／pillar [0.62,0.56,0.44]，非 box fallback）、`planPrefetch` 在 room-1 即暖好 room-2 模型（relic/rune/pedestal）、Select door→權威切 room-2 後五顆 entity 立即渲成 glb（`missingScenes` 空）、relic 凝視 trigger 照舊本地跑（旋轉＋揭示 rune，`sceneChangeRequests` 維持空）。**T3 WebXR session 層現已 CI gated**：`web/xr-session.browser.test.ts` 在 **headless Playwright Chromium**（`vitest.browser.config.ts`／`npm run test:browser`，已併入 `npm run verify`）跑真 WebGL（SwiftShader，啟動旗標 `--enable-unsafe-swiftshader`）＋IWER 注入 Quest 3，斷言 immersive-vr supported→`enterXR` 進場（active camera 變 `WebXRCamera`）→`exitXR` 乾淨退場，並驗真引擎下 `BabylonSceneRuntime` 建/換 mesh。為此 `scene-view.ts` 補了 `enterXR(options)`（CI 傳 `doNotLoadControllerMeshes`／`disableHandTracking` 保持無網路；正式機才從 CDN 串手把 mesh）、`exitXR`（旗標式 idempotent 退場，**不**等 `onXRSessionEnded`——IWER 下可能永不觸發會 deadlock）、`inImmersiveSession`。**CI 需先 `npx playwright install chromium`**。**頁面整條 WS-roundtrip 接線（`main.ts`／`browser-room-client.ts`）仍為 Preview/MCP 冒煙**（已由 `src/client` 真 socket e2e 無頭覆蓋，故不在瀏覽器重測）。
- 其餘端點（AI proxy、DB、auth、真機 Quest 手動驗證）尚未實作，請依規格書與下方開發階段推進。**純邏輯（T1）與引擎場景圖（T2）無頭模組已完備；Phase 0 server↔client 同步切換閉環（`src/server/`＋`src/client/`）已端到端跑通並由 `web/` 前端頁面在真瀏覽器收口（WebGL 渲染＋真 glb 資產 byte→mesh＋預取下一場景＋IWER immersive 進場）；**WebXR session 層（T3）現已用 IWER + Vitest Browser Mode（Playwright headless Chromium）納入 `npm run verify` CI gate**。再往下：① AI proxy／DB／auth（Phase 3）；② 真機 Quest 像素／72 FPS 手動驗。**
- `guohua.html` 是一個與本專案**無關**的獨立 p5.js 國畫作品，請勿混入專案結構或修改它。

## 測試金字塔（XR 自動化策略）

> 權威版見規格書 §5.2「測試與品質驗證策略」（含四層金字塔、`XrSceneHost` 接縫、WebXR 雙軌工具鏈、§8 item 11 未決事項）；本節為工作脈絡摘要。

「Babylon/WebXR 測不了」其實只占最頂端一小塊，多數可無頭自動化：

| 層 | 測什麼 | 怎麼測 | 現況 |
| --- | --- | --- | --- |
| 純邏輯 | schema／validator／interpreter | Node + Vitest | ✅ 已做 |
| 引擎場景圖 | adapter 真的建 mesh／切可見性／跑動畫 | `FakeSceneRuntime`（替身）與 **Babylon `NullEngine` 適配器 `BabylonSceneRuntime`**（建真 mesh/animatable，無 GPU）共用 `runSceneHostContract` 同套契約測試 | ✅ Babylon 適配器已過契約（CI 無頭） |
| WebXR session | immersive session 生命週期、手把輸入 | **IWER**（Meta 的 WebXR 模擬 runtime，注入 `navigator.xr`，runtime 無關）。雙軌:① CI gate 走 **Vitest Browser Mode（Playwright provider）** 留在 `npm run verify`;② 開發期我用 Chrome MCP 工具（Claude-in-Chrome／Preview）+ IWER 程式化介面互動冒煙測。輸入可用 IWER ActionRecorder 在真機錄、CI 內 ActionPlayer 重放。 | ✅ **①CI gate 已做**——`web/xr-session.browser.test.ts` 走 **Vitest Browser Mode（Playwright headless Chromium，SwiftShader WebGL）**＋IWER 注入 Quest 3，斷言 immersive-vr supported→`enterXR`→`WebXRCamera`→`exitXR`＋真引擎建/換 mesh，已併入 `npm run verify`（CI 需先 `npx playwright install chromium`）。**②開發期冒煙**——`web/` 整頁另在 Preview MCP 跑通 WS 連線＋權威場景切換。**手把輸入**重放（ActionRecorder/Player）仍待補。 |
| 像素／72 FPS／體感 | 實際畫面與效能 | 真機 Quest 手動 | ⬜ 無法 CI |

關鍵原則：把真正測不了的面積（XR session 膠水 + 像素）壓到最小，全藏在 `XrSceneHost` 接縫之後；其上每一層都保持無頭可測。新引擎接入＝實作 `XrSceneHost` 並通過 `src/runtime` 既有測試。

> WebXR 那層**現在還沒東西可測**——目前全是無頭邏輯模組，沒有任何 Babylon/WebXR 頁面。等 Phase 0 跑出真實場景頁面後，才接 IWER。IWER 與 XR Runtime 無關（Babylon/Three 都能用），採用它**不會**提前鎖定 Babylon。

## 系統架構（三端點）

1. **編輯器前台** — Web / React，透過 REST/WS 與後端溝通。
2. **後端伺服器** — Node.js + TypeScript + WebSocket；身兼資料儲存、AI 代理、多人同步、權威伺服器（Authoritative Server）與腳本即時下發。
3. **XR 客戶端 / Runtime** — Quest / 桌面瀏覽器，WebXR Runtime + 腳本直譯器。

AI 引擎為後端的輔助服務（LLM Proxy），**不直接暴露給前端**。

## 技術選型（建議，未最終定案）

| 層級 | 方案 |
| --- | --- |
| XR Runtime | Babylon.js（建議，挑一家鎖死）／Three.js + WebXR |
| 多人同步 | Colyseus（建議）／Nakama。**勿用 Photon Fusion（Unity/C# 專用，不吃 JS）** |
| 即時傳輸 | WebSocket（指令／腳本，TCP）+ WebRTC（語音/串流，選配）；高頻同步升級走 WebRTC DataChannel |
| 後端 | Node.js + TypeScript（單線程，CPU-bound 工作須 worker/多 process 隔離） |
| Schema 來源 | Zod／TypeBox：單一定義產出 TS 型別＋JSON Schema |
| 腳本格式 | JSON 宣告式 DSL + 沙箱腳本層 |
| AI 引擎 | LLM API（後端代理）；結構化/受限輸出 + prompt caching |
| 身分驗證 | Auth0／Clerk／Supabase Auth 或自架 JWT+Passport |
| 資料庫 | PostgreSQL（場景／版本，JSONB）+ Redis（即時狀態/presence） |
| 資產管線 | glb（Draco/meshopt）+ 貼圖 KTX2/Basis + 物件儲存/CDN + 預載（工具：gltf-transform、toktx/basisu） |
| 可觀測性 | OpenTelemetry + Sentry + Grafana |
| 基礎設施/編排 | Colyseus Cloud 或 k8s+Redis／Fly.io／Hathora（Room 為有狀態服務） |

前後端共用 TypeScript schema 與型別定義（核心優點：全 TS/JS 一條龍，盡量維持）。

## 核心設計：分層腳本系統（最關鍵）

**禁止** AI 或使用者直接產出任意 JavaScript 於 HMD 執行。採三層架構：

- **Layer 1 — 宣告式資料層（~80%）**：JSON 描述 entity / transform / trigger / action。最利於 AI 生成、人工審核與版本 diff。AI 預設只生成此層。
- **Layer 2 — 受限腳本層（~15%）**：跑在 WASM 沙箱的安全小語言（QuickJS-emscripten 或 Lua）。僅能呼叫白名單 API；沙箱須同時限制**執行時間、記憶體上限、API 白名單、API 呼叫配額/速率**（光限時不夠，要防記憶體耗盡與透過合法 API 洗版/騷擾）。API 須粗粒度、不可 per-frame 高頻呼叫。產出標記為高審核成本。
- **Layer 3 — 原生擴充層（~5%）**：僅框架開發者以 plugin 寫入框架本體，再於 L1/L2 暴露為新 action/API。不開放一般使用者。

> **兩個最難回頭、須在 Phase 1 定案的決策（✅ 已定案，落地於 `src/script-primitives/`）：**
> 1. **Layer 2 沙箱 API 原語（primitives）設計** — 提供一組正交、可組合的原語，而非窮舉所有 action。**已定案最小正交核心**：`worldSet`（純量 KV 權威基底）／`loadScene`／`spawn`／`despawn`（權威）＋ `playAnim`／`playSound`／`setVisible`（表現性，同 Layer 1）。白名單外由 `parsePrimitive` 拒絕。讀取/控制流（`world.get`／`getEntity`／`on`）沙箱內求值，不建模。
> 2. **Layer 2 腳本執行位置** — 凡變更權威狀態（分數/場景進度/持有物/場景切換）一律經伺服器裁決並廣播，純本地表現性效果才可 client 端跑。**已定案預設**：client 沙箱求值 + 對權威狀態發**型別化 intent** 給伺服器（伺服器不跑腳本）。`classifyPrimitive`／`routePrimitives` 把原語映到 Layer 1 直譯器既有的 `intent`／`command` 分流。詳見規格書 §3.2.1。

## 必守原則（非功能需求）

- **安全**：禁止執行任意 JS；Layer 2 沙箱須限制時間＋記憶體＋API 白名單＋API 配額/速率。所有 AI 輸出須先通過 JSON Schema 驗證＋動作白名單檢查，未驗證內容不得上線。
- **效能／資產**：Quest 3 維持 ≥ 72 FPS；場景切換 < 1 秒（不含資產下載），但**玩家體感含下載**，故資產管線（glb/貼圖壓縮、CDN、預取下一場景）是一級工作，與腳本引擎同期，不可延後。每場景須遵守資產預算。
- **即時性**：腳本下發端到端延遲（同區域）< 300 ms。
- **同步一致性**：場景切換採權威伺服器 + 「全員就緒」握手機制，避免有人卡舊場景。
- **審核**：核可後腳本始可下發；Layer 1／Layer 2 分流呈現，後者重點審核。
- **相容性**：主力 Meta Quest 瀏覽器與桌面 Chromium。iOS Safari 不支援 WebXR，僅 passthrough 降級（硬限制）。

## 開發階段（依序推進，先打通核心鏈路）

時程假設 3–5 人有經驗團隊；Phase 1／3 屬研究型工作，易超時。

- **Phase 0**：WebXR session 於 Quest 跑通 Babylon 場景；最小 WS，伺服器 push 場景切換指令至 HMD；最小資產下發。
- **Phase 1（4–6 週）**：定義 Layer 1 JSON schema 與直譯器（✅）；**定案兩項難回頭決策（Layer 2 執行位置 + API 原語最小集）（✅ 落地 `src/script-primitives/`）**；後台 CRUD + 版本化（✅ `src/scene-repository/`）；**審核→下發閘「核可後始可下發」整合（✅ `src/scene-publishing/` 縫合 repository＋review＋validation）**。
- **Phase 2**：導入 Colyseus，Room／等待房；廣播腳本並同步切換；同步玩家位置／狀態；**建立資產壓縮/CDN/預載管線**；Redis presence（擴充就緒）；**基礎可觀測性**（結構化日誌＋Sentry）。
- **Phase 3**：後端 AI proxy（自然語言→schema 腳本）；schema 驗證＋白名單＋審核佇列；**身分驗證＋RBAC（FR-S7）**作為審核分流前置。
- **Phase 4**：視覺化編輯器（含 3D gizmo/吸附）、腳本 diff、桌面預覽、版本回滾、審核分流。
- **Phase 5（持續）**：語音／串流；**完整可觀測性（OTel 追蹤/儀表板/告警）**；**Room 水平編排（sticky session/多 process/自動擴充）**；效能優化、斷線重連、跨裝置相容。

> 橫切關注點排程依依賴：auth/RBAC→Phase 3（角色是審核分流前置，Phase 0–2 用 dev/guest 身分）；可觀測性→Phase 2 基礎+Phase 5 完整；編排→Phase 2 擴充就緒+Phase 5 實作。

> **關鍵路徑：**「伺服器下發腳本 → 場景切換」與「Layer 2 API 原語設計／執行位置」。先鎖定 Quest 3 單一裝置完成 Phase 0+1 prototype。
>
> **MVP 建議：** 先砍掉 Layer 2、WebRTC 語音、跨裝置相容，完成「AI 出 Layer 1 → 審核 → 多人下發 → 同步切換（含資產預載）」完整鏈路，再投入 Layer 2。

## 開發與自我驗證工作模式

每個模組都要能**自我驗證**：寫程式碼 → 寫同位測試 → 跑 `npm run verify` 直到全綠，才算交付。

**指令**
- `npm run verify` — typecheck + 測試，提交任何模組前必須全綠（CI 與本機的單一事實來源）。
- `npm run typecheck` — 只跑 `tsc --noEmit`。
- `npm test` / `npm run test:watch` — 跑一次／監看模式。
- `npm run coverage` — 覆蓋率報告，門檻 lines/functions/statements 90%、branches 85%（見 `vitest.config.ts`）。

**模組慣例**
- 一個模組一個資料夾於 `src/<module>/`，原始碼與測試**同位**（`x.ts` 配 `x.test.ts`）。
- **Schema 單一來源**：以 Zod 定義資料契約，TS 型別一律用 `z.infer` 推導，禁止手寫平行型別（避免漂移）。
- 驗證器回傳**型別化 Result**（`{ ok: true, ... } | { ok: false, issues }`），不要丟例外當控制流。
- 結構檢查交給 Zod，跨欄位語意（唯一性、引用完整性…）交給驗證器；錯誤帶 dotted path 方便定位。
- 偏好純邏輯、不依賴 XR 硬體的模組優先實作，最大化可測性；以 `src/scene-schema` + `src/validation` 為新模組範本。
- 嚴格 TS 已開（`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`）；型別匯入用 `import type`，相對匯入帶 `.js` 副檔名。

## 功能需求編號對照

規格書以編號追蹤需求，提交相關工作時請引用：
- `FR-E*` 編輯器前台、`FR-S*` 後端、`FR-A*` AI 引擎、`FR-X*` XR 客戶端、`FR-R*` 審核流程、`FR-AS*` 資產管線。

## 未決事項

XR Runtime 最終選型、Layer 2 沙箱語言、Layer 2 API 原語清單、資產 CDN／下發策略、AI 模型／配額策略、Room 人數上限與水平擴充方案。詳見規格書第 8 節。
