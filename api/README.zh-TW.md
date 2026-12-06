# Toast(e)ism｜REST API 使用指南（繁體中文）

API 契約 v1 · Worker v0.2 開發版 · 2026-11-30

> 狀態：開發者回報六個公開 GET 端點已於 Cloudflare 實測成功。POST／PATCH／Batch 已實作且通過模擬測試，但寫入憑證與真實寫入尚未驗收。永久刪除預設停用；議題刪除不支援。TouchDesigner 實機及離線流程尚待測試。此文件供團隊預覽，非正式上線驗收證明。

## 1. 快速開始

API Base URL：
```text
https://toasteism-rest-api.misosir00177.workers.dev
```

在瀏覽器開啟 [議題清單](https://toasteism-rest-api.misosir00177.workers.dev/api/v1/topics)，或使用 HTTP 工具。公開 GET 不需要 Token。回傳 JSON（UTF-8）；不需直接連接 Firebase。不要將任何服務帳戶私鑰交給客戶端。

## 2. API 清單

下表路徑均以 `/api/v1` 為前綴。

| Method | 路徑 | 功能 | 權限與狀態 |
|---|---|---|---|
| GET | /health | Worker 存活檢查，不代表資料庫正常 | 公開，已回報實測 |
| GET | /topics | 議題 ID、名稱清單 | 公開，已回報實測 |
| GET | /topics/:id | 指定議題全部啟用內容 | 公開，已回報實測 |
| GET | /snapshot | 全部議題及啟用內容 | 公開，已回報實測 |
| GET | /content-items | 全部啟用內容；可按議題篩選 | 公開，已回報實測 |
| GET | /content-items/:id | 單筆啟用內容 | 公開，已回報實測 |
| POST | /topics | 新增議題 | 寫入 Token，待實測 |
| PATCH | /topics/:id | 修改議題名稱 | 寫入 Token，待實測 |
| POST | /content-items | 新增單筆內容 | 寫入 Token，待實測 |
| PATCH | /content-items/:id | 更新單筆內容 | 寫入 Token，待實測 |
| POST | /content-items/batch | 批次新增 | 寫入 Token，待實測 |
| PATCH | /content-items/batch | 批次更新 | 寫入 Token，待實測 |
| DELETE | /content-items/:id | 永久刪除內容 | 寫入 Token＋額外設定，預設停用 |
| DELETE | /topics/:id | 刪除議題 | 不支援，405 |

`:id` 是路徑參數，必須替換為實際 ID，不可連同冒號傳入。以下所有資料與 ID 均為示意，不是正式資料。

## 3. 讀取資料（GET）

### 議題清單

`GET /api/v1/topics`

```json
{"schemaVersion":1,"topics":[{"topicId":"ai-menu","name":"AI 菜單"}]}
```

### 一次取得某議題的所有啟用內容

`GET /api/v1/topics/ai-menu`

```json
{
  "schemaVersion": 1,
  "topicId": "ai-menu",
  "generatedAt": "2026-11-30T00:00:00.000Z",
  "items": [
    {"id":"example-001","text":"節省製作成本","sizeLevel":3,"baseWeight":0.8}
  ]
}
```

已支援批次讀取，不需要逐筆呼叫。不存在的議題回傳 404，空議題回傳空 items 陣列。

### 完整快照

`GET /api/v1/snapshot`

```json
{
  "schemaVersion":1,
  "generatedAt":"2026-11-30T00:00:00.000Z",
  "topics":[
    {"topicId":"ai-menu","name":"AI 菜單","items":[{"id":"example-001","text":"節省製作成本","sizeLevel":3,"baseWeight":0.8}]}
  ]
}
```

### 內容清單及單筆內容

`GET /api/v1/content-items?topicId=ai-menu`（topicId 可省略）

```json
{"schemaVersion":1,"items":[{"id":"example-001","topicId":"ai-menu","text":"節省製作成本","sizeLevel":3,"baseWeight":0.8}]}
```

`GET /api/v1/content-items/example-001` 回傳 `{"schemaVersion":1,"item":{...}}`。

一般 GET 不回傳停用內容或 isActive 欄位；單筆停用內容回傳 404。只有上述兩個 content-items GET 可以加上 `includeInactive=true` 並提供有效寫入 Token，才會包含停用內容與 isActive。此受保護讀取尚未實測。

## 4. 欄位定義

| 欄位 | 型別 | 說明 |
|---|---|---|
| topicId | string | 議題固定 ID；小寫英數與連字號，如 ai-menu |
| name | string | 議題顯示名稱，1–60 |
| id | string | 內容固定 ID，由後端生成 UUID 或新增時指定 |
| text | string | 展示文字，1–120 |
| sizeLevel | integer | 字級 1、2、3 |
| baseWeight | number | 人工設定的基礎權重，0–1；不等於實際觀眾互動頻率 |
| isActive | boolean | true 啟用、false 停用 |
| schemaVersion | integer | 資料契約版本，目前為 1 |
| generatedAt | string | API 產生資料的 UTC ISO 8601 時間 |

名稱與文字的限制按 UTF-16 code units 計算。新增 ID 最多 128 字元；內容 ID 以英數開頭，可包含底線或連字號，batch 為保留字。createdAt、updatedAt 由 Firestore 自動管理，不可由 API 客戶端直接修改。

## 5. 新增及更新（待實機驗收）

POST/PATCH 請求需要：
```http
Authorization: Bearer <API_WRITE_TOKEN>
Content-Type: application/json
```

Token 僅提供獲授權的管理端，不可放入公開前端、共享 .toe、Git 或團隊文件。下列範例不包含真實 Token。

| Method / Path（相對 /api/v1） | JSON Body |
|---|---|
| POST /topics | `{"topicId":"ai-menu","name":"AI 菜單"}` |
| PATCH /topics/ai-menu | `{"name":"AI 生成菜單"}` |
| POST /content-items | `{"topicId":"ai-menu","text":"測試文字","sizeLevel":2,"baseWeight":0.5,"isActive":true}` |
| PATCH /content-items/example-001 | `{"baseWeight":0.6}` |

POST 內容需提供所有五個業務欄位，id 選填。PATCH 只修改傳入的欄位，至少一個。議題 PATCH 只接受 name。不存在的目標議題不可作為新內容的 topicId。

日常移除內容請使用 `PATCH {"isActive":false}`，可再設 true 恢復。不要直接永久刪除議題。新增議題無刪除 API，因此測試應用獨立測試資料庫或先核准測試議題的保留方式。

### 批次新增

`POST /api/v1/content-items/batch`

```json
{"items":[
  {"id":"import-001","topicId":"ai-menu","text":"測試甲","sizeLevel":2,"baseWeight":0.4,"isActive":true},
  {"id":"import-002","topicId":"ai-menu","text":"測試乙","sizeLevel":1,"baseWeight":0.6,"isActive":true}
]}
```

### 批次更新

`PATCH /api/v1/content-items/batch`

```json
{"items":[
  {"id":"import-001","changes":{"baseWeight":0.6}},
  {"id":"import-002","changes":{"isActive":false}}
]}
```

單批 1–20 筆，不可重複 ID；整批使用 Firestore 原子提交。寫入成功回傳 success、id/topicId 或 ids/count、commitTime。新增為 201，更新為 200。若逾時，寫入結果可能不確定；請先核對資料再重試，避免重複建立。建議批次新增指定穩定 ID，避免重試造成重複。

## 6. 常見 HTTP Status

| Status | 意義 |
|---|---|
| 200 / 201 | 成功讀取或更新／新增 |
| 400 | 欄位、參數或 JSON 無效 |
| 401 | 缺少或錯誤的 Token（已設定寫入 Token 時） |
| 403 | 永久刪除未啟用 |
| 404 | 路徑、議題或內容不存在；公開讀取也可能是內容停用 |
| 405 | 不支援的 HTTP Method |
| 409 | 寫入衝突或存在性條件不符合 |
| 413 / 415 | Body 超過 64 KiB／需 application/json |
| 502 | 上游錯誤或資料格式異常 |
| 503 | 尚未完成環境設定或超過查詢上限 |

錯誤回應為 `{"error":"ERROR_CODE"}`。若遇到 502，提供時間、端點、錯誤碼給維護者；不要提供私鑰或 Authorization header。

## 7. TouchDesigner 整合（待實機測試）

### 最簡單的讀取測試

建立 Web Client DAT，設定 GET 與 URL（先測 /api/v1/topics，再測指定議題）。正常讀取不用 Authorization。檢查回傳 JSON、中文文字、ID、字級與權重。實際 UI 欄位和 callback 依 TD 版本調整，尚未在 .toe 驗證。

### 正式整合建議：啟動＋事件更新＋離線快取

已提供 [Python 參考 client](../examples/td_api_client.py)（標準函式庫）。將檔案放在可 import 的目錄，以專案實際路徑指定快取與預設 JSON，使用 `TDClient`：

```python
from td_api_client import TDClient

client = TDClient(
    cache_path="cache/toasteism-snapshot.json",
    default_path="data/default-snapshot.json",
    base_url="https://toasteism-rest-api.misosir00177.workers.dev",
)
future = client.start_sync()
```

由 TD 主執行緒的 Timer/Execute DAT 輪詢 future.done()，完成後檢查 future.result()，不要在主執行緒等待網路。同步中再次呼叫會回傳 None。使用 client.get_topic(topic_id) 或 get_snapshot() 讀取資料，在安全互動邊界套用。事件時呼叫 refresh_topic(topic_id)，結束時 close()。上面路徑是示意，預設 JSON 需由團隊另外準備並確認有效，不可把範例當正式展覽資料。

### 實機驗收清單

- [ ] Web Client DAT 公開 GET 成功，JSON 能解析。
- [ ] 啟動時全量 snapshot，同步後內容正確。
- [ ] 互動事件刷新指定議題，不阻塞畫面、不破壞當前體驗。
- [ ] 管理端更新後重新同步，資料正確更新；停用內容消失。
- [ ] 斷網時使用最後成功快取；重啟後仍可讀取快取。
- [ ] 無快取時使用已驗證的預設資料；兩者都無效時明確顯示不可用狀態。
- [ ] 網路恢復後重新同步；錯誤 JSON/502 不覆蓋舊快取。
- [ ] 重複觸發不產生重疊請求；空議題可處理。
- [ ] 寫入功能若有 TD 實際需求，另驗收安全憑證注入，不保存於共享 .toe。

## 8. 維護注意事項

前端 Firebase Hosting、Firestore 與 Cloudflare Worker 分開運作。一般 GET 無 Token，僅公開允許曝光的資料；Firestore 私鑰僅在 Worker Secret。寫入身分與讀取身分分開；服務帳戶 IAM 不受 Firebase Security Rules 保護，需最小權限。現有查詢上限 5000 筆，snapshot 非交易一致性，尚無 edge cache 或 API rate limit；正式公開前確認資料可公開、額度與防濫用措施。

維護與部署請參考 [英文 README](README.md) 及 [開發分支](https://github.com/misosir00177/Toasteism_WordsDatabase/tree/feat/rest-api)。英文 README 的初始未部署描述較舊，以本頁驗收狀態與實際部署紀錄為準。
