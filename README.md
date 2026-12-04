# AI 測試沙盒

在同一個畫面並排測試 **ChatGPT (OpenAI)**、**Gemini (Google)**、**Claude (Anthropic)** 的網頁工具。純前端、無後端，部署在 Firebase Hosting。

## 功能

- **並排比較**：同一個提示詞同時送給多個模型；每欄左上角的勾選框決定這次要送給誰，可新增／複製／移除欄位，同一家也可以開多欄比較不同模型
- **選模型**：輸入 API Key 後按「測試並載入模型」，會從各家 API 抓最新的模型清單；也可以直接手打任何模型 ID
- **串流輸出**：逐字顯示，並記錄首字時間、總時間、輸入／輸出 tokens、tok/s
- **調參數**：System prompt、Temperature（可關閉改用模型預設值）、Max tokens
- **繪圖**：選 ChatGPT 的 `gpt-image-*` 或 Gemini 的 `*-image` 模型（欄位會出現 🎨 繪圖標籤）就會回傳圖片；可在「參數」設定比例與品質、點圖放大下載；接著輸入修改指令會以上一張圖為基礎修改，附上圖片則以附圖修改
- **上傳圖片**：點 🖼、直接貼上，或拖曳到畫面上；大圖會自動縮到長邊 1568px
- **多輪對話**：每欄各自保留上下文；出錯的那一輪不會被帶進下一輪
- **對話紀錄**：自動存在瀏覽器（文字在 local storage、圖片在 IndexedDB），可匯出成 Markdown／JSON、匯入 JSON
- **停止**：可隨時中斷所有正在產生的回覆

## 資料與安全

- API Key、對話紀錄、參數**只存在使用者自己瀏覽器的 local storage**，請求直接從瀏覽器送到 OpenAI／Google／Anthropic，不經過任何中間伺服器
- 任何能在你的瀏覽器上執行 JavaScript 的東西（例如惡意擴充功能）都能讀到 local storage，建議為這個工具另外建立有額度上限的 API Key
- 設定視窗裡的「清除本機所有資料」可以一鍵清空

## 專案結構

```
public/            ← Firebase Hosting 部署的內容
  index.html
  styles.css
  app.js           ← 介面、狀態、對話紀錄
  providers.js     ← 三家 API 的串流呼叫與模型清單
firebase.json
.firebaserc
.github/workflows/
  firebase-deploy.yml    ← push 到 main 時自動部署
  firebase-preview.yml   ← 開 PR 時部署預覽網址（7 天後失效）
```

## 透過 GitHub 自動部署到 Firebase（只需設定一次）

1. **Firebase 專案**：到 <https://console.firebase.google.com> 建立或選擇專案，記下「專案 ID」
2. **建立服務帳號金鑰**：Google Cloud Console → IAM 與管理 → 服務帳號 → 建立服務帳號，角色給 **Firebase Hosting 管理員**（Firebase Hosting Admin），以及部署 action 需要的 **API Keys 檢視者**、**服務帳號使用者**（要用 PR 預覽網址的話，再加 **Firebase Authentication 管理員**）；建立後在「金鑰」分頁新增一把 JSON 金鑰並下載
   - 或在本機執行 `firebase init hosting:github`，會自動幫你建立服務帳號並寫入 GitHub Secret
3. **GitHub repo 設定**（Settings → Secrets and variables → Actions）
   - **Secrets** 分頁新增 `FIREBASE_SERVICE_ACCOUNT_AI_SANDBOX_DAEEB`（`firebase init hosting:github` 會自動建立這個名稱），內容貼上整份 JSON 金鑰
4. 把程式碼 push 到 `main`，Actions 跑完後網站就會出現在 `https://ai-sandbox-daeeb.web.app`（專案 ID 已寫在 `.firebaserc` 與 workflow 中）

之後每次 push 到 `main` 都會自動重新部署。

## 本機預覽

```bash
cd public && python3 -m http.server 8080
# 打開 http://localhost:8080
```

或使用 Firebase CLI：`firebase emulators:start --only hosting`
