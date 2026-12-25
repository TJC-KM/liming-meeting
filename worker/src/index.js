// Cloudflare Worker：教會聚會紀錄系統 API
//
// 三組功能：
// 1. Notion proxy（既有）：列出聚會、取單一聚會詳細
// 2. Drive 列檔：按年月查詢音檔
// 3. 音檔處理：Drive download → Gemini → Notion 寫入
//
// Secrets（在 Cloudflare Dashboard 設定）：
//   SERVICE_ACCOUNT_KEY    Google Cloud Service Account JSON 完整內容
//   NOTION_TOKEN           Notion Integration Token
//   NOTION_DATABASE_ID     聚會紀錄 Database ID
//   GEMINI_API_KEY         Gemini API Key
//   GEMINI_API_KEY_BOOST   (選) 加速輪專用的 Gemini API Key（另一個 Google 專案的），沒設就用 GEMINI_API_KEY
//   DRIVE_FOLDER_ID        Drive 錄音資料夾 ID
//   ALLOWED_ORIGIN         (選) 限制 CORS 來源

const NOTION_VERSION = '2022-06-28';
const NOTION_API = 'https://api.notion.com/v1';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // 台北 UTC+8

// 聚會類型只是「標籤」＋預設時間，不是過濾條件 —— 一週七天都要有，parseFilename 永遠不會回 null 的 type。
// （曾經只有二、三、五、六、日，週一／週四的佈道會錄音從 2020 年起一直沒顯示在網站上）
// 週三查經（社青線上）實際是晚上 8 點 —— 2026-10-22 使用者確認，原本寫 19:30 是錯的。
// 已經寫進 Notion 的舊紀錄維持 19:30，只有之後新建的用這個時間。
const STUDY_MEETING_TIME = '20:00';

const TYPE_TIMES = {
  '週一晚間': [19, 30],
  '週二晚間': [19, 30],
  '週三晚間': [20, 0],
  '週四晚間': [19, 30],
  '週五晚間': [19, 30],
  '安息日上午': [9, 30],
  '安息日下午': [19, 30],
  '週日聚會': [10, 0],
};

// =============================================================================
// Worker 入口
// =============================================================================

export default {
  // 每日排程：處理近 2 天上傳、Notion 還沒紀錄的音檔
  async scheduled(event, env, ctx) {
    const slot = taipeiSlot(event.scheduledTime);
    // 不是原本四個時段的，都是加速輪（見 runBoost）
    if (!REGULAR_SLOTS.includes(slot)) {
      ctx.waitUntil(runBoost(env, { slot, nowMs: event.scheduledTime }));
      return;
    }
    ctx.waitUntil(runDailyProcess(env, {
      slot: slot,
      studyFirst: STUDY_SLOTS.includes(slot),
      studyCatchup: STUDY_CATCHUP_SLOTS.includes(slot),
    }));
  },

  async fetch(request, env, ctx) {
    const origin = env.ALLOWED_ORIGIN || '*';

    if (request.method === 'OPTIONS') {
      return cors(new Response(null, { status: 204 }), origin);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '');
    const params = url.searchParams;

    try {
      // -- Notion proxy --
      // /meetings?from=YYYY-MM-DD&to=YYYY-MM-DD → 只查該區間（前端依目前檢視的月份／週／年載入）
      // 不帶參數 → 全部（cron 的錄音 dedup、舊版前端用）
      if (path === '/meetings' && request.method === 'GET') {
        const from = params.get('from'), to = params.get('to');
        const range = (from || to) ? { from, to } : null;
        if (range && !(/^\d{4}-\d{2}-\d{2}$/.test(from || '') && /^\d{4}-\d{2}-\d{2}$/.test(to || ''))) {
          return cors(json({ error: 'from / to 需為 YYYY-MM-DD' }, 400), origin);
        }
        return cors(json(await listMeetings(env, range)), origin);
      }
      // 全部紀錄的 fileId 清單（前端去重用，輕量 + KV 快取），見 getMeetingsIndex
      if (path === '/meetings/index' && request.method === 'GET') {
        return cors(json(await getMeetingsIndex(env)), origin);
      }
      const meetingMatch = path.match(/^\/meetings\/([0-9a-f-]{32,36})$/i);
      if (meetingMatch && request.method === 'GET') {
        return cors(json(await getMeeting(env, meetingMatch[1])), origin);
      }

      // -- Drive list --
      if (path === '/drive/list' && request.method === 'GET') {
        const year = parseInt(params.get('year'), 10);
        const month = parseInt(params.get('month'), 10);
        return cors(json(await listDriveFiles(env, year, month)), origin);
      }

      // -- Study list (掃描所有預查文件，回傳估計日期) --
      // 不讀內容，只用 filename + createdTime → 下個週三推估
      if (path === '/study/list' && request.method === 'GET') {
        return cors(json(await handleStudyList(env)), origin);
      }

      // -- Study process (處理單篇預查) --
      // 完整讀取內容、偵測日期、寫入 Notion
      if (path === '/study/process' && (request.method === 'POST' || request.method === 'GET')) {
        const fileId = params.get('fileId');
        if (!fileId) return cors(json({ error: 'fileId required' }, 400), origin);
        const overwrite = params.get('overwrite') === '1';
        const requireContentDate = params.get('requireContentDate') === '1';
        const dateOverride = params.get('date') || null;
        return cors(json(await processSingleStudyDoc(env, fileId, overwrite, requireContentDate, dateOverride)), origin);
      }

      // -- 把指定檔案搬進「同一個父資料夾底下的子資料夾」（整理重複檔用）--
      // 只改 parents，不刪檔、可逆。子資料夾不存在就建立。
      // dryRun=1（預設）只回報計畫，要真的搬必須明確帶 apply=1。
      if (path === '/admin/move-to-subfolder' && request.method === 'POST') {
        const parentId = params.get('parentId');
        const folderName = params.get('folderName') || '_重複備份';
        const fileIds = (params.get('fileIds') || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!parentId || !fileIds.length) {
          return cors(json({ error: 'parentId 與 fileIds 為必填' }, 400), origin);
        }
        if (!folderName.startsWith('_')) {
          return cors(json({ error: '子資料夾名稱必須以底線開頭（掃描時才會被略過）' }, 400), origin);
        }
        const apply = params.get('apply') === '1';
        return cors(json(await moveFilesToSubfolder(env, parentId, folderName, fileIds, apply)), origin);
      }

      // -- 把指定檔案移到 Drive 垃圾桶 --
      // 錄音掃描（listAllAudioCandidates）是「副檔名 OR」跨整棵樹、不看資料夾，
      // 只有 `trashed = false` 擋得住 → 要讓重複錄音不再被掃到，只能 trash。
      // 用 PATCH trashed:true（非 DELETE）—— SA 對共用雲端硬碟通常沒有永久刪除權限，
      // 而且垃圾桶保留 30 天，誤刪可還原。
      if (path === '/admin/trash-files' && request.method === 'POST') {
        const fileIds = (params.get('fileIds') || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!fileIds.length) return cors(json({ error: 'fileIds 為必填' }, 400), origin);
        if (params.get('apply') !== '1') {
          return cors(json({ dryRun: true, count: fileIds.length, fileIds,
                             note: '未實際丟垃圾桶。要執行請加 apply=1' }), origin);
        }
        const token = await getGoogleAccessToken(env);
        const trashed = [], failed = [];
        for (const id of fileIds) {
          try {
            const r = await fetch(`${DRIVE_API}/files/${id}?fields=id,name&supportsAllDrives=true`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ trashed: true }),
            });
            if (!r.ok) { failed.push({ id, error: `${r.status}: ${(await r.text()).substring(0, 120)}` }); continue; }
            trashed.push(await r.json());
          } catch (e) { failed.push({ id, error: e.message }); }
        }
        console.log(`[trash] ${trashed.length} 個已丟垃圾桶，失敗 ${failed.length}`);
        return cors(json({ trashedCount: trashed.length, failedCount: failed.length, trashed, failed }), origin);
      }

      // -- 批次改檔名 --
      // body: [{ fileId, name }, ...]　apply=1 才真的改，否則只回報計畫。
      // 預查的 topic/speaker 是從檔名解析的，所以整理檔名要在轉檔「之前」做。
      // ⚠️ free tier 每次 invocation 限 50 subrequest → 呼叫端請自行分批（建議 ≤30 筆）。
      if (path === '/admin/rename-files' && request.method === 'POST') {
        let items;
        try { items = await request.json(); } catch (e) { items = null; }
        if (!Array.isArray(items) || !items.length) {
          return cors(json({ error: 'body 需為 [{fileId,name}] 陣列' }, 400), origin);
        }
        if (items.length > 40) {
          return cors(json({ error: `一次最多 40 筆（收到 ${items.length}），請分批` }, 400), origin);
        }
        if (params.get('apply') !== '1') {
          return cors(json({ dryRun: true, count: items.length, items,
                             note: '未實際改名。要執行請加 apply=1' }), origin);
        }
        const token = await getGoogleAccessToken(env);
        const renamed = [], failed = [];
        for (const it of items) {
          if (!it || !it.fileId || !it.name) { failed.push({ item: it, error: '缺 fileId 或 name' }); continue; }
          try {
            const r = await fetch(`${DRIVE_API}/files/${it.fileId}?fields=id,name&supportsAllDrives=true`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: it.name }),
            });
            if (!r.ok) { failed.push({ fileId: it.fileId, error: `${r.status}: ${(await r.text()).substring(0, 120)}` }); continue; }
            renamed.push(await r.json());
          } catch (e) { failed.push({ fileId: it.fileId, error: e.message }); }
        }
        console.log(`[rename] ${renamed.length} 個已改名，失敗 ${failed.length}`);
        return cors(json({ renamedCount: renamed.length, failedCount: failed.length, renamed, failed }), origin);
      }

      // -- 依「目前的 Drive 檔名」重新同步 Notion 的聚會主題／講員 --
      // 只更新這兩個屬性，不重新抽取內文、不動日期、不重建 blocks。
      // 用途：已轉檔的文件事後改了檔名，Notion 的主題不會自動跟著變
      //（topic/speaker 是轉檔當下寫入的），用這支把兩邊拉回一致。
      if (path === '/admin/resync-study-meta' && request.method === 'POST') {
        const fileId = params.get('fileId');
        if (!fileId) return cors(json({ error: 'fileId required' }, 400), origin);
        return cors(json(await resyncStudyMeta(env, fileId, params.get('apply') === '1')), origin);
      }

      // -- Study sync (批次處理：保留用於初次匯入歷史) --
      if (path === '/study/sync' && (request.method === 'POST' || request.method === 'GET')) {
        const limit = parseInt(params.get('limit') || '8', 10);
        return cors(json(await handleStudySync(env, limit)), origin);
      }

      // -- Study cleanup (掃描並刪除 _temp_study_* 殘留檔) --
      if (path === '/study/cleanup' && (request.method === 'POST' || request.method === 'GET')) {
        return cors(json(await cleanupStudyTempFiles(env)), origin);
      }

      // -- Admin: 封存指定 Notion 頁面（清理重複 / 錯誤條目用）--
      if (path === '/admin/archive' && (request.method === 'POST' || request.method === 'GET')) {
        const pageId = params.get('pageId');
        if (!pageId) return cors(json({ error: 'pageId required' }, 400), origin);
        try {
          await archiveNotionPage(env, pageId);
          return cors(json({ success: true, pageId }), origin);
        } catch (e) {
          return cors(json({ success: false, error: e.message }), origin);
        }
      }

      // -- Audio stream (代理 Drive 錄音檔，給 native <audio> 用，支援 Range seeking) --
      if (path === '/audio' && (request.method === 'GET' || request.method === 'HEAD')) {
        const fileId = params.get('fileId');
        if (!fileId) return cors(json({ error: 'fileId required' }, 400), origin);
        return handleAudioStream(env, fileId, request, origin);
      }

      // -- Admin: 手動匯入安排表（?year=&month= 省略就是當月）--
      // 平常 cron 每天會自己跑，這個是用來臨時重匯與檢查解析結果
      if (path === '/admin/import-schedule' && (request.method === 'POST' || request.method === 'GET')) {
        const now = new Date(Date.now() + TZ_OFFSET_MS);
        const y = parseInt(params.get('year') || '', 10) || now.getUTCFullYear();
        const m = parseInt(params.get('month') || '', 10) || (now.getUTCMonth() + 1);
        return cors(json(await importSchedule(env, y, m)), origin);
      }

      // -- Admin: 補抽問題討論到試算表（?id=<Notion 頁面 ID> 或 ?month=YYYY-MM；dry=1 只看、force=1 重抽）--
      if (path === '/admin/extract-questions' && (request.method === 'POST' || request.method === 'GET')) {
        return cors(json(await handleExtractQuestions(env, params)), origin);
      }

      // -- Admin: 檢查資料試算表連得到、工作表齊不齊（第一次設定時用）--
      if (path === '/admin/data-sheet' && request.method === 'GET') {
        try {
          const tabs = await ensureDataSheetTabs(env);
          const schedule = await readDataTab(env, 'schedule', true);
          const questions = await readDataTab(env, 'questions', true);
          return cors(json({ ok: true, sheetId: dataSheetId(env), tabs, rows: { schedule: schedule.length, questions: questions.length } }), origin);
        } catch (e) {
          return cors(json({ ok: false, sheetId: dataSheetId(env), error: e.message }), origin);
        }
      }

      // -- Admin: 手動觸發 daily process（同步等結果）--
      // ?limit=N 暫時覆寫 QUOTA_PER_RUN
      if (path === '/admin/run-daily' && (request.method === 'POST' || request.method === 'GET')) {
        const limit = params.get('limit');
        const envOverride = limit ? Object.assign({}, env, { QUOTA_PER_RUN: limit }) : env;
        const result = await runDailyProcess(envOverride);
        return cors(json(result || { ok: true }), origin);
      }

      // -- Admin: 加速輪（見 runBoost）。dry=1 只看會挑哪一份；force=1 不看時段馬上跑一份
      //    （每天上限、配額用完照樣擋，會真的轉檔、寫 Notion，HTTP 要等 1～3 分鐘）--
      if (path === '/admin/run-boost' && (request.method === 'POST' || request.method === 'GET')) {
        const dry = params.get('dry') === '1';
        const force = params.get('force') === '1';
        if (!dry && !force) return cors(json({ error: '要帶 dry=1（只看會挑哪一份）或 force=1（馬上跑一份）' }, 400), origin);
        return cors(json(await runBoost(env, { dry, force })), origin);
      }

      // -- Admin: 加速輪紀錄。?date=YYYY-MM-DD 台北日期（預設今天）；?pt=YYYY-MM-DD 太平洋日期，
      //    pt=last 是剛結束的那一天（Gemini 額度的一天，台北前一天 16:00 到當天 16:00，夏天 15:00）。
      //    每天 16:17 的回報讀 pt=last --
      if (path === '/admin/boost-log' && request.method === 'GET') {
        if (!env.PROCESS_QUEUE) return cors(json({ error: 'KV PROCESS_QUEUE 未設定' }, 500), origin);
        let pt = params.get('pt');
        if (pt === 'last') pt = shiftDate(pacificParts(Date.now()).date, -1);
        const date = pt ? null : (params.get('date') || taipeiDate(Date.now()));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(pt || date)) return cors(json({ error: 'date／pt 需為 YYYY-MM-DD（pt 也可以是 last）' }, 400), origin);
        const dailyMax = await configInt(env, 'boost_daily_max', BOOST_DAILY_MAX_DEFAULT);
        const attemptsMax = await configInt(env, 'boost_daily_attempts', BOOST_DAILY_ATTEMPTS_DEFAULT);
        const files = (await env.PROCESS_QUEUE.get(BOOST_FILES_KEY, 'json')) || {};
        let runs, ptDays;
        if (pt) {
          const d = await getBoostPt(env, pt);
          runs = d.runs;
          ptDays = [boostPtSummary(d, dailyMax, attemptsMax)];
        } else {
          // 台北的一天橫跨兩個太平洋日期：下午（重置前）屬於前一天，16:00 以後屬於當天
          const [a, b, legacy] = await Promise.all([
            getBoostPt(env, shiftDate(date, -1)), getBoostPt(env, date),
            env.PROCESS_QUEUE.get(`boost:day:${date}`, 'json'),   // 2026-12-23 下午以前的舊格式
          ]);
          const old = ((legacy && legacy.runs) || []).map(r => Object.assign({ tpDate: date, kind: r.ok ? undefined : (/忙線/.test(r.error || '') ? 'busy' : 'gemini') }, r));
          runs = old.concat(a.runs, b.runs).filter(r => r.tpDate === date);
          ptDays = [boostPtSummary(a, dailyMax, attemptsMax), boostPtSummary(b, dailyMax, attemptsMax)];
        }
        return cors(json({
          date: date || undefined, pt: pt || undefined,
          count: runs.length,                                  // 試了幾次
          ok: runs.filter(r => r.ok).length,                   // 成功幾份
          busy: runs.filter(r => r.kind === 'busy').length,    // 忙線幾次（程式不算次數；Gemini 其實會算一部分）
          used: runs.filter(r => r.counted).length,            // 用到 Gemini 額度幾次
          quotaOut: runs.some(r => r.kind === 'quota'),
          ownKey: !!env.GEMINI_API_KEY_BOOST,                  // 現在有沒有設加速輪專用金鑰
          runs, ptDays,
          failedTotal: Object.values(files).filter(x => x.failed).length,   // 加速輪不再碰、交回原本排程的
          busyFiles: Object.values(files).filter(x => !x.failed && x.busy).length,
        }), origin);
      }

      // -- Drive queue (把 fileId 寫入 KV，等排程處理) --
      // 聚會日期記在 KV metadata：排程照它新到舊處理（queueOrder），list 就拿得到，不用逐筆 get
      if (path === '/drive/queue' && (request.method === 'POST' || request.method === 'GET')) {
        const fileId = params.get('fileId');
        if (!fileId) return cors(json({ error: 'fileId required' }, 400), origin);
        if (!env.PROCESS_QUEUE) return cors(json({ error: 'KV PROCESS_QUEUE 未設定' }, 500), origin);
        let date = '';
        try {
          const meta = await getDriveFileMeta(env, fileId);
          const parsed = parseFilename(meta.name, meta.createdTime);
          if (parsed) date = parsed.dateStr;
        } catch (e) {
          console.warn(`[queue] 讀不到 ${fileId} 的檔名，排在最後: ${e.message}`);
        }
        const key = `audio:${fileId}`;
        const kvList = await env.PROCESS_QUEUE.list({ prefix: 'audio:' });
        const me = { name: key, metadata: { date } };
        const position = kvList.keys.filter(k => k.name !== key && queueOrder(k, me) < 0).length;
        await env.PROCESS_QUEUE.put(key, JSON.stringify({
          fileId,
          date,
          queuedAt: new Date().toISOString(),
        }), { expirationTtl: 7 * 24 * 60 * 60, metadata: { date } });
        console.log(`[queue] fileId=${fileId}（${date || '日期不明'}）已加入 KV 排隊，前面 ${position} 份`);
        return cors(json({ success: true, queued: true, fileId, date, position }), origin);
      }

      // -- Drive process (Gemini + Notion) --
      // 同步處理：跟 LimingUploader 對齊，client 等到底
      // 若 Gemini 超過 ~30s wall clock 會收到 524；不過 LimingUploader 證明
      // 輸出較短的情況下成功率夠高
      if (path === '/drive/process' && (request.method === 'POST' || request.method === 'GET')) {
        let payload = {
          date: params.get('date'),
          type: params.get('type'),
          fileId: params.get('fileId'),
        };
        if (!payload.date && !payload.fileId && request.method === 'POST') {
          try { payload = await request.json(); } catch (e) { /* 留空 query params */ }
        }
        // === Placeholder pattern ===
        // 1. 同步：resolve fileId → dedup → 建 Notion placeholder（狀態=處理中）
        // 2. 回 notionId 給前端立刻 redirect
        // 3. 背景：跑 processAudio，整路 update 該 page 的狀態（下載中 / AI 分析中 / 整合中 / 寫入內容 / 草稿）
        //    失敗則 markPageFailed 寫入錯誤訊息
        try {
          let fileId = payload.fileId;
          // 沒 fileId 就用 date+type 找
          if (!fileId && payload.date && payload.type) {
            const year = parseInt(payload.date.substring(0, 4), 10);
            const month = parseInt(payload.date.substring(5, 7), 10);
            const list = await listDriveFiles(env, year, month);
            const match = list.files.find(f => f.date === payload.date && f.type === payload.type);
            if (!match) return cors(json({ success: false, error: `找不到對應錄音：${payload.date} ${payload.type}` }, 404), origin);
            fileId = match.id;
            payload.fileId = fileId;
          }
          if (!fileId) return cors(json({ success: false, error: '需要 fileId 或 (date + type)' }, 400), origin);

          // dedup：fileId 已處理過 → 看狀態決定
          //   - '失敗' / '待重試 N/3' → 可重建：archive 舊的，往下建新 placeholder（手動立即重試）
          //   - 其他狀態（處理中 / 草稿 / 已發布…）→ 回既有 notionId 給前端跳過去
          const existing = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
            method: 'POST',
            body: JSON.stringify({ filter: { property: '錄音檔連結', url: { contains: fileId } }, page_size: 5 }),
          }).catch(() => ({ results: [] }));
          const isRetryable = (s) => s === '失敗' || /^待重試/.test(String(s || ''));
          if (existing.results && existing.results.length > 0) {
            // 找第一個「非可重建」的 entry（= 真的在跑 or 已完成）→ 直接回那個
            const live = existing.results.find(p => !isRetryable(p.properties?.['狀態']?.select?.name));
            if (live) {
              return cors(json({ success: true, queued: false, notionId: live.id, alreadyDone: true }), origin);
            }
            // 全部都是失敗/待重試 → archive 它們，繼續建新 placeholder（重試）
            for (const old of existing.results) {
              try { await archiveNotionPage(env, old.id); console.log(`[retry] archive 重建 entry ${old.id.substring(0,8)}`); }
              catch (e) { console.warn(`[retry] archive ${old.id} 失敗: ${e.message}`); }
            }
          }

          // 解析檔名 → 建 placeholder
          const fileMeta = await getDriveFileMeta(env, fileId);
          const parsed = parseFilename(fileMeta.name, fileMeta.createdTime);
          if (!parsed || !parsed.type) {
            return cors(json({ success: false, error: `檔名格式錯誤或無法判斷類型：${fileMeta.name}` }, 400), origin);
          }
          const audioUrl = `https://drive.google.com/file/d/${fileId}/view`;
          const pageId = await createPlaceholderNotionPage(env, parsed, audioUrl);

          // 背景跑 fail-fast；失敗 → 標「待重試 1/3」（cron 之後用全新 invocation 重跑）
          ctx.waitUntil(
            processAudio(env, payload, pageId).catch(async (e) => {
              console.error('[processAudio bg]', e.message);
              await markAfterFailure(env, pageId, 1, e).catch(() => {});
            })
          );
          return cors(json({ success: true, queued: true, notionId: pageId }), origin);
        } catch (e) {
          console.error('[/drive/process prelude]', e.message);
          return cors(json({ success: false, error: e.message }, 500), origin);
        }
      }

      // -- 查經邀請頁（給 LINE 群組分享用）--
      // study.liming-tjc.org 用短網址（/10-29），workers.dev 用 /invite/10-29。
      // 兩者都回傳整頁 HTML（og 標籤直接寫在 head，不用轉址）。
      const invitePath = inviteSubPath(url, path);
      if (invitePath !== null && request.method === 'GET') {
        if (invitePath === '' || /^\d{1,4}-\d{1,2}(-\d{1,2})?$/.test(invitePath)) {
          const page = await renderInvitePage(env, url, invitePath || null);
          return htmlResponse(page.body, page.status);
        }
      }

      // -- Root --
      if (path === '' || path === '/') {
        return cors(json({
          name: 'church-meeting-api',
          routes: ['/meetings', '/meetings/:id', '/drive/list?year=&month=', '/drive/process', '/invite'],
        }), origin);
      }

      return cors(json({ error: 'Not found' }, 404), origin);
    } catch (err) {
      return cors(json({ error: err.message, stack: String(err.stack || '').substring(0, 500) }, 500), origin);
    }
  },
};

// =============================================================================
// 共用工具
// =============================================================================

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function cors(response, origin) {
  const h = new Headers(response.headers);
  h.set('Access-Control-Allow-Origin', origin);
  h.set('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type, Range');
  h.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  if (!h.get('Cache-Control')) h.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, headers: h });
}

function pad2(n) { return String(n).padStart(2, '0'); }

// =============================================================================
// Google Service Account 認證
// =============================================================================

let _tokenCache = null;  // { token, expiresAt }

async function getGoogleAccessToken(env) {
  if (_tokenCache && Date.now() < _tokenCache.expiresAt - 60000) {
    return _tokenCache.token;
  }

  const key = JSON.parse(env.SERVICE_ACCOUNT_KEY);
  const now = Math.floor(Date.now() / 1000);

  const header = b64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64UrlEncode(JSON.stringify({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));

  const signingInput = `${header}.${payload}`;
  const privateKey = await importPrivateKey(key.private_key);
  const signature = await signJWT(signingInput, privateKey);
  const jwt = `${signingInput}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('Google Token 失敗：' + JSON.stringify(data));

  _tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000,
  };
  return data.access_token;
}

function b64UrlEncode(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function importPrivateKey(pem) {
  const pemContent = pem
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s/g, '');
  const der = Uint8Array.from(atob(pemContent), c => c.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function signJWT(input, key) {
  const encoded = new TextEncoder().encode(input);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoded);
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// =============================================================================
// Drive API
// =============================================================================

const AUDIO_EXTS = ['.mp3', '.m4a', '.wav', '.ogg', '.aac'];

// 非講道錄音：網站照常顯示，但 cron 不自動轉檔（婚禮、喪禮、詩班練習…不需要 AI 整理重點）。
// 使用者在 meeting 頁手動按「加入轉錄排隊」仍然會轉 —— 只擋自動，不擋人的明確決定。
// Config Sheet 的 AUTO_SKIP_KEYWORDS（逗號分隔）可覆寫，改完 5 分鐘內生效、不用重新部署。
// 下面只是試算表沒有這一列時的預設值。
// （敬老會、聖餐禮、洗腳禮、信徒會議有證道內容，要轉 —— 2026-09 使用者確認）
const DEFAULT_AUTO_SKIP_KEYWORDS = '婚禮,喪禮,告別式,詩班';

async function getAutoSkipKeywords(env) {
  const raw = await getConfigValue(env, 'AUTO_SKIP_KEYWORDS', DEFAULT_AUTO_SKIP_KEYWORDS);
  return raw.split(/[,，、;；\n]/).map(s => s.trim()).filter(Boolean);
}

function isAutoSkip(name, keywords) {
  return keywords.some(k => name.includes(k));
}

// 檔案大小超出範圍的錄音：網站照常顯示（可播放），cron 不自動轉。
//   上限：Worker 記憶體只有 128MB，大檔是前後各下載 55% 再分段丟 Gemini。
//         成功過最大的是 135.7MB，160MB 就卡死在「AI 分析中（後半）」。
//         2023 年有一批 400～1100MB 的錄音，自動轉只會連續失敗 3 次、白佔 cron 名額。
//   下限：<1MB 不到一分鐘，轉出來幾乎是空的（2026-09-11 一份 0.4MB 的重複上傳就是這樣）。
// Config Sheet 的 max_auto_size_mb / min_auto_size_mb 可覆寫。
const DEFAULT_MAX_AUTO_SIZE_MB = 150;
const DEFAULT_MIN_AUTO_SIZE_MB = 1;

async function getMaxAutoSizeMB(env) {
  const v = parseFloat(await getConfigValue(env, 'max_auto_size_mb', String(DEFAULT_MAX_AUTO_SIZE_MB)));
  return isNaN(v) ? DEFAULT_MAX_AUTO_SIZE_MB : v;
}

async function getAutoSkipRules(env) {
  const minMB = parseFloat(await getConfigValue(env, 'min_auto_size_mb', String(DEFAULT_MIN_AUTO_SIZE_MB)));
  return {
    keywords: await getAutoSkipKeywords(env),
    maxMB: await getMaxAutoSizeMB(env),
    minMB: isNaN(minMB) ? DEFAULT_MIN_AUTO_SIZE_MB : minMB,
  };
}

// 回傳「為什麼不自動轉」，null = 可以自動轉。file 要有 name，size（bytes，Drive 回的是字串）可缺。
function autoSkipReason(file, rules) {
  if (isAutoSkip(file.name, rules.keywords)) return '非講道錄音';
  if (file.size != null && file.size !== '') {
    const mb = Number(file.size) / 1024 / 1024;
    if (mb > rules.maxMB) return `檔案過大（${mb.toFixed(0)}MB）`;
    if (mb < rules.minMB) return `檔案過小（${mb.toFixed(1)}MB）`;
  }
  return null;
}

// 切割門檻：超過此 byte 數的 MP3 會自動切兩半各跑 Gemini，再合併
// 切割閾值預設 40MB，可被 Config Sheet 的 split_threshold_mb 覆寫。
// 整份送時記憶體裡會有兩份錄音（下載的＋上傳用的），40MB 約 80MB，Worker 上限 128MB；理由與實測見 MAINTENANCE.md §3.1
const DEFAULT_SPLIT_THRESHOLD_BYTES = 40 * 1024 * 1024;

// 哪些 mime type 可以安全 byte-切（frame-based codec）
// MP3 / AAC 每 frame 獨立可解碼，切點不對齊只丟 ~26ms
// WAV / M4A / OGG 是 container 格式，byte-切會壞
const SPLITTABLE_MIMES = ['audio/mpeg', 'audio/mp3', 'audio/aac'];

function isAudioFile(name) {
  const lower = name.toLowerCase();
  return AUDIO_EXTS.some(ext => lower.endsWith(ext));
}

async function listDriveFiles(env, year, month) {
  if (!year || !month) throw new Error('需要 year 與 month 參數');

  const token = await getGoogleAccessToken(env);
  const prefix = `${year}-${pad2(month)}-`;

  // Drive 搜尋：名稱前綴 + 未刪除
  // Service Account 只能看到分享給它的資料夾樹，所以不需要額外的父資料夾限制
  const q = `name contains '${prefix}' and trashed = false`;
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,createdTime,modifiedTime,mimeType)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Drive list 失敗 ${res.status}: ${txt.substring(0, 300)}`);
  }
  const data = await res.json();
  const skipRules = await getAutoSkipRules(env);

  const files = (data.files || [])
    .filter(f => isAudioFile(f.name))
    .map(f => {
      const parsed = parseFilename(f.name, f.createdTime);
      const skipReason = autoSkipReason(f, skipRules);
      return {
        autoSkip: !!skipReason,
        autoSkipReason: skipReason,
        id: f.id,
        name: f.name,
        sizeMB: f.size ? +(f.size / 1024 / 1024).toFixed(1) : null,
        modifiedTime: f.modifiedTime,
        createdTime: f.createdTime,
        date: parsed ? parsed.dateStr : null,
        topic: parsed ? parsed.topic : null,
        speaker: parsed ? parsed.speaker : null,
        type: parsed ? parsed.type : null,
        parseable: !!parsed && !!parsed.type,
      };
    });

  return { files, count: files.length };
}

async function downloadDriveFile(env, fileId) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(
    `${DRIVE_API}/files/${fileId}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Drive 下載失敗 ${res.status}: ${txt.substring(0, 300)}`);
  }
  return await res.arrayBuffer();
}

// 區段下載：用 Range header 只抓指定 byte 範圍（避免整顆載入記憶體）
// startByte / endByte 都 inclusive，例如 0~99 = 前 100 bytes
async function downloadDriveFilePart(env, fileId, startByte, endByte) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(
    `${DRIVE_API}/files/${fileId}?alt=media&supportsAllDrives=true`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: `bytes=${startByte}-${endByte}`,
      },
    }
  );
  if (!res.ok && res.status !== 206) {
    const txt = await res.text();
    throw new Error(`Drive Range 下載失敗 ${res.status}: ${txt.substring(0, 300)}`);
  }
  return await res.arrayBuffer();
}

async function getDriveFileMeta(env, fileId) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(
    `${DRIVE_API}/files/${fileId}?fields=id,name,size,createdTime,mimeType&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Drive meta 失敗 ${res.status}: ${txt.substring(0, 300)}`);
  }
  return await res.json();
}

// =============================================================================
// 檔名解析
// =============================================================================

// 錄音檔名 → { 日期、主題、講員、聚會類型 }
//
// ⭐ 原則：**抓得到日期就算可解析**。講員、主題、時段都是盡力而為，抓不到就留空，
//    照樣顯示在網站上、照樣轉檔，錯了再到 Notion 改。
//    舊版要求「講員一定用 (…) 包在最後」「日期一定補零」「只有二三五六日」，
//    結果 126 個真實錄音（佈道會、講員用 - 或 _ 連接、沒寫講員…）一直沒出現在網站上。
//
// 講員的判斷順序：
//   ① 結尾的 (講員)            2026-09-15 真實的信仰（王塞特傳道）
//   ② 結尾的 [_-空白]講員+職稱   2022-02-05 定睛望天-林信得弟兄
//   ③ (講員) 後面還有短尾巴     2020-05-09 腓立比教會 (張超雄傳道)上午
//   ④ 都沒有 → 講員空白         2021-12-18 聖餐禮
const SPEAKER_TITLE_RX = '(?:弟兄|姊妹|姐妹|傳道|執事|長老|神學生|兄|姊)';

function parseFilename(name, createdTime) {
  const extM = name.match(/\.(mp3|m4a|wav|ogg|aac)$/i);
  if (!extM) return null;
  let rest = name.slice(0, -extM[0].length).replace(/[.\s]+$/, '');

  // 日期：容忍月日沒補零（2021-10-2）、前面包 [ ]（[2023-05-02][20-23-56]）
  const dm = rest.match(/^\s*\[?\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*\]?/);
  if (!dm) return null;
  const year = parseInt(dm[1], 10);
  const month = parseInt(dm[2], 10);
  const day = parseInt(dm[3], 10);
  const dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) return null;
  rest = rest.slice(dm[0].length);

  // 檔名內嵌的錄音時間（錄音筆預設檔名 [2023-05-02][20-23-56]）→ 用真實時間
  let hhmm = null;
  const tm = rest.match(/^\s*\[(\d{1,2})[-:](\d{2})(?:[-:]\d{2})?\]/);
  if (tm) { hhmm = [parseInt(tm[1], 10), parseInt(tm[2], 10)]; rest = rest.slice(tm[0].length); }
  rest = rest.replace(/^[\s\-_－]+/, '').trim();
  // 括號不成對時修一下：多一個結尾的 )（「(主題)講員)」）就拿掉
  const opens = (rest.match(/[（(]/g) || []).length;
  const closes = (rest.match(/[）)]/g) || []).length;
  if (closes > opens) rest = rest.replace(/[）)]\s*$/, '');

  let topic = rest, speaker = '';
  let m;
  if ((m = rest.match(/^(.*?)\s*[（(]([^（）()]+)[）)]$/))) {                                   // ①
    topic = m[1]; speaker = m[2];
  } else if ((m = rest.match(new RegExp(                                                     // ②
      `^(.*?)[\\s_\\-－（(]*([一-龥]{2,4}\\s?${SPEAKER_TITLE_RX})\\s*[_-]?(\\d{1,2})?$`)))) {
    topic = m[1] + (m[3] ? ` ${m[3]}` : ''); speaker = m[2];
  } else if ((m = rest.match(/^(.*?)\s*[（(]([^（）()]+)[）)]\s*[-_]?\s*(.{1,6})$/))) {         // ③
    topic = `${m[1].trim()} ${m[3].trim()}`; speaker = m[2];
  } else {                                                                                   // ④
    topic = rest.replace(/\s*[（(]\s*[）)]\s*$/, '');   // 去掉空括號「講題()」
  }
  topic = topic.replace(/^[（(]([^（）()]+)[）)]$/, '$1').replace(/[\s_\-－]+$/, '').trim();
  // 講員名字中間的空白（「鄭辰宥 傳道」）拿掉；多位講員用 . 或 、 分隔的保持原樣
  speaker = speaker.trim().replace(new RegExp(`^([一-龥]{2,4})\\s+(${SPEAKER_TITLE_RX})$`), '$1$2');

  // 時段：優先用真實時間 —— 檔名內嵌的錄音時間 > 檔名寫的「上午/下午」> 上傳時間（僅週六）
  const dow = dt.getDay();
  let hour = hhmm ? hhmm[0] : null;
  if (hour === null && /上午/.test(rest)) hour = 9;
  if (hour === null && /下午/.test(rest)) hour = 14;
  let type;
  if (dow === 6) {
    if (hour === null && createdTime) {
      const utc = new Date(createdTime);
      const taipei = new Date(utc.getTime() + TZ_OFFSET_MS);
      hour = taipei.getUTCHours();
    }
    type = (hour === null ? 9 : hour) < 14 ? '安息日上午' : '安息日下午';
  }
  else if (dow === 0) type = '週日聚會';
  else {
    const d = '日一二三四五六'[dow];
    // 平日只有真的知道時間時才細分；預設都是晚間聚會
    type = hour === null || hour >= 18 ? `週${d}晚間` : (hour < 12 ? `週${d}上午` : `週${d}下午`);
  }

  // 主題空白（例如 2020-08-07.mp3）→ 用聚會類型當主題，至少能在行事曆上認出來
  if (!topic) topic = type;

  const [hh, mm] = hhmm || TYPE_TIMES[type] || [hour ?? 19, 30];
  const isoDate = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hh)}:${pad2(mm)}:00+08:00`;

  return {
    year, month, day, topic, speaker, dow, type, isoDate,
    dateStr: `${year}-${pad2(month)}-${pad2(day)}`,
  };
}

// 舊版 parseFilename（保留給回歸比對用，不要在程式中呼叫）
function _legacyParseFilename_unused(name, createdTime) {
  const m = name.match(/^(\d{4})-(\d{2})-(\d{2})\s*(.+?)\s*[（(]([^）)]+)[）)]\.(mp3|m4a|wav|ogg|aac)$/i);
  if (!m) return null;

  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const topic = m[4].trim();
  const speaker = m[5].trim();

  const dt = new Date(year, month - 1, day);
  const dow = dt.getDay();
  let type = null;

  if (dow === 2) type = '週二晚間';
  else if (dow === 3) type = '週三晚間';
  else if (dow === 5) type = '週五晚間';
  else if (dow === 6) {
    // 週六：依 Drive createdTime 的台北小時區分上午/晚間
    let hour = 9;
    if (createdTime) {
      const utc = new Date(createdTime);
      const taipei = new Date(utc.getTime() + TZ_OFFSET_MS);
      hour = taipei.getUTCHours();
    }
    type = hour < 14 ? '安息日上午' : '安息日下午';
  }
  else if (dow === 0) type = '週日聚會';

  let isoDate = null;
  if (type) {
    const [hh, mm] = TYPE_TIMES[type];
    // 台北時間 yyyy-MM-ddTHH:mm:ss+08:00
    isoDate = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hh)}:${pad2(mm)}:00+08:00`;
  }

  return {
    year, month, day, topic, speaker, dow, type, isoDate,
    dateStr: `${year}-${pad2(month)}-${pad2(day)}`,
  };
}

// =============================================================================
// Gemini API
// =============================================================================

// === 預設 prompt（fallback；可被 Config Sheet 蓋過）===
const DEFAULT_GEMINI_SYSTEM = '你必須使用繁體中文（台灣）回覆所有內容。即使錄音是英文或其他語言，輸出的整理紀錄也必須完全用繁體中文。不要使用簡體中文、英文或其他語言（除了標註 NASB 英文經文）。';

// 切割模式下，前/後半段給 Gemini 的特殊 context（已停用，由 3-step pipeline 取代）
// 保留只是向後相容，新的 split 路徑用 DEFAULT_SPLIT_SUMMARY_PROMPT
const DEFAULT_PART1_CONTEXT = '【重要】此音檔為某聚會的「前半段」（共兩半）。請正常產出三個區段（簡易重點 / 完整重點 / 參考經文），不必預測後半段的內容。前 1-2 秒可能因 byte 切割而失真，請忽略開頭幾秒。';

const DEFAULT_PART2_CONTEXT = '【重要】此音檔為某聚會的「後半段」（共兩半），引言與開場已在前半段。請聚焦此處實際聽到的內容：\n' +
  '- 簡易重點：只寫後半段精華\n' +
  '- 完整重點：不必從「一、引言」開始，可直接從「三、第二個論點」之類的點切入；如某段不存在於後半段，可以省略\n' +
  '- 參考經文：只列後半段提到的\n' +
  '前 1-2 秒可能因 byte 切割而失真，請忽略開頭幾秒。';

// === 3-step split pipeline 的兩個 prompt ===
// Step 1+2：對每半段做「半結構 brain dump」，不套最終格式
const DEFAULT_SPLIT_SUMMARY_PROMPT = `你是教會聚會紀錄的「片段理解助手」。請仔細聆聽這段音檔，提取所有要點，**不必套用特定格式**。

【你的任務】
- 列出主要論點（不限段數，講者實際講多少就寫多少）
- 完整保留引用的聖經故事、人物見證、個人經歷、實例
- 列出明確提到的所有經文（含書卷、章節，可只列章節不必抄全文）
- 標註講者切換點（如有多位）
- 用條列或自由段落都可以，重點是內容完整不遺漏

【語言】
- 必須用繁體中文（台灣用語）
- 不可出現簡體中文或英文（經文章節縮寫除外）

【內容範圍 — 重要】
聚會錄音可能包含「非教學」內容，請**完全省略**：
- 司會宣布事項、報告
- 詩歌唱詠（含開會詩、靈交詩、奉獻詩）
- 全體禱告、開會禱告、結束禱告、感恩禱告
- 奉獻、報告退會
- 寒暄招呼
請只整理「講道」「分享」「真理研讀」「見證」「教師講解」等實質教學內容。如果整段都是非教學內容，可以輸出「（此段無實質教學內容）」。

【注意】
- 此為片段，**不必寫引言或結論**，只整理你聽到的內容
- 開頭 1-2 秒可能因切割失真，請忽略
- 內容可能包含國語和台語，統一用書面繁體中文整理
- 直接輸出文字，不要包在 \`\`\`markdown\`\`\` 程式碼塊裡`;

// Step 3：拿兩份 brain dump 整合成最終格式
const DEFAULT_SPLIT_MERGE_PROMPT = `你是教會聚會紀錄的「整合彙整助手」。下方會給你兩份關於同一場聚會「前半段」與「後半段」的要點筆記，請彙整成一份完整、流暢的聚會紀錄。

【輸出格式】（必須完整三段）

# 簡易重點

（約 200 字的核心摘要，涵蓋整場聚會的主旨與呼召）

# 完整重點

一、引言：（包括講者開場、見證、引導入題等）

二、第一個論點：（完整保留講者引用的聖經故事、個人見證、實例與勸勉）

三、第二個論點：（同上）

四、第三個論點：（若有）

（完整重點合計至少 1,500 字，每段長短依實際內容。有講到的才寫，不要為了字數重複或自行補充；講道很少的聚會，例如唱詩禱告會，不受此限）

結語：（講道末了的呼召與總結）

# 參考經文

（**列出本場聚會實際引用或反覆強調的經文**，每節格式如下。⚠️ 下面只是格式示範，書卷與內容請務必換成本場「真正提到」的經文，絕對不要照抄此範例）

## ＜書卷全名 章:節＞

＜該節中文經文（和合本神版）＞

＜該節英文經文（NASB，末尾標註 (Book Chapter:Verse NASB)）＞

（若本場未明確引用任何經文，此段寫「（本場未明確引用經文）」即可。）

【整合要求 — 重要】
- 兩段筆記中間可能有重疊內容（音檔本身有重疊區域），請判斷後**去除重複**，不要寫兩次
- 完整重點應該流暢連貫，**不要看出是兩段拼成的**（不要出現「前半段」「後半段」之類字眼）
- 參考經文必須是兩段筆記中「實際出現」的經文，不要自行補充或照抄範例
- 經文也不要重複列同一節
- 段數依實際內容組織（如果只有兩個論點就寫兩個，不必硬湊四個）

【經文格式】
- 中文經文用和合本神版（不要用上帝版），請從「## 書卷 章:節」開始
- 英文經文用 NASB 2020 年版，每節末尾標註 (Book Chapter:Verse NASB)
- 聖經書卷名使用繁體中文全名（如「約翰福音」非「約」）

【語言】
- 必須繁體中文（台灣用語）
- 除 NASB 英文經文外不可有英文或簡體中文

【教派慣用語】
- 此教會為「真耶穌教會」，週六為「安息日」
- **不要使用「主日」一詞**，請用「週日」

【其他】
- 直接輸出 markdown 文字，不要包在 \`\`\`markdown\`\`\` 程式碼塊裡
- 三個一級標題（# 簡易重點 / # 完整重點 / # 參考經文）必須完整出現，順序如上`;

const DEFAULT_GEMINI_PROMPT = `你是教會聚會紀錄整理助手。請仔細聆聽整段錄音，輸出 markdown 格式的詳盡紀錄。

【語言要求 - 最重要】
- 整份輸出**必須是繁體中文（台灣用語）**
- 除了 NASB 英文經文段落外，其他不可出現英文或簡體中文

【格式範例】

# 簡易重點

（約 200 字的核心摘要，適合會友快速瀏覽，獨立成段。請涵蓋本次講道的主旨與呼召。）

# 完整重點

一、引言：（包括講者開場、見證、引導入題等）

二、第一個論點：（完整保留講者引用的聖經故事、個人見證、實例與勸勉）

三、第二個論點：（同上）

四、第三個論點：（若有）

（完整重點合計至少 1,500 字，每段長短依實際內容。有講到的才寫，不要為了字數重複或自行補充；講道很少的聚會，例如唱詩禱告會，不受此限）

結語：（講道末了的呼召與總結）

# 參考經文

（**列出本場講道實際引用或反覆強調的經文**，每節格式如下。⚠️ 下面只是格式示範，書卷與內容請務必換成本場「真正提到」的經文，絕對不要照抄此範例）

## ＜書卷全名 章:節＞

＜該節中文經文（和合本神版）＞

＜該節英文經文（NASB，末尾標註 (Book Chapter:Verse NASB)）＞

（若本場未明確引用任何經文，此段寫「（本場未明確引用經文）」即可。）

【注意事項】
- 參考經文必須是講道中「實際出現」的經文，不要自行補充或照抄範例
- 中文經文用和合本神版（不要用上帝版）
- 英文經文用 NASB 2020 年版，每節末尾必須標註 (Book Chapter:Verse NASB)
- 聖經書卷名使用繁體中文全名（如「約翰福音」非「約」）
- 完整重點要詳盡，保留講者引用的故事、見證、實例、勸勉，寧可詳細不要遺漏
- 列出講道中明確引用或反覆強調的所有經文，不要遺漏
- 內容可能包含國語和台語（閩南語），統一用書面繁體中文整理
- 【翻譯情境】部分講道採「逐句翻譯」（國語講一句、台語翻一句，或反之）。請判斷為同一內容，整理時合併為一次，避免重複出現同義句
- 不需要產出講題或講員（已從檔名取得）
- 【教派慣用語】此教會為「真耶穌教會」，以「週六」為「安息日」。請使用「安息日」、「週日」等中性詞彙，**不要使用「主日」一詞**
- 直接輸出 markdown 文字，不要包在 \`\`\`markdown\`\`\` 程式碼塊裡
- 三個一級標題（# 簡易重點 / # 完整重點 / # 參考經文）必須完整出現，順序如上`;

// === Config Sheet 載入（1 分鐘快取）===
//
// 為什麼要快取：沒有的話每次開頁面都要多等一次 Google 的來回（0.2~0.5 秒）；
// 而且讀失敗時會退回預設值 —— `STUDY_MEET_URL` 的預設是空字串，
// 也就是尖峰時段撞到 429 的人會看到「還沒設定線上會議連結」，Meet 按鈕直接不見。
//
// 為什麼是 1 分鐘：Sheets API 讀取上限是每分鐘 60 次（每個使用者，這裡是服務帳號）。
// 1 分鐘 TTL 的最壞情況是每個 isolate 每分鐘讀一次，離上限還很遠，
// 但設定改完的生效時間比原本的 5 分鐘短很多（2026-10-22 從 5 分鐘改過來）。
//
// 兩本試算表（2026-10-23）：CONFIG_SHEET_ID 是使用者自己的「查經聚會轉檔紀錄」，只放查經邀請頁的
// STUDY_* 設定；錄音轉檔用的（講員清單、略過關鍵字、Gemini prompt）留在 LINE 小幫手那本，
// 用 CONFIG_FALLBACK_SHEET_ID 補讀 —— 主表有的 key 以主表為準，沒有的才看舊表。
// ⚠️ 分兩本是刻意的，不要合併：轉檔設定已經穩定，使用者決定不搬、不動。
let _configCache = null;
let _configCacheTime = 0;
const CONFIG_CACHE_TTL_MS = 60 * 1000;

// 讀一本的 Config!A:B 成 { key: value }；讀不到回 null（呼叫端決定要不要用快取）
async function readConfigSheet(token, sheetId, label) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Config!A:B`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    console.warn(`[loadConfig] ${label} HTTP ${r.status}`);
    return null;
  }
  const rows = (await r.json()).values || [];
  const map = {};
  for (let i = 1; i < rows.length; i++) {  // 跳過標題列
    const [k, v] = rows[i] || [];
    if (k) map[String(k).trim()] = v != null ? String(v) : '';
  }
  return map;
}

async function loadConfig(env) {
  if (!env.CONFIG_SHEET_ID) return {};
  const now = Date.now();
  if (_configCache && (now - _configCacheTime < CONFIG_CACHE_TTL_MS)) return _configCache;

  try {
    const token = await getGoogleAccessToken(env);
    const primary = await readConfigSheet(token, env.CONFIG_SHEET_ID, '主表');
    if (!primary) return _configCache || {};
    let map = primary;
    if (env.CONFIG_FALLBACK_SHEET_ID) {
      // 舊表讀不到就只用主表 —— 查經頁面不該因為 LINE 小幫手那本出問題而壞掉
      const fallback = await readConfigSheet(token, env.CONFIG_FALLBACK_SHEET_ID, '舊表');
      if (fallback) map = Object.assign({}, fallback, primary);
    }
    _configCache = map;
    _configCacheTime = now;
    console.log(`[loadConfig] 讀到 ${Object.keys(map).length} 條設定（主表 ${Object.keys(primary).length}）`);
    return map;
  } catch (e) {
    console.warn(`[loadConfig] error: ${e.message}`);
    return _configCache || {};
  }
}

async function getConfigValue(env, key, fallback) {
  const cfg = await loadConfig(env);
  return (cfg[key] && cfg[key].length > 0) ? cfg[key] : fallback;
}

// Gemini 的回應不一定是 JSON：太久沒回時 Cloudflare 會直接回純文字「error code: 524」。
// 以前直接 res.json()，Notion 上只看得到「Unexpected token 'e'… is not valid JSON」。
async function readGeminiJson(res, label) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    if (res.status === 524 || /error code: 524/.test(text)) {
      throw new Error(`Gemini 回應逾時（${label}，超過 100 秒沒回應，常見於 AI 忙碌時段）`);
    }
    throw new Error(`Gemini ${label}回應格式錯誤（HTTP ${res.status}）：${text.substring(0, 120)}`);
  }
}

// 可選參數：
//   extraContext: prepend 到 user prompt 之前（特殊指示）
//   promptOverride: 完全替代從 Config 拿的 gemini_prompt（用於 split brain-dump 步驟）
//   attempt: 內部 retry 計數（503/overloaded 自動重試 1 次，避免瞬間過載害整個流程死）
// 新模型（Gemini 3 以後）預設會先思考再回答，長錄音容易超過 Cloudflare 的 100 秒上限。
// 有設 GEMINI_THINKING_LEVEL 才送（2.5 不認得這個設定）；值與實測結果見 wrangler.toml。
function geminiGenerationConfig(env, maxOutputTokens) {
  const config = { temperature: 0.3, maxOutputTokens: maxOutputTokens };
  if (env.GEMINI_THINKING_LEVEL) {
    config.thinkingConfig = { thinkingLevel: env.GEMINI_THINKING_LEVEL };
  }
  return config;
}

// Gemini 的回覆可能分成好幾段（parts），要全部接起來；thought 那段是模型的思考過程，不是內容
function geminiText(genData) {
  const parts = genData?.candidates?.[0]?.content?.parts || [];
  return parts.filter(p => p && p.text && !p.thought).map(p => p.text).join('');
}

const GEMINI_STOP_LABELS = {
  STOP: '正常結束，但沒有文字',
  MAX_TOKENS: '超過輸出長度上限',
  SAFETY: '被安全過濾擋下',
  RECITATION: '跟既有作品太像，被擋下；改成經文只列章節再送一次，還是被擋',
  PROHIBITED_CONTENT: '被禁止內容規則擋下',
  BLOCKLIST: '含有禁用詞，被擋下',
  SPII: '疑似含敏感個資，被擋下',
  LANGUAGE: '不支援的語言',
  OTHER: 'Google 沒有說明原因',
};

// 沒拿到文字時，把 Gemini 停止的原因寫成一句，會進 Notion「處理錯誤」。
// ⚠️ 判斷忙線／額度的正規式不要拿這句去比：token 數可能剛好含 503、429
function geminiStopReason(genData) {
  const cand = genData?.candidates?.[0];
  const code = cand?.finishReason || genData?.promptFeedback?.blockReason || '';
  const usage = genData?.usageMetadata || {};
  const label = GEMINI_STOP_LABELS[code];
  let reason = code ? `停止原因：${code}${label ? ' ' + label : ''}` : '停止原因：Google 沒有回傳';
  if (cand?.finishMessage && !label) reason += `；${String(cand.finishMessage).substring(0, 150)}`;
  reason += `；段數 ${(cand?.content?.parts || []).length}、思考 ${usage.thoughtsTokenCount || 0}、輸出 ${usage.candidatesTokenCount || 0} token`;
  return reason;
}

// 被 RECITATION 擋下（產出太像既有作品）時，接在原本指示後面再送一次
const RECITATION_RETRY_NOTE = `【經文只列章節 — 最優先，蓋過前面的指示】
- 「# 參考經文」段（若有）每節只寫「## 書卷全名 章:節」一行，不要寫經文內文，中文、英文都不要
- 其他段落提到經文時，用自己的話說明並標註章節，不要逐字抄經文、詩歌歌詞或其他文章
- 其餘的格式、段落與字數要求，照前面的指示`;

// 送 generateContent。被 RECITATION 擋下就當場改成「經文只列章節」再送一次：
// 同樣的指示重送多半還是被擋，三次自動重試會白白用掉。錄音不用重新上傳。
async function geminiGenerate(apiKey, model, system, parts, generationConfig, step) {
  const send = async (sendParts) => {
    const res = await fetch(
      `${GEMINI_BASE}/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // 系統指令：強制語言為繁體中文（比 user prompt 權重高）
          system_instruction: { parts: [{ text: system }] },
          contents: [{ parts: sendParts }],
          generationConfig: generationConfig,
        }),
      }
    );
    return { status: res.status, data: await readGeminiJson(res, step) };
  };
  const first = await send(parts);
  if (first.data?.candidates?.[0]?.finishReason !== 'RECITATION') return first;
  console.warn(`[Gemini] ${step}被 RECITATION 擋下，改成經文只列章節再送一次`);
  return send([...parts, { text: RECITATION_RETRY_NOTE }]);
}

async function geminiAnalyze(env, audioBytes, mimeType, fileName, extraContext, promptOverride, attempt) {
  attempt = attempt || 1;
  const MAX_ATTEMPTS = 1;  // ⭐ fail-fast，不在同一次背景任務內 retry。
                            // Gemini 過載通常持續數分鐘，原地等 4s 重試幾乎救不回來，
                            // 反而堆疊時間害 waitUntil 被 CF kill → placeholder 卡死。
                            // 改由 cron sweeper 用「全新 invocation」重跑（全新時間 + subrequest 預算）。
  const apiKey = env.GEMINI_API_KEY;
  const model = env.GEMINI_MODEL || 'gemini-3.6-flash';
  // Config Sheet 可覆寫 prompt / system
  const baseUserPrompt = promptOverride
    || await getConfigValue(env, 'gemini_prompt', DEFAULT_GEMINI_PROMPT);
  const GEMINI_SYSTEM = await getConfigValue(env, 'gemini_system', DEFAULT_GEMINI_SYSTEM);
  const GEMINI_PROMPT = extraContext
    ? extraContext + '\n\n' + baseUserPrompt
    : baseUserPrompt;
  if (!apiKey) throw new Error('未設定 GEMINI_API_KEY');

  // 1. 上傳到 Files API（multipart）
  const boundary = 'gem_' + Date.now();
  const enc = new TextEncoder();
  const meta = JSON.stringify({ file: { display_name: fileName } });
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.byteLength + audioBytes.byteLength + tail.byteLength);
  body.set(head, 0);
  body.set(new Uint8Array(audioBytes), head.byteLength);
  body.set(tail, head.byteLength + audioBytes.byteLength);

  // 注意：Files API 上傳用 /upload/v1beta/files（與 management 的 /v1beta/files 不同）
  const upRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}&uploadType=multipart`,
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    }
  );
  const upData = await readGeminiJson(upRes, '上傳');
  if (!upData.file?.uri) {
    throw new Error('Gemini 上傳失敗：' + JSON.stringify(upData).substring(0, 500));
  }

  // 2. 等待 ACTIVE：6 次 polling + 漸進式間隔（2s/3s/4s/5s/6s/7s = 累積 27 秒）
  // 比原本 2s×3=6s 寬鬆很多，但保留 subrequest 額度（最多 6 個）
  // 大檔 / Gemini Files API 慢時也能等到
  let state = upData.file.state || 'PROCESSING';
  const waits = [2000, 3000, 4000, 5000, 6000, 7000];
  for (let i = 0; i < waits.length && state !== 'ACTIVE'; i++) {
    await new Promise(r => setTimeout(r, waits[i]));
    const chk = await fetch(`${GEMINI_BASE}/${upData.file.name}?key=${apiKey}`);
    const chkData = await readGeminiJson(chk, '檔案狀態');
    state = chkData.state;
    if (state === 'FAILED') throw new Error('Gemini 檔案處理失敗');
  }
  if (state !== 'ACTIVE') throw new Error('Gemini 檔案 ACTIVE 等待超時（27 秒），請稍後再試');

  // 3. generateContent — 不重試、不 fallback，失敗就直接拋（讓使用者手動重試）
  const genRes = await geminiGenerate(
    apiKey,
    model,
    GEMINI_SYSTEM,
    [
      { file_data: { mime_type: mimeType, file_uri: upData.file.uri } },
      { text: GEMINI_PROMPT },
    ],
    // 12288 是中間值：比 16384 快、比 8192 不易被切斷。brain dump 用，merge 仍維持 16384
    geminiGenerationConfig(env, 12288),
    '分析'
  );
  const genData = genRes.data;

  if (!genData?.candidates) {
    const rawMsg = genData?.error?.message || '無回應';
    const errCode = genData?.error?.code || genRes.status;
    const errStatus = genData?.error?.status || '';
    // 完整 log（不再 substring(0,80)）讓 debug 看到全部訊息 + HTTP code
    console.warn(`[Gemini-audio] HTTP ${errCode} ${errStatus} model=${model}: ${rawMsg}`);
    const isTransient = /high demand|overloaded|unavailable|429|503/i.test(rawMsg);
    if (isTransient && attempt < MAX_ATTEMPTS) {
      const waitMs = attempt * 4000;  // 4s（attempt=1）
      console.warn(`[Gemini-audio] ${waitMs/1000}s 後重試 (attempt ${attempt + 1}/${MAX_ATTEMPTS})`);
      await new Promise(r => setTimeout(r, waitMs));
      return geminiAnalyze(env, audioBytes, mimeType, fileName, extraContext, promptOverride, attempt + 1);
    }
    if (isTransient) throw new Error(`Gemini AI 忙線中（${errCode}）—— 已重試 ${MAX_ATTEMPTS} 次仍失敗`);
    if (/quota|RESOURCE_EXHAUSTED|exceeded/i.test(rawMsg)) {
      throw new Error('Gemini 今日配額用完，請明天再試');
    }
    if (/api key|API_KEY|permission/i.test(rawMsg)) {
      throw new Error('Gemini API Key 無效或權限不足');
    }
    if (!genData?.error) throw new Error(`Gemini 生成失敗 (HTTP ${errCode})：無回應（${geminiStopReason(genData)}）`);
    throw new Error(`Gemini 生成失敗 (HTTP ${errCode}): ${rawMsg}`);
  }
  const usedModel = model;

  console.log(`使用模型：${usedModel}`);
  const candidate = genData.candidates[0];
  let text = geminiText(genData);
  const finishReason = candidate?.finishReason || '';

  if (!text) throw new Error(`Gemini 無回傳內容（${geminiStopReason(genData)}）`);

  // 移除可能包裹的 markdown code block
  text = text.replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();

  // 截斷時記錄但不報錯（純文字截斷仍可用）
  if (finishReason === 'MAX_TOKENS') {
    console.log('[Gemini] 輸出達到 MAX_TOKENS 上限，內容可能不完整');
  }

  return text;  // 回傳 markdown 字串
}

// 純文字 Gemini 呼叫（無音檔上傳）
// 用於 3-step split pipeline 的 Step 3：拿兩段 brain dump 整合成最終 markdown
// ⭐ fail-fast：不在同一次背景任務內 retry（merge 發生在 ~140s 後，再 retry 會撞 waitUntil kill）。
//    失敗交給 cron sweeper 用全新 invocation 重跑整條 pipeline。
async function geminiAnalyzeText(env, prompt, textInput, attempt) {
  attempt = attempt || 1;
  const apiKey = env.GEMINI_API_KEY;
  const model = env.GEMINI_MODEL || 'gemini-3.6-flash';
  const GEMINI_SYSTEM = await getConfigValue(env, 'gemini_system', DEFAULT_GEMINI_SYSTEM);
  if (!apiKey) throw new Error('未設定 GEMINI_API_KEY');

  console.log(`使用模型：${model} (純文字, attempt ${attempt})`);

  const genRes = await geminiGenerate(
    apiKey,
    model,
    GEMINI_SYSTEM,
    [
      { text: prompt },
      { text: textInput },
    ],
    geminiGenerationConfig(env, 16384),
    '整合'
  );
  const genData = genRes.data;

  if (!genData?.candidates) {
    const rawMsg = genData?.error?.message || '無回應';
    const errCode = genData?.error?.code || genRes.status;
    console.warn(`[Gemini-text] HTTP ${errCode} model=${model}: ${rawMsg}`);
    const isTransient = /high demand|overloaded|unavailable|429|503/i.test(rawMsg);
    if (isTransient) throw new Error(`Gemini AI 忙線中（${errCode}）—— 整合階段失敗，將由 cron 自動重試`);
    throw new Error(`Gemini 整合失敗 (HTTP ${errCode}): ${rawMsg.substring(0, 300)}`);
  }

  const cand = genData.candidates[0];
  const text = geminiText(genData);
  if (cand?.finishReason === 'MAX_TOKENS') {
    console.warn('[Gemini] 整合輸出達到 MAX_TOKENS 上限，內容可能不完整');
  }
  if (!text) throw new Error(`Gemini 整合未回傳任何內容（${geminiStopReason(genData)}）`);
  return text;
}

// 從 markdown 中抽出「# 簡易重點」區段的內文（用於 Notion property）
function extractSummaryFromMarkdown(md) {
  const m = md.match(/^#+\s*簡易重點\s*\n+([\s\S]*?)(?=^#\s|\n##\s|$)/m);
  if (!m) return '';
  return m[1].trim().substring(0, 1900);  // Notion rich_text 單一 element 上限 2000
}

// 把 markdown 拆成三段：{ summary, full, verses }
// 用 # 開頭的標題作為切點，找「簡易重點 / 完整重點 / 參考經文」
function parseMarkdownSections(md) {
  const result = { summary: '', full: '', verses: '', other: '' };
  if (!md) return result;

  // 依 # 標題切（保留標題行屬於下一段）
  const blocks = md.split(/^(?=#\s)/m);
  for (const block of blocks) {
    const titleMatch = block.match(/^#\s+(.+?)\s*\n/);
    const title = titleMatch ? titleMatch[1].trim() : '';
    const body = titleMatch ? block.slice(titleMatch[0].length).trim() : block.trim();
    if (/簡易重點/.test(title)) result.summary = body;
    else if (/完整重點/.test(title)) result.full = body;
    else if (/參考經文/.test(title)) result.verses = body;
    else if (body) result.other += (result.other ? '\n\n' : '') + (title ? `# ${title}\n\n` : '') + body;
  }
  return result;
}

// 合併兩段 markdown（前半 + 後半）成一份完整的紀錄
// 對使用者來說看起來像單一聚會，不暴露「前半/後半」的實作細節
// （prompt-aware context 已經叫 Gemini 在後半不要重複前半結構，所以直接接通常 OK）
function mergeMarkdowns(md1, md2) {
  const a = parseMarkdownSections(md1);
  const b = parseMarkdownSections(md2);

  const parts = [];

  // 簡易重點 — 兩段精華合併成單一段
  if (a.summary || b.summary) {
    parts.push('# 簡易重點\n');
    parts.push([a.summary, b.summary].filter(Boolean).join('\n\n'));
  }

  // 完整重點 — 直接接（Gemini 後半 context 已說明不必從「一、引言」開始）
  if (a.full || b.full) {
    parts.push('# 完整重點\n');
    parts.push([a.full, b.full].filter(Boolean).join('\n\n'));
  }

  // 參考經文 — 直接接（經文一般不會重複）
  if (a.verses || b.verses) {
    parts.push('# 參考經文\n');
    parts.push([a.verses, b.verses].filter(Boolean).join('\n\n'));
  }

  // 其他 section（少見，保險起見）
  if (a.other) parts.push(a.other);
  if (b.other) parts.push(b.other);

  return parts.join('\n\n');
}

// 解析行內 **粗體** → Notion rich_text 陣列
function parseInline(text) {
  const parts = [];
  const re = /\*\*(.+?)\*\*/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ type: 'text', text: { content: text.slice(last, m.index).substring(0, 2000) } });
    parts.push({ type: 'text', text: { content: m[1].substring(0, 2000) }, annotations: { bold: true } });
    last = re.lastIndex;
  }
  if (last < text.length) parts.push({ type: 'text', text: { content: text.slice(last).substring(0, 2000) } });
  if (parts.length === 0) parts.push({ type: 'text', text: { content: '' } });
  return parts;
}

// 帶 rich_text + 可選顏色的 block
function richBlock(type, text, color) {
  const data = { rich_text: parseInline(text) };
  if (color) data.color = color;
  return { object: 'block', type, [type]: data };
}

// 整段套用某個 annotation（如全斜體、全粗體）
function applyAnnotation(block, ann) {
  const key = block.type;
  block[key].rich_text.forEach(r => { r.annotations = Object.assign({}, r.annotations, ann); });
  return block;
}

// 將 markdown 轉為 Notion blocks（rich text：粗體 / 顏色 / 經文樣式 / quote）
function markdownToNotionBlocks(md) {
  const blocks = [];
  const lines = md.split('\n');
  let inVerses = false;  // 是否在「參考經文」區段（影響 ## 與經文的樣式）
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    // 不再 cap：呼叫端會把超過 100 的 children 分批 append（見 notionAppendChildrenBatched）

    if (line.startsWith('# ')) {
      // 一級標題：簡易/完整重點 → 藍；參考經文 → 紫
      const title = line.slice(2).trim();
      inVerses = /參考經文/.test(title);
      blocks.push(richBlock('heading_2', title, inVerses ? 'purple' : 'blue'));
    } else if (line.startsWith('## ')) {
      const title = line.slice(3).trim();
      // 參考經文段的 ## 是「書卷 章:節」→ 橘色強調
      blocks.push(richBlock('heading_3', title, inVerses ? 'orange' : undefined));
    } else if (line.startsWith('### ')) {
      blocks.push(richBlock('heading_3', line.slice(4).trim()));
    } else if (line.startsWith('#### ')) {
      blocks.push(richBlock('heading_3', line.slice(5).trim()));
    } else if (/^[-*•]\s/.test(line)) {
      blocks.push(richBlock('bulleted_list_item', line.replace(/^[-*•]\s+/, '')));
    } else if (inVerses && /\b(NASB|NKJV)[^()]*\)\s*$/.test(line)) {
      // 英文經文（2026-12-01 起 NASB，之前是 NKJV）→ 斜體灰色
      blocks.push(applyAnnotation(richBlock('paragraph', line, 'gray'), { italic: true }));
    } else if (inVerses) {
      // 參考經文段的中文經文 → quote 引用區塊（左側有條線，較精緻）
      blocks.push({ object: 'block', type: 'quote', quote: { rich_text: parseInline(line) } });
    } else if (/^[一二三四五六七八九十]+、/.test(line)) {
      // 完整重點的「一、引言」「二、第一個論點」等 → 粗體
      blocks.push(applyAnnotation(richBlock('paragraph', line), { bold: true }));
    } else {
      blocks.push(richBlock('paragraph', line));
    }
  }
  return blocks;
}

function makeBlock(type, text) {
  return {
    object: 'block',
    type,
    [type]: {
      rich_text: [{ text: { content: String(text).substring(0, 2000) } }],
    },
  };
}

// =============================================================================
// Notion API
// =============================================================================

async function notionFetch(env, path, init) {
  const opts = init || {};
  const res = await fetch(NOTION_API + path, {
    method: opts.method || 'GET',
    headers: {
      'Authorization': `Bearer ${env.NOTION_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: opts.body,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Notion API ${res.status}: ${txt.substring(0, 300)}`);
  }
  // 新增紀錄、封存紀錄 → 前端去重用的 fileId 索引過期了，清掉讓下次重建
  const method = opts.method || 'GET';
  if ((method === 'POST' && path === '/pages') ||
      (method === 'PATCH' && /^\/pages\//.test(path) && /"archived"\s*:\s*true/.test(opts.body || ''))) {
    await invalidateMeetingsIndex(env);
  }
  return res.json();
}

// 分批 append 超過 100 個 children blocks（Notion 限制：create-page 與 append 每次都 ≤100，但總量無限制）
async function notionAppendChildrenBatched(env, pageId, blocks) {
  if (!blocks || blocks.length === 0) return;
  const batches = Math.ceil(blocks.length / 100);
  for (let i = 0; i < blocks.length; i += 100) {
    const batch = blocks.slice(i, i + 100);
    await notionFetch(env, `/blocks/${pageId}/children`, {
      method: 'PATCH',
      body: JSON.stringify({ children: batch }),
    });
    console.log(`[notion-append] batch ${Math.floor(i/100)+1}/${batches} (${batch.length} blocks) → ${pageId.substring(0,8)}`);
  }
}

// === Placeholder pattern：先建 Notion page、整路 update status，前端可即時看進度 ===

// 建立 placeholder Notion page（屬性都填好，無內文 blocks），回傳 pageId
// status 從 '處理中' 開始，背景任務再 update 到各階段
async function createPlaceholderNotionPage(env, parsed, audioUrl) {
  const properties = {
    '聚會主題': { title: chunkRichText(parsed.topic || '(未命名)') },
    '聚會日期': { date: { start: parsed.isoDate } },
    '聚會類型': { select: { name: parsed.type } },
    '狀態': { select: { name: '處理中' } },
  };
  if (parsed.speaker) properties['講員'] = { rich_text: chunkRichText(parsed.speaker) };
  if (audioUrl) properties['錄音檔連結'] = { url: audioUrl };

  const data = await notionFetch(env, '/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { database_id: env.NOTION_DATABASE_ID },
      properties,
    }),
  });
  console.log(`[placeholder] 建立 ${data.id.substring(0,8)} (${parsed.topic})`);
  await addAudioDoneId(env, fileIdFromUrl(audioUrl));
  return data.id;
}

// 更新 page 的「狀態」屬性（背景任務各階段呼叫）
// 失敗不拋（status 更新失敗不該整個流程死掉）
async function updatePageStatus(env, pageId, status) {
  try {
    await notionFetch(env, `/pages/${pageId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        properties: { '狀態': { select: { name: status } } },
      }),
    });
    console.log(`[status] ${pageId.substring(0,8)} → ${status}`);
  } catch (e) {
    console.warn(`[status] ${pageId.substring(0,8)} → ${status} 失敗: ${e.message}`);
  }
}

// 標記失敗：狀態 = '失敗' + 處理錯誤 = 訊息
// 若 schema 沒「處理錯誤」屬性，退而求其次只 update 狀態
async function markPageFailed(env, pageId, errorMsg) {
  const msg = String(errorMsg || '').substring(0, 1500);
  try {
    await notionFetch(env, `/pages/${pageId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        properties: {
          '狀態': { select: { name: '失敗' } },
          '處理錯誤': { rich_text: chunkRichText(msg) },
        },
      }),
    });
    console.log(`[failed] ${pageId.substring(0,8)}: ${msg.substring(0,80)}`);
  } catch (e) {
    // 「處理錯誤」屬性可能不存在 → 退而求其次只更新狀態
    if (/處理錯誤|property is not valid|Could not find property/i.test(e.message)) {
      console.warn(`[failed] 無「處理錯誤」屬性，只更新狀態: ${e.message}`);
      await updatePageStatus(env, pageId, '失敗');
    } else {
      console.warn(`[failed] ${pageId.substring(0,8)} mark 失敗: ${e.message}`);
    }
  }
}

// === 重試機制（cron sweeper 模式）===

// 處理中（in-flight）狀態清單：cron sweeper 用來偵測「卡死」的 placeholder
const IN_FLIGHT_STATUSES = ['處理中', '下載中', 'AI 分析中', 'AI 分析中（前半）', 'AI 分析中（後半）', '整合中', '寫入內容'];
const MAX_PROCESS_ATTEMPTS = 3;  // 總共試 3 次（初始 1 + cron 重試 2），滿了標永久「失敗」

// 從狀態字串解析已嘗試次數：「待重試 2/3」→ 2；in-flight 或其他 → 0
function parseAttemptCount(status) {
  const m = String(status || '').match(/待重試\s*(\d+)\/\d+/);
  return m ? parseInt(m[1], 10) : 0;
}

// 標記為「待重試 N/3」（cron 之後會撈來重跑）；滿 MAX_PROCESS_ATTEMPTS 則永久失敗
// attemptsSoFar = 到目前為止已失敗的次數（含這次）
async function markForRetry(env, pageId, attemptsSoFar, errorMsg) {
  if (attemptsSoFar >= MAX_PROCESS_ATTEMPTS) {
    console.log(`[retry] ${pageId.substring(0,8)} 已試 ${attemptsSoFar} 次 → 永久失敗`);
    return markPageFailed(env, pageId, `已自動重試 ${MAX_PROCESS_ATTEMPTS} 次仍失敗。最後錯誤：${errorMsg}`);
  }
  const status = `待重試 ${attemptsSoFar}/${MAX_PROCESS_ATTEMPTS}`;
  const msg = String(errorMsg || '').substring(0, 1500);
  try {
    await notionFetch(env, `/pages/${pageId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        properties: {
          '狀態': { select: { name: status } },
          '處理錯誤': { rich_text: chunkRichText(msg) },
        },
      }),
    });
    console.log(`[retry] ${pageId.substring(0,8)} → ${status}: ${msg.substring(0,80)}`);
  } catch (e) {
    if (/處理錯誤|property is not valid|Could not find property/i.test(e.message)) {
      await updatePageStatus(env, pageId, status);
    } else {
      console.warn(`[retry] ${pageId.substring(0,8)} mark 待重試失敗: ${e.message}`);
    }
  }
}

// processAudio 失敗後的統一出口：e.permanent（例如檔案過大）重試也不會好 → 直接標「失敗」，
// 不佔 cron 重試名額；其他錯誤照常進「待重試」。
async function markAfterFailure(env, pageId, attemptsSoFar, e) {
  if (e && e.permanent) return markPageFailed(env, pageId, e.message);
  return markForRetry(env, pageId, attemptsSoFar, e ? e.message : '');
}

// 補上內文 + 最終屬性（簡易重點、轉檔時間、狀態=草稿），placeholder pattern 的收尾
async function finalizePageWithContent(env, pageId, markdown, processingInfo) {
  const summary = extractSummaryFromMarkdown(markdown);
  const allChildren = markdownToNotionBlocks(markdown);

  // 1. append content blocks 分批
  await notionAppendChildrenBatched(env, pageId, allChildren);

  // 2. update final properties
  const props = {
    '狀態': { select: { name: '草稿' } },
  };
  if (summary) props['簡易重點'] = { rich_text: chunkRichText(summary) };
  if (processingInfo) {
    props['轉檔時間'] = { date: { start: processingInfo.processedAt.toISOString() } };
    props['轉檔耗時'] = { rich_text: chunkRichText(formatDuration(processingInfo.elapsedSec)) };
  }
  try {
    await notionFetch(env, `/pages/${pageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties: props }),
    });
  } catch (e) {
    // 若是缺欄位，去掉時間欄位重試
    if (/轉檔時間|轉檔耗時|property is not valid|Could not find property/i.test(e.message)) {
      delete props['轉檔時間'];
      delete props['轉檔耗時'];
      await notionFetch(env, `/pages/${pageId}`, {
        method: 'PATCH',
        body: JSON.stringify({ properties: props }),
      });
    } else throw e;
  }
  console.log(`[finalize] ${pageId.substring(0,8)} → 草稿 (${allChildren.length} blocks)`);
}

// ⚠️ 上限曾經是 5 頁（500 筆），2026-08 資料庫超過 500 筆後**無聲截斷**：
//    查詢依聚會日期降冪，被砍掉的是最舊的紀錄（當時整批 2021~2022 使徒行傳
//    在網站上消失）。而且 runDailyProcess 的錄音 dedup 也是用這個函式建集合，
//    截斷會讓舊錄音被誤判成「未處理」而重新轉檔。
//
//    改成跑到 has_more=false 為止，MAX_PAGES 只是防無窮迴圈的保險。
//    每頁 = 1 subrequest，free tier 每次 invocation 上限 50 —— 20 頁（2000 筆）
//    已經吃掉不少預算，逼近時要改成加 filter 或分頁 API。
const LIST_MEETINGS_MAX_PAGES = 20;

async function listMeetings(env, range) {
  const body = { sorts: [{ property: '聚會日期', direction: 'descending' }], page_size: 100 };
  if (range) {
    // to 當天要包含在內 → 用「before 隔天」，避免 on_or_before 遇到有時間的日期時邊界不明確
    const next = new Date(`${range.to}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    body.filter = { and: [
      { property: '聚會日期', date: { on_or_after: range.from } },
      { property: '聚會日期', date: { before: next.toISOString().slice(0, 10) } },
    ] };
  }
  let allResults = [];
  let cursor;
  let truncated = false;
  for (let i = 0; i < LIST_MEETINGS_MAX_PAGES; i++) {
    if (cursor) body.start_cursor = cursor;
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    allResults = allResults.concat(r.results);
    if (!r.has_more) break;
    cursor = r.next_cursor;
    if (i === LIST_MEETINGS_MAX_PAGES - 1) truncated = true;
  }
  if (truncated) {
    // 不要無聲截斷 —— 這正是 2026-08 那次資料「消失」的原因
    console.warn(`[listMeetings] ⚠️ 已達 ${LIST_MEETINGS_MAX_PAGES} 頁上限（${allResults.length} 筆）` +
                 `，仍有更多資料未讀取。請提高 LIST_MEETINGS_MAX_PAGES 或改用 filter。`);
  }
  return { meetings: allResults.map(transformPage) };
}

// === 前端去重用的 fileId 索引 ===
//
// 為什麼需要：前端改成「只載入目前檢視的月份」之後，去重不能只看當月的 Notion 紀錄 ——
// 預查的推估日期（createdTime）常跟 Notion 上的真實日期不同月（例如 101 份推估在
// 2026-04-08、實際在 2023 年），只比對當月會讓它們重新冒出來變成「待處理」。
// 錄音也一樣：有人在 Notion 改過日期的話，檔案跟紀錄就不在同一個月了。
//
// 讀全部 Notion 很慢（500+ 筆約 5 秒），所以結果放 KV 快取；有新增／封存紀錄時清掉
//（見 notionFetch），手動在 Notion 改東西則最多 10 分鐘後更新。
const MEETINGS_INDEX_KEY = 'cache:meetings-index';
const MEETINGS_INDEX_TTL_SEC = 600;

function fileIdFromUrl(u) {
  const m = String(u || '').match(/\/d\/([^/?#]+)/);
  return m ? m[1] : null;
}

async function getMeetingsIndex(env) {
  if (env.PROCESS_QUEUE) {
    try {
      const cached = await env.PROCESS_QUEUE.get(MEETINGS_INDEX_KEY, 'json');
      if (cached) return Object.assign({ cached: true }, cached);
    } catch (e) { console.warn('[index] KV 讀取失敗:', e.message); }
  }
  const { meetings } = await listMeetings(env);
  const index = {
    audio: meetings.map(m => fileIdFromUrl(m.audioUrl)).filter(Boolean),
    study: meetings.map(m => fileIdFromUrl(m.studyUrl)).filter(Boolean),
    count: meetings.length,
    builtAt: new Date().toISOString(),
  };
  if (env.PROCESS_QUEUE) {
    try {
      await env.PROCESS_QUEUE.put(MEETINGS_INDEX_KEY, JSON.stringify(index),
                                  { expirationTtl: MEETINGS_INDEX_TTL_SEC });
    } catch (e) { console.warn('[index] KV 寫入失敗:', e.message); }
  }
  return Object.assign({ cached: false }, index);
}

async function invalidateMeetingsIndex(env) {
  if (!env.PROCESS_QUEUE) return;
  try { await env.PROCESS_QUEUE.delete(MEETINGS_INDEX_KEY); }
  catch (e) { console.warn('[index] KV 清除失敗:', e.message); }
}

// === 排程用的「已經轉過的錄音」清單 ===
//
// 排程每輪要知道 Drive 上哪些錄音轉過。以前每輪讀出全部 Notion 紀錄（每 100 筆 1 個請求，
// 2026-11 已 804 筆＝9 個），筆數越多越吃免費方案每次 50 個請求的額度，約 1,400 筆時大檔會轉到一半失敗。
// 改成 KV 存一份錄音 fileId 清單（一個 key、讀 1 次）：建錄音紀錄時加進去（addAudioDoneId）。
// 清單只增不減：Notion 上刪掉的紀錄，排程不會再自動轉；要重轉到聚會頁按「加入排隊」。
// 清單不見時（第一次上線、KV 被清）從 Notion 重建一次；要強制重建就刪掉這個 key。
const AUDIO_DONE_KEY = 'index:audio-done';

async function getAudioDoneIds(env) {
  try {
    const ids = await env.PROCESS_QUEUE.get(AUDIO_DONE_KEY, 'json');
    if (ids) return new Set(ids);
  } catch (e) {
    console.warn('[done] KV 讀取失敗，改從 Notion 重建:', e.message);
  }
  const { meetings } = await listMeetings(env);
  const ids = [...new Set(meetings.map(m => fileIdFromUrl(m.audioUrl)).filter(Boolean))];
  try {
    await env.PROCESS_QUEUE.put(AUDIO_DONE_KEY, JSON.stringify(ids));
    console.log(`[done] 從 Notion 重建已轉錄音清單：${ids.length} 個`);
  } catch (e) {
    console.warn('[done] KV 寫入失敗（這輪照用，下輪再重建）:', e.message);
  }
  return new Set(ids);
}

// 失敗不拋：清單漏掉的，排程會在建紀錄前的 Notion 查重（isAudioAlreadyProcessed）擋下並補回來
async function addAudioDoneId(env, fileId) {
  if (!fileId || !env.PROCESS_QUEUE) return;
  try {
    const ids = await env.PROCESS_QUEUE.get(AUDIO_DONE_KEY, 'json');
    if (!ids) return;   // 清單還沒建：下次重建會從 Notion 讀到這筆
    if (ids.includes(fileId)) return;
    ids.push(fileId);
    await env.PROCESS_QUEUE.put(AUDIO_DONE_KEY, JSON.stringify(ids));
  } catch (e) {
    console.warn(`[done] 加入 ${fileId} 失敗:`, e.message);
  }
}

async function getMeeting(env, id) {
  const page = await notionFetch(env, `/pages/${id}`);
  const result = transformPage(page);
  try {
    // Notion /blocks/:id/children 每次最多回 100 → cursor 翻頁直到 has_more=false
    // 安全上限 10 次（=1000 blocks），避免無窮迴圈
    let rawBlocks = [];
    let cursor;
    for (let i = 0; i < 10; i++) {
      const url = `/blocks/${id}/children?page_size=100` + (cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : '');
      const r = await notionFetch(env, url);
      rawBlocks = rawBlocks.concat(r.results || []);
      if (!r.has_more) break;
      cursor = r.next_cursor;
    }
    const blockArr = transformBlocks(rawBlocks);
    if (blockArr.length > 0) {
      result.blocks = blockArr;
      // 向後相容：保留 body 字串版（已棄用但前端舊版本可能還用）
      result.body = blockArr.map(b => b.text).filter(Boolean).join('\n\n');
    }
  } catch (e) { /* page body 失敗不影響主回應 */ }

  // 配對安排表（§3.7）。一筆「週三晚間」同時牽涉兩個日期，所以要配兩次：
  //
  //   schedule     = 當天那筆  → 當晚分組討論的進度
  //   docSchedule  = 七天後那筆 → 掛在這裡的文件要用在哪一次
  //
  // 少了第二個會出事：邀請頁（10/28）顯示「得四1～23」，按「純文字大字版」進到
  // 10/21 這筆，看到的卻是「得三1～18」—— 兩個都對，但擺在一起像點錯了。
  // 兩次都只是 KV 讀取，不花對外額度；配不到就不附（舊聚會多半沒匯過那個月）。
  if (result.type === '週三晚間' && result.date) {
    const dateStr = result.date.slice(0, 10);
    try {
      const sched = await getScheduleEntry(env, dateStr);
      if (sched) result.schedule = { text: sched.text, lead: sched.lead };
    } catch (e) { /* 配不到不影響主回應 */ }

    // 只有掛著預查文件的紀錄才需要講「這份文件用在哪一次」
    if (result.studyUrl) {
      try {
        const nextDate = new Date(Date.parse(`${dateStr}T00:00:00Z`) + 7 * 86400000)
          .toISOString().slice(0, 10);
        const nextSched = await getScheduleEntry(env, nextDate);
        if (nextSched) result.docSchedule = { date: nextDate, text: nextSched.text };
      } catch (e) { /* 同上 */ }
    }
  }
  return result;
}

// 把 Notion blocks 轉成 { type, text } 陣列，給前端結構化渲染用
function transformBlocks(blocks) {
  return blocks.map(b => {
    const data = b[b.type];
    if (!data?.rich_text) return null;
    const text = data.rich_text.map(x => x.plain_text).join('');
    if (!text.trim()) return null;
    // 保留 rich text 片段（含 bold / italic / 顏色）+ block 級顏色
    const rich = data.rich_text.map(x => ({
      t: x.plain_text,
      b: !!(x.annotations && x.annotations.bold),
      i: !!(x.annotations && x.annotations.italic),
      c: (x.annotations && x.annotations.color && x.annotations.color !== 'default') ? x.annotations.color : null,
    }));
    const color = (data.color && data.color !== 'default') ? data.color : null;
    return { type: b.type, text, rich, color };
  }).filter(Boolean);
}

function transformPage(page) {
  const p = page.properties || {};
  return {
    id: page.id,
    topic: getTitle(p['聚會主題']),
    date: p['聚會日期']?.date?.start || null,
    type: p['聚會類型']?.select?.name || null,
    status: p['狀態']?.select?.name || null,
    speaker: getRichText(p['講員']),
    summary: getRichText(p['簡易重點']),
    fullContent: getRichText(p['完整重點']),
    verses: getRichText(p['參考經文']),
    info: getRichText(p['聚會資訊']),
    audioUrl: p['錄音檔連結']?.url || null,
    studyUrl: p['預查資料連結']?.url || null,
    attachmentUrl: p['附件資料夾']?.url || null,
    slidesUrl: p['投影片']?.url || null,
    processingError: getRichText(p['處理錯誤']),
    createdTime: page.created_time || null,
    lastEditedTime: page.last_edited_time || null,
  };
}

function getTitle(prop) {
  if (!prop?.title) return '';
  return prop.title.map(t => t.plain_text).join('');
}

function getRichText(prop) {
  if (!prop?.rich_text) return '';
  return prop.rich_text.map(t => t.plain_text).join('');
}

function blocksToText(blocks) {
  return blocks.map(b => {
    const data = b[b.type];
    if (!data?.rich_text) return '';
    return data.rich_text.map(x => x.plain_text).join('');
  }).filter(Boolean).join('\n\n');
}

function chunkRichText(text, maxLen) {
  maxLen = maxLen || 2000;
  const s = String(text || '');
  if (!s) return [];
  const chunks = [];
  for (let i = 0; i < s.length; i += maxLen) {
    chunks.push({ text: { content: s.substring(i, i + maxLen) } });
  }
  return chunks;
}

// 錄音 dedup：用 Drive fileId 查 Notion「錄音檔連結」是否已含此 fileId
// （換掉舊的 date+type dedup，避免同日同時段多場活動撞 key，例如安息日下午正式聚會 + 社青團契）
async function isAudioAlreadyProcessed(env, fileId) {
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { property: '錄音檔連結', url: { contains: fileId } },
        page_size: 1,
      }),
    });
    return (r.results || []).length > 0;
  } catch (e) {
    return false;
  }
}

// 預查 dedup：同概念，查「預查資料連結」是否已含此 fileId
// 給 handleStudySync（批次）用，比 date+type 更精準（同 fileId 重複處理避免）
async function isStudyAlreadyProcessed(env, fileId) {
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { property: '預查資料連結', url: { contains: fileId } },
        page_size: 1,
      }),
    });
    return (r.results || []).length > 0;
  } catch (e) {
    return false;
  }
}

// 查出「預查資料連結」含此 fileId 的所有 Notion page id（overwrite 用）
// 用 fileId 而非 date+type：重跑的目標是「這份文件的舊紀錄」，
// 它的日期可能本來就是錯的（正是重跑的原因），用日期找會找錯人。
async function findStudyPageIdsByFileId(env, fileId) {
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { property: '預查資料連結', url: { contains: fileId } },
        page_size: 10,
      }),
    });
    return (r.results || []).map(p => p.id);
  } catch (e) {
    return [];
  }
}

// 用 Notion filter 精準查詢「該日期+類型是否已有紀錄」（一次 subrequest）
// ⚠️ 目前無呼叫端。原用於預查 path，假設「每週三只會有一場」；
//    但預查文件內文日期打錯時會撞到別週的紀錄，被靜默擋下且 Notion 不留痕跡，
//    無法診斷。已改用 isStudyAlreadyProcessed(fileId)，與 /study/sync 批次一致。
async function isNotionAlreadyProcessed(env, dateStr, type) {
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: {
          and: [
            { property: '聚會日期', date: { equals: dateStr } },
            { property: '聚會類型', select: { equals: type } },
          ],
        },
        page_size: 1,
      }),
    });
    return (r.results || []).length > 0;
  } catch (e) {
    return false;
  }
}

// 找出符合 date+type 的既有頁面 ID（用於 overwrite 模式封存）
async function findNotionPageIds(env, dateStr, type) {
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: {
          and: [
            { property: '聚會日期', date: { equals: dateStr } },
            { property: '聚會類型', select: { equals: type } },
          ],
        },
        page_size: 10,
      }),
    });
    return (r.results || []).map(p => p.id);
  } catch (e) {
    return [];
  }
}

// 封存（軟刪除）Notion 頁面
async function archiveNotionPage(env, pageId) {
  await notionFetch(env, `/pages/${pageId}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: true }),
  });
}

// 寫入新 schema：properties 只放短欄位 + summary；長內容寫入 page body 為 markdown blocks
// processingInfo 可選：{ processedAt: Date, elapsedSec: number }
//   - 寫入 Notion 的「轉檔時間」+「轉檔耗時」欄位
//   - 欄位若不存在於 DB schema，Notion API 會回 400；此時靜默 fallback（不帶這兩欄）
async function createNotionPage(env, markdown, parsed, audioUrl, processingInfo) {
  const summary = extractSummaryFromMarkdown(markdown);

  const properties = {
    '聚會主題': { title: chunkRichText(parsed.topic || '(未命名)') },
    '聚會日期': { date: { start: parsed.isoDate } },
    '聚會類型': { select: { name: parsed.type } },
    '狀態': { select: { name: '草稿' } },
  };
  if (parsed.speaker) properties['講員'] = { rich_text: chunkRichText(parsed.speaker) };
  if (summary) properties['簡易重點'] = { rich_text: chunkRichText(summary) };
  if (audioUrl) properties['錄音檔連結'] = { url: audioUrl };
  if (processingInfo) {
    properties['轉檔時間'] = { date: { start: processingInfo.processedAt.toISOString() } };
    // note：附在耗時後面的括號說明（例：加速輪轉的寫「加速輪」），原本的轉檔流程不帶
    const took = formatDuration(processingInfo.elapsedSec) + (processingInfo.note ? `（${processingInfo.note}）` : '');
    properties['轉檔耗時'] = { rich_text: chunkRichText(took) };
  }

  const children = markdownToNotionBlocks(markdown);
  const initialChildren = children.slice(0, 100);
  const restChildren = children.slice(100);

  async function createAndAppend(props) {
    const data = await notionFetch(env, '/pages', {
      method: 'POST',
      body: JSON.stringify({
        parent: { database_id: env.NOTION_DATABASE_ID },
        properties: props,
        children: initialChildren,
      }),
    });
    await addAudioDoneId(env, fileIdFromUrl(audioUrl));
    if (restChildren.length > 0) {
      console.log(`[createNotionPage] 主體 100 已寫，附加 ${restChildren.length} blocks`);
      await notionAppendChildrenBatched(env, data.id, restChildren);
    }
    return data.id;
  }

  try {
    return await createAndAppend(properties);
  } catch (e) {
    // 若是「轉檔時間 / 轉檔耗時」這兩欄不存在的 schema 錯誤 → 拿掉重試一次
    // 避免使用者忘記在 Notion DB 加欄位整個壞掉
    const isSchemaErr = /轉檔時間|轉檔耗時|property is not valid|Could not find property/i.test(e.message);
    if (processingInfo && isSchemaErr) {
      console.warn(`[createNotionPage] schema 缺欄位，移除時間欄位重試：${e.message}`);
      delete properties['轉檔時間'];
      delete properties['轉檔耗時'];
      return await createAndAppend(properties);
    }
    throw e;
  }
}

// 把秒數格式化為「Nm Ns」中文：例如 95 → 「1分35秒」、45 → 「45秒」
function formatDuration(sec) {
  if (sec == null || isNaN(sec)) return '';
  if (sec < 60) return `${sec}秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}分${s}秒` : `${m}分`;
}

// =============================================================================
// 預查文件同步（Drive 預查資料夾 → Notion 週三晚間紀錄）
// =============================================================================

const STUDY_EXTS = ['.docx', '.pdf', '.doc', '.pptx', '.ppt'];
const STUDY_MIME_TYPES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/msword', // .doc
  'application/pdf', // .pdf
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'application/vnd.ms-powerpoint', // .ppt
];
// PPT 類：extractDocText 時要轉成 Google Slides（而非 Docs）再 export 文字
const STUDY_PPT_MIMES = [
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
];
const SPEAKER_TITLES = ['弟兄', '姊妹', '執事', '傳道', '神學生'];

// 自產預覽 PDF 統一收納的子資料夾名稱（建在來源檔所在的書卷資料夾底下，不存在就建立）
const STUDY_OUTPUT_FOLDER = '_轉檔產出';

function isStudyFile(name, mimeType) {
  // 系統自產的預覽 PDF（PPT/Word 轉出）不是預查文件，排除，否則會再被掃成新的待轉檔
  // ⚠️ 雙保險之一：另一道是 scanStudyFolder 不遞迴進 STUDY_OUTPUT_FOLDER。
  //    改動自產檔名時這條 regex 必須同步改，否則會無限循環生成。
  if (/_投影片\.pdf$/i.test(name || '')) return false;
  if (mimeType && STUDY_MIME_TYPES.indexOf(mimeType) >= 0) return true;
  const lower = (name || '').toLowerCase();
  return STUDY_EXTS.some(ext => lower.endsWith(ext));
}

// 讀已知講員清單（優先 Config Sheet，fallback 環境變數；逗號 / 分號 / 換行分隔）
async function getKnownSpeakers(env) {
  const raw = await getConfigValue(env, 'KNOWN_SPEAKERS', env.KNOWN_SPEAKERS || '');
  return raw.split(/[,，;；\n]/).map(s => s.trim()).filter(Boolean);
}

function parseStudyFilename(name, knownSpeakers) {
  knownSpeakers = knownSpeakers || [];

  // 經 LINE 小幫手傳上來的檔，檔名是「yyyyMMdd_HHmmss_傳送者_原檔名」（較早的只有 HHmmss）。
  // 主題照原檔名解析；原檔名沒寫講員，就用傳送者，對得到講員清單時補上職稱（林信得 → 林信得弟兄）。
  // 有人事後手動改成標準檔名時不會符合這個格式，照下面的規則走。
  const lineSaved = name.replace(/\.(docx|pdf|doc|pptx|ppt)$/i, '').match(/^(?:\d{8}_)?\d{6}_([^_]+)_(.+)$/);
  if (lineSaved) {
    const inner = parseStudyFilename(lineSaved[2], knownSpeakers);
    if (inner.speaker) return inner;
    const sender = lineSaved[1].trim();
    return { topic: inner.topic, speaker: knownSpeakers.find(sp => sp.startsWith(sender)) || sender };
  }
  const base = name.replace(/\.(docx|pdf|doc|pptx|ppt)$/i, '')
    // 去掉開頭流水號：「16.士師記第13章預查」的「16.」，以及沒有分隔符的「01路得記導讀」。
    // 沒分隔符時只吃 1~2 位數且後面不接數字，「2026年度…」才不會被咬掉前兩位。
    .replace(/^(?:\d+[.、_\-\s]+|\d{1,2}(?!\d))\s*/, '')
    .trim();
  const titlePattern = SPEAKER_TITLES.join('|');

  // 0. 優先匹配已知講員（最長優先，例如「黃以諾執事」優先於「黃以諾」）
  if (knownSpeakers.length) {
    const sorted = [...knownSpeakers].sort((a, b) => b.length - a.length);
    for (const sp of sorted) {
      if (base.endsWith(sp)) {
        const topic = base.substring(0, base.length - sp.length).replace(/[_\-\s—–]+$/, '');
        if (topic.length > 0) return { topic, speaker: sp };
      }
    }
  }

  // 1. 用 _ 或 -- 明確分隔，最後一段是 2-8 字純中文 → speaker
  const sepParts = base.split(/_+|--+/);
  if (sepParts.length > 1) {
    const last = sepParts[sepParts.length - 1].trim();
    if (last.length >= 2 && last.length <= 8 && /^[一-龥]+$/.test(last)) {
      return {
        topic: sepParts.slice(0, -1).join('_').replace(/[\-\s—–]+$/, ''),
        speaker: last,
      };
    }
  }

  // 2. 結尾「N 字中文 + 職稱」（先試 3 字 = 最常見 → 2 → 4）
  for (const n of [3, 2, 4]) {
    const re = new RegExp(`([\\u4e00-\\u9fa5]{${n}}(?:${titlePattern}))$`);
    const m = base.match(re);
    if (m) {
      const speaker = m[1];
      const topic = base.substring(0, base.length - speaker.length).replace(/[_\-\s—–]+$/, '');
      if (topic.length > 0) return { topic, speaker };
    }
  }

  // 3. 結尾「預查 + 2-4 字中文」(沒職稱的版本，例如「徒二預查-信得」變體)
  const m3 = base.match(/預查([一-龥]{2,4})$/);
  if (m3) {
    const speaker = m3[1];
    return { topic: base.substring(0, base.length - speaker.length), speaker };
  }

  // 4. 都沒匹配 → 整個檔名當 topic
  return { topic: base, speaker: '' };
}

function parseDateFromText(text) {
  if (!text) return null;
  // 西元年：2026/04/15、2026-04-15、2026.4.15、2026年4月15日
  let m = text.match(/(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})/);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y >= 2018 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
      return `${y}-${pad2(mo)}-${pad2(d)}`;
  }
  // 緊湊：20260415
  m = text.match(/(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)/);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y >= 2018 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
      return `${y}-${pad2(mo)}-${pad2(d)}`;
  }
  // 民國年：115.5.20、115/5/20、115年5月20日、民國115年5月20日
  m = text.match(/(?:民國)?(\d{2,3})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})/);
  if (m) {
    const roc = +m[1], mo = +m[2], d = +m[3];
    if (roc >= 100 && roc <= 200 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
      return `${roc + 1911}-${pad2(mo)}-${pad2(d)}`;
  }
  // 年在後：10.14.2026、10/14/2026 → 2026-10-14（月日先後不定，哪個超過 12 就是日）
  m = text.match(/(?<!\d)(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})(?!\d)/);
  if (m) {
    let a = +m[1], b = +m[2];
    const y = +m[3];
    if (a > 12 && b <= 12) [a, b] = [b, a];
    if (y >= 2018 && y <= 2100 && a >= 1 && a <= 12 && b >= 1 && b <= 31)
      return `${y}-${pad2(a)}-${pad2(b)}`;
  }
  // 2 位西元短年：26/05/27、26-5-27 → 2026-05-27（前後不接其他數字，避免誤抓）
  m = text.match(/(?<!\d)(\d{2})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})(?!\d)/);
  if (m) {
    const yy = +m[1], mo = +m[2], d = +m[3];
    if (yy >= 20 && yy <= 99 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
      return `${2000 + yy}-${pad2(mo)}-${pad2(d)}`;
  }
  return null;
}

// createdTime → 「下一個週三」(包含當天) 台北時間
function getNextWednesdayTaipei(isoTime) {
  const utc = new Date(isoTime);
  const taipei = new Date(utc.getTime() + 8 * 60 * 60 * 1000);
  const dow = taipei.getUTCDay();
  const daysToAdd = (3 - dow + 7) % 7;
  taipei.setUTCDate(taipei.getUTCDate() + daysToAdd);
  return `${taipei.getUTCFullYear()}-${pad2(taipei.getUTCMonth() + 1)}-${pad2(taipei.getUTCDate())}`;
}

function detectStudyDate(content, description, createdTime) {
  // 第一優先：內文前 ~10 行
  const firstLines = (content || '').split('\n').slice(0, 12).join('\n');
  let d = parseDateFromText(firstLines);
  if (d) return { date: d, source: 'content' };
  // 第二優先：Drive description
  d = parseDateFromText(description || '');
  if (d) return { date: d, source: 'description' };
  // 第三優先：createdTime → 下個週三
  return { date: getNextWednesdayTaipei(createdTime), source: 'createdTime' };
}

// 掃描預查父資料夾下的「子資料夾」（每本書一個資料夾）
// 父層直接放的檔案不處理（通常是無法分類的主題講座）
async function listStudyDocs(env) {
  const folderId = env.DRIVE_STUDY_FOLDER_ID;
  if (!folderId) throw new Error('未設定 DRIVE_STUDY_FOLDER_ID');
  const token = await getGoogleAccessToken(env);

  // 先列出父層所有「子資料夾」
  const q = `'${folderId}' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder'`;
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`列子資料夾失敗 ${res.status}`);
  const data = await res.json();

  // 對每個子資料夾遞迴掃描音檔/文件
  const results = [];
  for (const folder of (data.files || [])) {
    await scanStudyFolder(token, folder.id, results);
  }
  return results;
}

async function scanStudyFolder(token, folderId, results) {
  const q = `'${folderId}' in parents and trashed = false`;
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,createdTime,modifiedTime,mimeType,description,parents)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return;
  const data = await res.json();
  for (const f of (data.files || [])) {
    if (f.mimeType === 'application/vnd.google-apps.folder') {
      // ⭐ 底線開頭的子資料夾一律不掃 —— 這是系統保留的收納區：
      //    _轉檔產出（自產預覽 PDF）、_重複備份（整理掉的重複檔）等。
      //    自產 PDF 若被掃成新預查會無限循環，這是雙保險之二（之一在 isStudyFile）。
      if ((f.name || '').startsWith('_')) continue;
      await scanStudyFolder(token, f.id, results);
    } else if (isStudyFile(f.name, f.mimeType)) {
      results.push(f);
    }
  }
}

// 依目前的 Drive 檔名，重新同步該預查在 Notion 的「聚會主題」與「講員」。
//
// 為什麼需要：topic/speaker 是轉檔當下從檔名解析後寫進 Notion 的快照。
// 事後整理檔名時 Notion 不會自動跟著變 —— 網站顯示的是 Notion 的值，
// 所以只改 Drive 檔名，畫面上看不出任何差別。
async function resyncStudyMeta(env, fileId, apply) {
  const token = await getGoogleAccessToken(env);
  const metaRes = await fetch(
    `${DRIVE_API}/files/${fileId}?fields=id,name&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!metaRes.ok) return { success: false, error: `Drive meta 失敗 ${metaRes.status}` };
  const file = await metaRes.json();
  const { topic, speaker } = parseStudyFilename(file.name, await getKnownSpeakers(env));

  const pageIds = await findStudyPageIdsByFileId(env, fileId);
  if (!pageIds.length) return { success: false, error: 'Notion 找不到此檔案的紀錄', name: file.name };

  if (!apply) {
    return { dryRun: true, name: file.name, topic, speaker, pageIds,
             note: '未實際更新。要執行請加 apply=1' };
  }
  const properties = { '聚會主題': { title: chunkRichText(topic || '(未命名)') } };
  if (speaker) properties['講員'] = { rich_text: chunkRichText(speaker) };

  const updated = [];
  for (const pid of pageIds) {
    await notionFetch(env, `/pages/${pid}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties }),
    });
    updated.push(pid);
  }
  console.log(`[resync] ${file.name} → topic「${topic}」speaker「${speaker}」(${updated.length} 頁)`);
  return { success: true, name: file.name, topic, speaker, updated };
}

// 把 fileIds 從 parentId 搬進 <parentId>/<folderName>/
//
// 只動 parents（addParents / removeParents），不刪檔、隨時可搬回來。
// folderName 一律以底線開頭 —— scanStudyFolder 會略過所有底線開頭的子資料夾，
// 所以搬進去的檔案就不會再出現在待處理清單。
//
// 用途：整理搬檔造成的重複預查（同內容多份，只有一份轉過檔）。
async function moveFilesToSubfolder(env, parentId, folderName, fileIds, apply) {
  const token = await getGoogleAccessToken(env);
  if (!apply) {
    return { dryRun: true, parentId, folderName, count: fileIds.length, fileIds,
             note: '未實際搬移。要執行請加 apply=1' };
  }
  const destId = await ensureChildFolder(token, parentId, folderName);
  const moved = [], failed = [];
  for (const id of fileIds) {
    try {
      const r = await fetch(
        `${DRIVE_API}/files/${id}?addParents=${destId}&removeParents=${parentId}` +
        `&fields=id,name,parents&supportsAllDrives=true`,
        { method: 'PATCH', headers: { Authorization: `Bearer ${token}` } }
      );
      if (!r.ok) {
        failed.push({ id, error: `${r.status}: ${(await r.text()).substring(0, 120)}` });
        continue;
      }
      const f = await r.json();
      moved.push({ id, name: f.name });
    } catch (e) {
      failed.push({ id, error: e.message });
    }
  }
  console.log(`[move] ${moved.length} 個搬進 ${folderName}/，失敗 ${failed.length}`);
  return { dryRun: false, destFolderId: destId, folderName, moved, failed,
           movedCount: moved.length, failedCount: failed.length };
}

// 取得（必要時建立）指定父資料夾底下的同名子資料夾，回傳 folderId
// 用於把自產的預覽 PDF 收進 <書卷資料夾>/_轉檔產出/，不弄亂來源資料夾
async function ensureChildFolder(token, parentId, name) {
  const q = encodeURIComponent(
    `name = '${name.replace(/'/g, "\\'")}' and '${parentId}' in parents ` +
    `and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const listRes = await fetch(
    `${DRIVE_API}/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (listRes.ok) {
    const found = ((await listRes.json()).files || [])[0];
    if (found) return found.id;
  }
  const createRes = await fetch(`${DRIVE_API}/files?supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    }),
  });
  if (!createRes.ok) {
    throw new Error(`建立子資料夾失敗 ${createRes.status}: ${(await createRes.text()).substring(0, 200)}`);
  }
  return (await createRes.json()).id;
}

// 把 .docx/.pdf 轉成 Google Doc 再 export 純文字
async function extractDocText(env, file) {
  const token = await getGoogleAccessToken(env);
  // Step 1: copy 成對應的 Google 編輯器格式（Drive 會自動轉換）
  // - doc/docx/pdf → Google Docs
  // - ppt/pptx → Google Slides（Slides 也支援 text/plain export，逐張投影片文字依序輸出）
  const isPpt = STUDY_PPT_MIMES.indexOf(file.mimeType) >= 0 || /\.pptx?$/i.test(file.name || '');
  const isPdf = file.mimeType === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  const targetMime = isPpt ? 'application/vnd.google-apps.presentation' : 'application/vnd.google-apps.document';
  const copyRes = await fetch(
    `${DRIVE_API}/files/${file.id}/copy?supportsAllDrives=true`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `_temp_study_${Date.now()}`,
        mimeType: targetMime,
      }),
    }
  );
  if (!copyRes.ok) {
    throw new Error(`Drive copy 失敗 ${copyRes.status}: ${(await copyRes.text()).substring(0, 200)}`);
  }
  const { id: tempId } = await copyRes.json();

  let text;
  let slidesPdfId = null;
  let slidesPdfError = null;
  try {
    // Step 2: export plain text
    const exportRes = await fetch(
      `${DRIVE_API}/files/${tempId}/export?mimeType=text/plain`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!exportRes.ok) {
      throw new Error(`Drive export 失敗 ${exportRes.status}: ${(await exportRes.text()).substring(0, 200)}`);
    }
    text = await exportRes.text();

    // Step 2b: 產出「完整文件」PDF 供 meeting 頁嵌 Drive 預覽（全頁直向捲動）。
    // 純文字 export 抽不到圖片裡的字（圖表、事件地圖等），所以三種來源都要有 PDF：
    //   - pdf  → 原檔本身就是 PDF，直接沿用，不轉檔、不佔空間（0 subrequest）
    //   - ppt  → 由暫存 Google Slides 轉出
    //   - word → 由暫存 Google Docs 轉出
    // 失敗不致命 —— 文字照樣寫入，只是沒有預覽區塊。
    if (isPdf) {
      slidesPdfId = file.id;
    } else {
      try {
        slidesPdfId = await exportPreviewPdf(token, tempId, file, isPpt);
        console.log(`[extractDocText] 預覽 PDF 已存: ${slidesPdfId}`);
      } catch (e) {
        console.warn(`[extractDocText] 預覽 PDF 轉出失敗（不影響文字）: ${e.message}`);
        slidesPdfError = e.message;  // 帶回 API 回應方便 debug
      }
    }
  } finally {
    // Step 3: 移到垃圾桶（用 PATCH trashed:true，比 DELETE 永久刪除更可靠 —
    // SA 對共用 Drive 內的檔案常沒有永久刪除權限，DELETE 會回 404）
    try {
      const trashRes = await fetch(`${DRIVE_API}/files/${tempId}?supportsAllDrives=true`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
      if (!trashRes.ok) {
        console.warn(`[extractDocText] 移除暫存失敗 ${trashRes.status}: tempId=${tempId}, body=${(await trashRes.text()).substring(0, 200)}`);
      }
    } catch (e) {
      console.warn(`[extractDocText] 移除暫存錯誤: ${e.message}, tempId=${tempId}`);
    }
  }
  return { text, slidesPdfId, slidesPdfError };
}

// 把（已轉成 Google Slides 的）暫存檔匯出成 PDF，上傳回原始檔所在資料夾
// 檔名：<原檔名去副檔名>_投影片.pdf；同名舊檔先移垃圾桶（overwrite 重跑不累積）
// 注意：Drive export API 有 10MB 上限，超過時 fallback 到 docs.google.com 的 export 端點
async function exportPreviewPdf(token, tempId, srcFile, isPpt) {
  // 1. export PDF bytes（官方 API → 超限時 fallback）
  // ⚠️ fallback 端點依暫存檔的型別而不同：Slides 用 /presentation/，Docs 用 /document/。
  //    用錯會在「檔案 >10MB 走 fallback」時才失敗，是個間歇性的坑。
  let pdfRes = await fetch(
    `${DRIVE_API}/files/${tempId}/export?mimeType=application/pdf`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!pdfRes.ok) {
    console.warn(`[previewPdf] 官方 export ${pdfRes.status}，改用 docs.google.com export`);
    const fallbackUrl = isPpt
      ? `https://docs.google.com/presentation/d/${tempId}/export/pdf`
      : `https://docs.google.com/document/d/${tempId}/export?format=pdf`;
    pdfRes = await fetch(fallbackUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!pdfRes.ok) throw new Error(`${isPpt ? 'Slides' : 'Docs'}→PDF export 失敗 ${pdfRes.status}`);
  }
  const pdfBytes = await pdfRes.arrayBuffer();

  // 檔名沿用 _投影片.pdf 後綴（Word 產出也用同一個）——
  // isStudyFile() 的排除 regex 綁在這個字串上，改名必須同步改那裡，否則無限循環。
  const pdfName = String(srcFile.name || 'preview').replace(/\.(pptx|ppt|docx|doc)$/i, '') + '_投影片.pdf';
  const srcParent = (srcFile.parents && srcFile.parents[0]) || srcFile.parentId || null;

  // 2. 收進 <來源資料夾>/_轉檔產出/，不存在就建立；建不出來就退回來源資料夾
  let parent = srcParent;
  if (srcParent) {
    try {
      parent = await ensureChildFolder(token, srcParent, STUDY_OUTPUT_FOLDER);
    } catch (e) {
      console.warn(`[previewPdf] 子資料夾取得失敗，改存來源資料夾: ${e.message}`);
    }
  }

  // 3. 同名舊 PDF 先清（重跑時避免累積）
  //    同時清子資料夾與來源資料夾 —— 後者是為了收拾這次改動前留在來源資料夾的舊檔
  if (parent) {
    try {
      const scopes = [`'${parent}' in parents`];
      if (srcParent && srcParent !== parent) scopes.push(`'${srcParent}' in parents`);
      const q = encodeURIComponent(
        `name = '${pdfName.replace(/'/g, "\\'")}' and (${scopes.join(' or ')}) and trashed = false`
      );
      const listRes = await fetch(
        `${DRIVE_API}/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (listRes.ok) {
        for (const f of ((await listRes.json()).files || [])) {
          await fetch(`${DRIVE_API}/files/${f.id}?supportsAllDrives=true`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ trashed: true }),
          });
        }
      }
    } catch (e) { console.warn(`[previewPdf] 清舊檔失敗（略過）: ${e.message}`); }
  }

  // 4. multipart 上傳
  const boundary = 'pdf_' + Date.now();
  const enc = new TextEncoder();
  const metaObj = { name: pdfName, mimeType: 'application/pdf' };
  if (parent) metaObj.parents = [parent];
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metaObj)}\r\n` +
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.byteLength + pdfBytes.byteLength + tail.byteLength);
  body.set(head, 0);
  body.set(new Uint8Array(pdfBytes), head.byteLength);
  body.set(tail, head.byteLength + pdfBytes.byteLength);

  const upRes = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    }
  );
  if (!upRes.ok) throw new Error(`PDF 上傳失敗 ${upRes.status}: ${(await upRes.text()).substring(0, 200)}`);
  const upData = await upRes.json();
  return upData.id;
}

// 清理殘留的 _temp_study_* 暫存檔（給手動觸發或日後 cron 用）
//
// 安全保護（每一筆檔案都要全部通過才會被處理）：
//   1. 檔名 regex 必須完全符合 /^_temp_study_\d{10,16}$/（無副檔名，純 timestamp）
//   2. mimeType 必須是 application/vnd.google-apps.document（Google Doc）
//   3. 擁有者必須是當前 Service Account（我們建的才能刪）
//   4. 不用永久刪除，改用 PATCH trashed:true 移到垃圾桶（30 天內可救回）
//
// 任何一項不符 → 略過該檔，記到 skipped。
const TEMP_NAME_RE = /^_temp_study_\d{10,16}$/;
const GDOC_MIME = 'application/vnd.google-apps.document';

// 代理 Drive 錄音檔（解決 native <audio> 拿不到公開連結的問題）
// 透傳 Range header 讓瀏覽器可以拖曳定位
async function handleAudioStream(env, fileId, request, origin) {
  let token;
  try { token = await getGoogleAccessToken(env); }
  catch (e) { return new Response('Auth failed: ' + e.message, { status: 500 }); }

  const driveUrl = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const fwd = { Authorization: `Bearer ${token}` };
  const range = request.headers.get('Range');
  if (range) fwd.Range = range;

  const driveRes = await fetch(driveUrl, { headers: fwd });
  if (!driveRes.ok && driveRes.status !== 206) {
    return new Response('Drive fetch failed: ' + driveRes.status, { status: driveRes.status });
  }

  const out = new Headers();
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = driveRes.headers.get(h);
    if (v) out.set(h, v);
  }
  if (!out.get('Accept-Ranges')) out.set('Accept-Ranges', 'bytes');
  if (!out.get('Content-Type')) out.set('Content-Type', 'audio/mpeg');
  out.set('Access-Control-Allow-Origin', origin);
  out.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  out.set('Cache-Control', 'public, max-age=3600');

  if (request.method === 'HEAD') {
    return new Response(null, { status: driveRes.status, headers: out });
  }
  return new Response(driveRes.body, { status: driveRes.status, headers: out });
}

async function cleanupStudyTempFiles(env) {
  const token = await getGoogleAccessToken(env);

  // 取得當前 SA email（用來比對檔案擁有者）
  const saEmail = (env.SERVICE_ACCOUNT_KEY && JSON.parse(env.SERVICE_ACCOUNT_KEY).client_email) || '';

  // 即使 query 有 'name contains'，後面還會逐筆嚴格比對，所以 query 寬鬆無妨
  const query = encodeURIComponent("name contains '_temp_study_' and trashed = false");
  const listRes = await fetch(
    `${DRIVE_API}/files?q=${query}&fields=files(id,name,mimeType,owners)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!listRes.ok) {
    throw new Error(`掃描失敗 ${listRes.status}: ${(await listRes.text()).substring(0, 200)}`);
  }
  const { files = [] } = await listRes.json();

  const result = { found: files.length, deleted: [], skipped: [], failed: [], saEmail };

  for (const f of files) {
    const ownerEmail = (f.owners && f.owners[0] && f.owners[0].emailAddress) || '';

    // 安全檢查 1：檔名 regex
    if (!TEMP_NAME_RE.test(f.name)) {
      result.skipped.push({ id: f.id, name: f.name, reason: 'name not matching /^_temp_study_\\d+$/' });
      continue;
    }
    // 安全檢查 2：mimeType
    if (f.mimeType !== GDOC_MIME) {
      result.skipped.push({ id: f.id, name: f.name, reason: `mimeType is ${f.mimeType}, not Google Doc` });
      continue;
    }
    // 安全檢查 3：擁有者 — 只擋「明確有 owner 且不是 SA」的檔
    // 共用雲端硬碟的檔案 owner 為空白，配合 name regex + Google Doc mimeType 兩道檢查已足夠安全
    if (ownerEmail && saEmail && ownerEmail !== saEmail) {
      result.skipped.push({ id: f.id, name: f.name, reason: `owner is ${ownerEmail}, not SA ${saEmail}` });
      continue;
    }

    // 三項都通過，移到垃圾桶（非永久刪除）
    try {
      const trashRes = await fetch(`${DRIVE_API}/files/${f.id}?supportsAllDrives=true`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
      if (trashRes.ok) {
        result.deleted.push({ id: f.id, name: f.name, owner: ownerEmail });
      } else {
        const errText = (await trashRes.text()).substring(0, 200);
        result.failed.push({ id: f.id, name: f.name, owner: ownerEmail, status: trashRes.status, error: errText });
      }
    } catch (e) {
      result.failed.push({ id: f.id, name: f.name, owner: ownerEmail, error: e.message });
    }
  }

  console.log(`[cleanup] 掃到 ${result.found}，符合條件移除 ${result.deleted.length}，略過 ${result.skipped.length}，失敗 ${result.failed.length}`);
  return result;
}

// 純文字啟發式 → Notion blocks（保留段落結構）
function textToNotionBlocks(text) {
  const blocks = [];
  const lines = text.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // 不再 cap：呼叫端會把超過 100 的 children 分批 append（見 notionAppendChildrenBatched）

    // # / ## / ### 標題
    if (line.match(/^#+\s+/)) {
      const level = (line.match(/^(#+)/) || ['', ''])[1].length;
      const content = line.replace(/^#+\s+/, '');
      blocks.push(makeBlock(level <= 1 ? 'heading_2' : 'heading_3', content));
    }
    // 中文標號當小標：「一、」「二、」「壹、」「貳、」... (但要夠短，避免長段落被誤判)
    else if (line.match(/^[一二三四五六七八九十壹貳參肆伍陸柒捌玖拾]+、/) && line.length < 60) {
      blocks.push(makeBlock('heading_3', line));
    }
    // bullet
    else if (line.match(/^[-•*●]\s+/)) {
      blocks.push(makeBlock('bulleted_list_item', line.replace(/^[-•*●]\s+/, '')));
    }
    // 一般段落
    else {
      blocks.push(makeBlock('paragraph', line));
    }
  }
  return blocks;
}

// 列出所有預查文件（快速，不讀內容，純用 createdTime → 下個週三估計日期）
async function handleStudyList(env) {
  const docs = await listStudyDocs(env);
  const knownSpeakers = await getKnownSpeakers(env);
  return {
    docs: docs.map(doc => {
      const { topic, speaker } = parseStudyFilename(doc.name, knownSpeakers);
      const estimatedDate = getNextWednesdayTaipei(doc.createdTime);
      return {
        id: doc.id,
        name: doc.name,
        topic,
        speaker,
        estimatedDate,
        url: `https://drive.google.com/file/d/${doc.id}/view`,
        sizeMB: doc.size ? +(doc.size / 1024 / 1024).toFixed(1) : null,
        createdTime: doc.createdTime,
      };
    }),
    count: docs.length,
  };
}

// 處理單篇預查（從前端點擊觸發）
// overwrite=true：找到同 date+type 的舊紀錄先封存，再建新的（用於重跑覆蓋）
// requireContentDate=true：日期只能從 createdTime 取得時拒絕寫入（避免搬檔後 createdTime 全相同造成誤撞）
// dateOverride（YYYY-MM-DD）：直接指定日期，跳過偵測（用於人工推算補寫）
async function processSingleStudyDoc(env, fileId, overwrite, requireContentDate, dateOverride) {
  const t0 = Date.now();
  const token = await getGoogleAccessToken(env);
  const metaRes = await fetch(
    `${DRIVE_API}/files/${fileId}?fields=id,name,size,createdTime,description,mimeType,parents&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!metaRes.ok) {
    return { success: false, error: `Drive meta 失敗 ${metaRes.status}` };
  }
  const file = await metaRes.json();

  const { topic, speaker } = parseStudyFilename(file.name, await getKnownSpeakers(env));
  console.log(`[study/process] ${file.name}${overwrite ? ' (overwrite)' : ''}`);

  let text, slidesPdfId, slidesPdfError;
  try {
    ({ text, slidesPdfId, slidesPdfError } = await extractDocText(env, file));
  } catch (e) {
    return { success: false, error: '抽取內文失敗：' + e.message };
  }

  // 日期：優先用人工指定的 dateOverride，否則自動偵測
  let dateStr, dateSrc;
  if (dateOverride && /^\d{4}-\d{2}-\d{2}$/.test(dateOverride)) {
    dateStr = dateOverride;
    dateSrc = 'override';
  } else {
    const dateInfo = detectStudyDate(text, file.description, file.createdTime);
    dateStr = dateInfo.date;
    dateSrc = dateInfo.source;
  }
  const type = '週三晚間';

  // 防護：日期只能靠 createdTime 時拒絕（搬檔後 createdTime 全部相同，會誤撞）
  if (requireContentDate && dateSrc === 'createdTime') {
    console.warn(`[study/process] ✗ ${file.name} 無內文/description 日期，拒絕寫入（避免 createdTime 誤撞）`);
    return {
      success: false,
      error: '無法從內文或 description 取得日期（createdTime 不可信），已跳過，需手動指定日期',
      topic, speaker,
      date: null,
      dateSource: 'rejected',
    };
  }

  // 重複處理：overwrite → 封存「這份文件」的舊紀錄；否則同檔已存在就跳過
  //
  // ⭐ 去重與封存都以 fileId 為準，跟 /study/sync 批次一致。
  //    不用 date+type：預查文件內文日期打錯時會撞到別週的紀錄，
  //    導致合法的新文件被靜默擋下（且預查失敗不建 placeholder，Notion 不留痕跡）。
  //    改用 fileId 後，撞日期的兩份預查會並存於同一天，讓人看得見再去 Notion 手動改日期。
  let archived = 0;
  if (overwrite) {
    const ids = await findStudyPageIdsByFileId(env, file.id);
    for (const pid of ids) {
      try { await archiveNotionPage(env, pid); archived++; }
      catch (e) { console.warn(`[study/process] 封存 ${pid} 失敗: ${e.message}`); }
    }
    if (archived) console.log(`[study/process] 封存 ${archived} 筆同檔舊紀錄 (fileId=${file.id})`);
  } else if (await isStudyAlreadyProcessed(env, file.id)) {
    return { success: false, error: 'Notion 已有此檔案的紀錄（如需重跑請加 overwrite=1）' };
  }

  const elapsedSec = Math.round((Date.now() - t0) / 1000);
  const properties = {
    '聚會主題': { title: chunkRichText(topic) },
    '聚會日期': { date: { start: `${dateStr}T${STUDY_MEETING_TIME}:00+08:00` } },
    '聚會類型': { select: { name: type } },
    '狀態': { select: { name: '草稿' } },
    '預查資料連結': { url: `https://drive.google.com/file/d/${file.id}/view` },
    '轉檔時間': { date: { start: new Date().toISOString() } },
    '轉檔耗時': { rich_text: chunkRichText(formatDuration(elapsedSec)) },
  };
  if (speaker) properties['講員'] = { rich_text: chunkRichText(speaker) };
  if (slidesPdfId) properties['投影片'] = { url: `https://drive.google.com/file/d/${slidesPdfId}/view` };
  // 預查不寫「簡易重點」(C 方案：留空，校稿時自填)

  try {
    const allChildren = textToNotionBlocks(text);
    let data;
    try {
      data = await notionFetch(env, '/pages', {
        method: 'POST',
        body: JSON.stringify({
          parent: { database_id: env.NOTION_DATABASE_ID },
          properties,
          children: allChildren.slice(0, 100),
        }),
      });
    } catch (e) {
      // Notion DB 沒有「投影片」屬性 → 拿掉重試（避免 schema 缺欄位整個失敗）
      if (properties['投影片'] && /投影片|property is not valid|Could not find property/i.test(e.message)) {
        console.warn(`[study/process] 無「投影片」屬性，去掉重試: ${e.message}`);
        delete properties['投影片'];
        data = await notionFetch(env, '/pages', {
          method: 'POST',
          body: JSON.stringify({
            parent: { database_id: env.NOTION_DATABASE_ID },
            properties,
            children: allChildren.slice(0, 100),
          }),
        });
      } else throw e;
    }
    if (allChildren.length > 100) {
      console.log(`[study/process] 主體 100 已寫，附加 ${allChildren.length - 100} blocks`);
      await notionAppendChildrenBatched(env, data.id, allChildren.slice(100));
    }
    // 問題討論抽到試算表；失敗不影響轉檔（之後可用 /admin/extract-questions 補）
    try {
      const q = await saveDiscussionQuestions(env, { notionId: data.id, docDate: dateStr, topic, text, force: !!overwrite });
      console.log(`[study/process] 問題討論 ${q.count || 0} 題${q.error ? `（${q.error}）` : ''}`);
    } catch (e) { console.warn('[study/process] 問題討論寫入失敗（不影響轉檔）:', e.message); }
    return {
      success: true,
      notionId: data.id,
      topic, speaker,
      date: dateStr,
      dateSource: dateSrc,
      archived,
      elapsedSec,
      blocks: allChildren.length,
      slidesPdfId: slidesPdfId || null,
      slidesPdfError: slidesPdfError || null,
    };
  } catch (e) {
    return { success: false, error: 'Notion 寫入失敗：' + e.message };
  }
}

// 主處理流程（批次）
async function handleStudySync(env, limit) {
  const docs = await listStudyDocs(env);
  console.log(`[study] 掃描到 ${docs.length} 個預查檔案`);

  const knownSpeakers = await getKnownSpeakers(env);
  const result = {
    total: docs.length,
    limit,
    processed: [],
    skipped: [],
    failed: [],
  };

  let count = 0;
  for (const doc of docs) {
    if (count >= limit) {
      result.remaining = docs.length - result.processed.length - result.skipped.length - result.failed.length;
      break;
    }

    const { topic, speaker } = parseStudyFilename(doc.name, knownSpeakers);
    try {
      console.log(`[study] 處理 ${doc.name}`);

      // dedup 提前：用 fileId 查「預查資料連結」，已存在就跳過、不浪費 docx 下載+解析
      if (await isStudyAlreadyProcessed(env, doc.id)) {
        result.skipped.push({ name: doc.name, reason: 'Notion 已有此檔案的紀錄' });
        count++;
        continue;
      }

      // 讀內容（用於日期偵測 + Notion body）
      const { text, slidesPdfId } = await extractDocText(env, doc);

      const dateInfo = detectStudyDate(text, doc.description, doc.createdTime);
      const dateStr = dateInfo.date;
      const type = '週三晚間';

      // 組裝 properties
      const properties = {
        '聚會主題': { title: chunkRichText(topic) },
        '聚會日期': { date: { start: `${dateStr}T${STUDY_MEETING_TIME}:00+08:00` } },
        '聚會類型': { select: { name: type } },
        '狀態': { select: { name: '草稿' } },
        '預查資料連結': { url: `https://drive.google.com/file/d/${doc.id}/view` },
      };
      if (speaker) properties['講員'] = { rich_text: chunkRichText(speaker) };
      if (slidesPdfId) properties['投影片'] = { url: `https://drive.google.com/file/d/${slidesPdfId}/view` };
      // 預查不寫「簡易重點」

      // 寫入 Notion（分批：先 100，超過的 append）
      const allChildren = textToNotionBlocks(text);
      const data = await notionFetch(env, '/pages', {
        method: 'POST',
        body: JSON.stringify({
          parent: { database_id: env.NOTION_DATABASE_ID },
          properties,
          children: allChildren.slice(0, 100),
        }),
      });
      if (allChildren.length > 100) {
        await notionAppendChildrenBatched(env, data.id, allChildren.slice(100));
      }
      try {
        await saveDiscussionQuestions(env, { notionId: data.id, docDate: dateStr, topic, text });
      } catch (e) { console.warn('[study] 問題討論寫入失敗（不影響轉檔）:', e.message); }

      result.processed.push({
        name: doc.name,
        date: dateStr,
        dateSource: dateInfo.source,
        topic,
        speaker,
        notionId: data.id,
      });
      count++;
    } catch (e) {
      console.error(`[study] ${doc.name} 失敗: ${e.message}`);
      result.failed.push({ name: doc.name, topic, speaker, error: e.message });
      count++;
    }
  }

  if (!result.remaining) {
    result.remaining = docs.length - result.processed.length - result.skipped.length - result.failed.length;
  }
  return result;
}

// =============================================================================
// 主處理流程
// =============================================================================

// 每日排程：找近期上傳的音檔，逐一處理
// 排程處理：
// - 每次 cron 最多處理 QUOTA_PER_RUN 筆（env 預設 5；free tier subrequest 限 50）
// - 優先順序：今天 createdTime > 今天 0:00 的檔 → 其他依檔名（日期）desc
// - 已存在於 Notion 的（date+type 對應）自動跳過
// - 失敗不算進 quota，下次 cron 會再試
// cron sweeper：先清卡死、再重跑一個待重試項目
// 回傳 true = 本輪 cron 已用掉預算做重試（呼叫端應跳過新檔處理，避免一次 invocation 做太多事爆 subrequest）
// 偵測卡死：in-flight 狀態 + 最後編輯 >15 分鐘前 → 視為 waitUntil 被 CF kill，改標待重試。
// 每輪 cron 都跑（很便宜，1 個 subrequest），不管這輪能不能做重試。
async function detectStuckPages(env) {
  const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  try {
    const stuck = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: {
          and: [
            { or: IN_FLIGHT_STATUSES.map(s => ({ property: '狀態', select: { equals: s } })) },
            { timestamp: 'last_edited_time', last_edited_time: { before: cutoff } },
          ],
        },
        page_size: 10,
      }),
    });
    for (const p of (stuck.results || [])) {
      // 超時紀錄：卡在哪一步、卡了多久
      const stage = p.properties?.['狀態']?.select?.name || '?';
      const lastEdited = p.last_edited_time ? new Date(p.last_edited_time) : null;
      const stuckMin = lastEdited ? Math.round((Date.now() - lastEdited.getTime()) / 60000) : '?';
      // 從「處理錯誤」的「第N次嘗試」標記還原計數（否則重試被 kill 會被重標 1/3，計數歸零永遠到不了 2/3）
      const prevErr = getRichText(p.properties?.['處理錯誤']) || '';
      const am = prevErr.match(/第(\d+)次嘗試/);
      const attemptsSoFar = am ? parseInt(am[1], 10) : 1;
      const msg = `逾時：第${attemptsSoFar}次嘗試卡在「${stage}」約 ${stuckMin} 分鐘（背景任務被中斷），已自動排入重試`;
      await markForRetry(env, p.id, attemptsSoFar, msg);
    }
    if (stuck.results && stuck.results.length) console.log(`[sweep] ${stuck.results.length} 筆卡死 → 待重試`);
  } catch (e) {
    console.warn('[sweep] 偵測卡死失敗:', e.message);
  }
}

// 同一份失敗後至少隔這麼久才再試，這段時間先轉別份（2026-11-30 使用者決定）。
// Google 忙線常持續一段時間，隔太近三次機會會在同一段忙線裡用完。手動按「重試」不受限。
const RETRY_MIN_GAP_HOURS = 6;

// 找下一個要重試的：上次失敗超過 RETRY_MIN_GAP_HOURS、聚會日期最新的「待重試 N/3」。
//
// 上次失敗的時間看 Notion 的最後編輯時間：在 Notion 手動改過那一筆，會從改的時間重新算。
//
// ⚠️ 每個狀態分開查，不能用一個 or 查詢。Notion 對「select 選項不存在」的過濾會整個回 400，
//    而「待重試 2/3」這個選項要等第一次重試失敗才會被自動建立 —— 合在一起查的話，
//    查詢永遠失敗 → 永遠沒有重試 → 永遠建不出 2/3，死結。
//    2026-06～09 就是這樣：54 筆卡在「待重試 1/3」兩個多月，一次都沒被重試過。
//
// 為什麼挑聚會日期最新的：舊錄音的重試可能積一大串，新的主日講道失敗時不該排在它們後面。
// 同一份連續失敗最多 3 次就會轉「失敗」，不會一直插隊。
async function findNextRetryPage(env) {
  let best = null;
  const cutoff = new Date(Date.now() - RETRY_MIN_GAP_HOURS * 60 * 60 * 1000).toISOString();
  for (let n = 1; n < MAX_PROCESS_ATTEMPTS; n++) {
    const status = `待重試 ${n}/${MAX_PROCESS_ATTEMPTS}`;
    try {
      const q = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
        method: 'POST',
        body: JSON.stringify({
          filter: {
            and: [
              { property: '狀態', select: { equals: status } },
              { timestamp: 'last_edited_time', last_edited_time: { before: cutoff } },
            ],
          },
          sorts: [{ property: '聚會日期', direction: 'descending' }],
          page_size: 1,
        }),
      });
      const p = (q.results || [])[0];
      const dateOf = (pg) => pg?.properties?.['聚會日期']?.date?.start || '';
      if (p && (!best || dateOf(p) > dateOf(best))) best = p;
    } catch (e) {
      console.warn(`[sweep] 查「${status}」失敗（選項還不存在時正常，視為 0 筆）: ${e.message}`);
    }
  }
  return best;
}

// 在「同一筆」Notion 頁上重跑轉檔（自動重試、手動按重試共用）。回傳是否成功。
// 這就是「全新 invocation 的全新預算」—— 跟原本失敗時是不同次 worker 執行。
async function rerunPage(env, page, attemptsSoFar, label) {
  const tag = page.id.substring(0, 8);
  const fileId = fileIdFromUrl(page.properties?.['錄音檔連結']?.url);
  if (!fileId) {
    console.warn(`[rerun] ${tag} 無 fileId → 永久失敗`);
    await markPageFailed(env, page.id, '無法取得錄音 fileId，無法重試');
    return false;
  }
  console.log(`[rerun] ${label} ${tag} (已失敗 ${attemptsSoFar} 次) file=${fileId.substring(0,8)}`);
  // 狀態→處理中 + 在「處理錯誤」記「第N次嘗試」—— 若這次又被 kill，
  // 卡死救援可從標記還原計數（markForRetry(N)→ 2/3、3/3…不會歸零）
  try {
    await notionFetch(env, `/pages/${page.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        properties: {
          '狀態': { select: { name: '處理中' } },
          '處理錯誤': { rich_text: chunkRichText(`第${attemptsSoFar + 1}次嘗試進行中（${label}）`) },
        },
      }),
    });
  } catch (e) {
    await updatePageStatus(env, page.id, '處理中');  // 「處理錯誤」缺屬性時退回只改狀態
  }
  try {
    await processAudio(env, { fileId }, page.id);
    console.log(`[rerun] ✓ ${label}成功 ${tag}`);
    return true;
  } catch (e) {
    console.error(`[rerun] ✗ ${label}失敗 ${tag}: ${e.message}`);
    await markAfterFailure(env, page.id, attemptsSoFar + 1, e);
    return false;
  }
}

// 手動佇列的處理順序（KV list 的 key 物件，metadata.date = 聚會日期）：
// 聚會日期新的先；日期不明的（2026-11-26 以前排的、檔名讀不到日期）排最後；同一天照 key 名稱。
// 舊錄音補轉排一長串時，近期聚會才不會被擠到後面（KV 原本照 fileId 字母排）。
function queueOrder(a, b) {
  const da = (a.metadata && a.metadata.date) || '';
  const db = (b.metadata && b.metadata.date) || '';
  if (da !== db) {
    if (!da) return 1;
    if (!db) return -1;
    return db.localeCompare(da);
  }
  return a.name.localeCompare(b.name);
}

// KV 排隊的檔案（人按了「加入排隊」或會議頁的「重試」）：
//   沒有紀錄            → 新建 placeholder 轉檔
//   只有待重試／失敗紀錄 → 就地重跑那一筆，重試次數歸零（人明確要求重來）
//   其他（處理中、草稿…）→ 跳過
//
// 為什麼重試也走排隊：會議頁的重試按鈕以前呼叫 /drive/process，在 fetch 的 waitUntil 裡跑，
// 回應送出後大約 30 秒就被砍，但轉檔要 40 秒～5 分鐘 → 幾乎一定卡死。（而且前端呼叫的
// api.process 根本不存在，2026-06-26 加上按鈕以來一按就報錯，兩個問題疊在一起沒人發現。）
async function processQueuedFile(env, fileId) {
  let pages;
  try {
    const q = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({ filter: { property: '錄音檔連結', url: { contains: fileId } }, page_size: 5 }),
    });
    pages = q.results || [];
  } catch (e) {
    console.warn(`[queue] 查既有紀錄失敗，改走一般流程: ${e.message}`);
    return processWithPlaceholder(env, fileId);
  }
  if (!pages.length) return processWithPlaceholder(env, fileId, { skipDedup: true });

  const isRetryable = (p) => {
    const s = p.properties?.['狀態']?.select?.name || '';
    return s === '失敗' || /^待重試/.test(s);
  };
  if (pages.some(p => !isRetryable(p))) {
    return { success: false, heavy: false, error: 'Notion 已有此錄音的紀錄' };
  }
  // 同一個檔有好幾筆待重試／失敗（舊版重試按鈕留下的）→ 只重跑一筆，其餘封存，免得之後各轉一次
  const [target, ...extra] = pages;
  for (const p of extra) {
    try { await archiveNotionPage(env, p.id); } catch (e) { console.warn(`[queue] 封存重複 ${p.id} 失敗: ${e.message}`); }
  }
  const ok = await rerunPage(env, target, 0, '手動重試');
  return { success: ok, heavy: true, notionId: target.id, error: ok ? null : '重試失敗（已記錄在 Notion）' };
}

// cron 統一處理入口（KV 排隊 + 自動掃描共用）：dedup → 建 placeholder → processAudio
// 失敗 → markForRetry（sweeper 之後接手，滿 3 次標永久失敗）
// 統一走 placeholder 的三個好處：
//   1. 失敗看得見（Notion 有「待重試」條目 + 錯誤訊息），不再無聲消失
//   2. 永久失敗的檔在 Notion 有紀錄（含錄音連結）→ 掃描 dedup 自動跳過 → 不再無限重掃
//   3. 重試計數統一由 sweeper 管理
// 回傳 { heavy }：true = 真的跑了 Gemini pipeline（呼叫端應計入 quota，不論成敗，保護 subrequest 預算）
async function processWithPlaceholder(env, fileId, opts) {
  // dedup：Notion 已有任何此 fileId 的 entry（含待重試/失敗）→ skip
  // 待重試的交給 sweeper，永久失敗的不再重跑（opts.skipDedup：呼叫端剛查過）
  if (!(opts && opts.skipDedup) && await isAudioAlreadyProcessed(env, fileId)) {
    return { success: false, heavy: false, alreadyInNotion: true, error: 'Notion 已有此錄音的紀錄' };
  }
  const fileMeta = await getDriveFileMeta(env, fileId);
  const parsed = parseFilename(fileMeta.name, fileMeta.createdTime);
  if (!parsed || !parsed.type) {
    return { success: false, heavy: false, error: `檔名格式錯誤或無法判斷類型：${fileMeta.name}` };
  }
  const audioUrl = `https://drive.google.com/file/d/${fileId}/view`;
  const pageId = await createPlaceholderNotionPage(env, parsed, audioUrl);
  try {
    const r = await processAudio(env, { fileId }, pageId);
    return Object.assign({ heavy: true }, r);
  } catch (e) {
    await markAfterFailure(env, pageId, 1, e).catch(() => {});
    return { success: false, heavy: true, error: e.message, notionId: pageId };
  }
}

// 這一輪是台北幾點幾分（例 '21:32'），下面兩份時段清單照它決定這輪要不要先做預查。
// 時段：06:32、12:32、15:32、21:32（2026-12-23 起；以前是 06:30、12:30、16:00、21:47），另有加速輪（REGULAR_SLOTS 那段）。
// 改 wrangler.toml 的 crons 時，這兩份清單和 REGULAR_SLOTS 要一起改，漏改不會報錯，那一輪的預查會靜靜停掉。
function taipeiSlot(scheduledTime) {
  const t = new Date(scheduledTime + 8 * 60 * 60 * 1000);
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return hh + ':' + mm;
}

// 哪一輪優先處理預查（台北 21:32；2026-11-30～12-22 是 21:47，再以前是 21:30）。
//
// 為什麼需要指定一輪：預查排在最後一步、條件是「本輪完全沒做錄音」，但四輪都有事做
// —— 12:30／21:30 轉錄音（2026-09 修好 Drive 翻頁後有約 900 份舊錄音可轉，每輪都撈得到）、
// 06:30／16:00 做重試 —— 所以預查永遠輪不到。實際查過 Notion：252 筆預查紀錄的轉檔時間
// 沒有一筆落在 cron 時段，全是人工點或 2026-08 的批次補檔。
//
// 為什麼選這一輪：預查固定在**週三晚上 20:00～21:15** 上傳（2026-04～10 共 23 次都是），
// 這一輪剛好在那之後，當晚就能上網站。
const STUDY_SLOTS = ['21:32'];

// 06:32 那輪也先補轉「剛上傳、前一晚 21:32 沒趕上」的預查（2026-10-29 使用者要求）：
// 主領晚於 21:32 才上傳時，邀請頁的題目與文件不用等到隔天晚上。
// 只看 36 小時內上傳的 —— 預查失敗不留紀錄，轉不過的檔會每輪重來，
// 照 14 天的話 06:32 的錄音會被卡兩週；36 小時最多卡兩個早上。
const STUDY_CATCHUP_SLOTS = ['06:32'];
const STUDY_CATCHUP_MAX_AGE_HOURS = 36;

const MAX_SKIPS_IN_NOTION = 5;   // 每輪最多跳過幾筆「清單漏掉、Notion 其實有」的錄音

// opts.slot：台北幾點幾分的那一輪（只用來寫 log；/admin/run-daily 手動跑的沒有）
// opts.studyFirst：這輪要不要在重試／新錄音之前先處理預查
// opts.studyCatchup：同上，但只補 STUDY_CATCHUP_MAX_AGE_HOURS 內剛上傳的
async function runDailyProcess(env, opts) {
  const studyFirst = !!(opts && opts.studyFirst);
  const studyCatchup = !!(opts && opts.studyCatchup);
  const QUOTA = parseInt(env.QUOTA_PER_RUN || '5', 10);
  const slot = (opts && opts.slot) || '手動';
  console.log(`[daily] start at ${new Date().toISOString()}, slot=${slot}, quota=${QUOTA}, studyFirst=${studyFirst}, studyCatchup=${studyCatchup}`);

  // 卡死救援每輪都做（只是改狀態，不算重活）
  await detectStuckPages(env);

  // 安排表：星期一重匯一次，平常只讀 KV 確認資料還在（0 個對外請求）
  try {
    await refreshSchedulesWeekly(env);
  } catch (e) {
    console.warn('[daily] 安排表匯入出錯（不影響其他工作）:', e.message);
  }

  // ⭐ 優先處理手動排隊的 KV 項目（人明確按了「加入排隊」，排在自動重試前面）
  //    佇列內照聚會日期新到舊（queueOrder）；KV list 本身是照 key 字母排，跟日期無關
  let processed = 0;
  const results = [];
  if (env.PROCESS_QUEUE) {
    try {
      const kvList = await env.PROCESS_QUEUE.list({ prefix: 'audio:' });
      const queued = [...kvList.keys].sort(queueOrder);
      for (const key of queued) {
        if (processed >= QUOTA) break;
        const raw = await env.PROCESS_QUEUE.get(key.name);
        if (!raw) continue;
        const item = JSON.parse(raw);
        console.log(`[daily] [KV] 處理手動排隊 fileId=${item.fileId}`);
        try {
          // 統一走 placeholder：失敗會在 Notion 留「待重試」紀錄（sweeper 接手），
          // 所以下面無條件刪 KV key 是安全的，不再無聲消失
          const r = await processQueuedFile(env, item.fileId);
          if (r.success) {
            console.log(`[daily] [KV] ✓ ${item.fileId} → ${r.notionId}`);
            results.push({ fileId: item.fileId, ok: true, notionId: r.notionId, source: 'kv' });
          } else {
            console.log(`[daily] [KV] ${r.heavy ? '失敗(已記錄待重試)' : 'skip'} ${item.fileId}: ${r.error}`);
            results.push({ fileId: item.fileId, ok: false, error: r.error, source: 'kv' });
          }
          // heavy 嘗試（成功或失敗）都計入 quota —— 保護 subrequest 預算
          if (r.heavy) processed++;
        } catch (e) {
          console.error(`[daily] [KV] error ${item.fileId}: ${e.message}`);
          results.push({ fileId: item.fileId, ok: false, error: e.message, source: 'kv' });
          processed++;  // 意外錯誤也視為重活，保守計入
        }
        await env.PROCESS_QUEUE.delete(key.name);
      }
    } catch (e) {
      console.warn('[daily] KV queue 讀取失敗:', e.message);
    }
  }
  if (processed >= QUOTA) {
    console.log(`[daily] KV 排隊已用完 quota，跳過自動掃描`);
    return { quota: QUOTA, processed, results };
  }

  // ⭐ 預查優先（只在 STUDY_SLOTS 時段）。預查約 30 個 subrequest，跟錄音相加會撞破
  //    free tier 的 50，所以有做預查就結束本輪（錄音讓給其他三輪）。
  if ((studyFirst || studyCatchup) && processed === 0) {
    try {
      const sr = await processOneNewStudyDoc(env, studyFirst ? null : STUDY_CATCHUP_MAX_AGE_HOURS);
      if (sr) {
        results.push(sr);
        console.log('[daily] 本輪用於預查，跳過重試與新錄音');
        return { mode: 'study', results };
      }
      console.log('[daily] 沒有待處理的新預查，本輪照常跑錄音');
    } catch (e) {
      console.warn('[daily] 預查優先處理出錯（改走錄音）:', e.message);
    }
  }

  // ⭐ 待重試和新錄音一起比，挑聚會日期最新的一份做（每個時段都一樣，見下方「重試還是新錄音」）
  let retryPage = null;
  try {
    retryPage = await findNextRetryPage(env);
  } catch (e) {
    console.warn('[daily] 查待重試出錯，本輪只看新錄音:', e.message);
  }

  let candidates;
  try {
    candidates = await listAllAudioCandidates(env);
  } catch (e) {
    console.error('[daily] 列檔失敗，本輪只看待重試:', e.message);
    candidates = [];
  }

  // 已經轉過的錄音（KV 清單，見 getAudioDoneIds）；用 fileId 比對，每個音檔 = 一筆紀錄
  let processedFileIds = new Set();
  try {
    processedFileIds = await getAudioDoneIds(env);
  } catch (e) {
    console.warn('[daily] 讀不到已轉錄音清單，去重將回退到逐筆檢查:', e.message);
  }

  // 過濾未處理 + 排序（今天上傳的優先，其他依檔名 desc）
  const skipRules = await getAutoSkipRules(env);
  const skipCounts = {};
  candidates.forEach(f => {
    if (processedFileIds.has(f.id)) return;
    f.skipReason = autoSkipReason(f, skipRules);
    if (f.skipReason) {
      const k = f.skipReason.replace(/（.*$/, '');
      skipCounts[k] = (skipCounts[k] || 0) + 1;
    }
  });
  if (Object.keys(skipCounts).length) console.log(`[daily] 不自動轉檔：${JSON.stringify(skipCounts)}`);

  const unprocessed = candidates
    .filter(f => !processedFileIds.has(f.id) && !f.skipReason)
    .sort((a, b) => {
      if (a.uploadedToday !== b.uploadedToday) return a.uploadedToday ? -1 : 1;
      // 依「解析出的日期」新到舊，不是檔名字串 ——
      // 否則 [2023-05-02][…].mp3 這種 [ 開頭的錄音筆檔名會排到最前面
      const d = b.parsed.dateStr.localeCompare(a.parsed.dateStr);
      return d !== 0 ? d : b.name.localeCompare(a.name);
    });

  console.log(`[daily] 候選 ${candidates.length} 個，未處理 ${unprocessed.length} 個`);

  // 重試還是新錄音：比聚會日期，待重試的比最新的新錄音還新才重試；同一天先轉新錄音（還沒試過）。
  // 一輪只做一份，做了重試就結束。
  if (retryPage && processed === 0) {
    const retryDate = (retryPage.properties?.['聚會日期']?.date?.start || '').slice(0, 10);
    let newestDate = '';
    if (unprocessed.length > 0) newestDate = unprocessed[0].parsed.dateStr;
    if (unprocessed.length === 0 || retryDate > newestDate) {
      console.log(`[daily] 本輪重試 ${retryDate}（最新的新錄音是 ${newestDate || '沒有'}）`);
      const attempts = parseAttemptCount(retryPage.properties?.['狀態']?.select?.name);  // 已失敗次數
      try {
        await rerunPage(env, retryPage, attempts, '自動重試');
      } catch (e) {
        console.warn('[daily] 重試出錯:', e.message);
      }
      return { mode: 'retry' };
    }
    console.log(`[daily] 新錄音 ${newestDate} 不比待重試的 ${retryDate} 舊，本輪轉新錄音`);
  }

  let skippedInNotion = 0;
  for (const file of unprocessed) {
    if (processed >= QUOTA) break;
    // 每筆「清單漏掉、Notion 其實有」要多花 1 個 Notion 查詢 + 2 個 KV，限制筆數以免吃光請求額度
    if (skippedInNotion >= MAX_SKIPS_IN_NOTION) {
      console.log(`[daily] 已跳過 ${skippedInNotion} 筆清單漏掉的，本輪先停（已補回清單，下輪不會再碰到）`);
      break;
    }
    console.log(`[daily] [${processed + 1}/${QUOTA}] 處理 ${file.name}${file.uploadedToday ? ' (今天上傳)' : ''}`);
    try {
      // 統一走 placeholder：失敗會標「待重試」→ 之後這檔在 Notion 有紀錄
      // → 掃描 dedup 會跳過它 → 同一個壞檔不再每輪 cron 無限重掃
      const r = await processWithPlaceholder(env, file.id);
      if (r.alreadyInNotion) {
        skippedInNotion++;
        await addAudioDoneId(env, file.id);
      }
      if (r.success) {
        console.log(`[daily] ✓ ${file.name} → ${r.notionId}`);
        results.push({ name: file.name, ok: true, notionId: r.notionId });
      } else {
        console.log(`[daily] ${r.heavy ? '失敗(已記錄待重試)' : 'skip'} ${file.name}: ${r.error}`);
        results.push({ name: file.name, ok: false, error: r.error });
      }
      // heavy 嘗試（跑了 Gemini pipeline）不論成敗都計入 quota，保護 subrequest 預算；
      // 輕量 skip（dedup 命中 / 檔名不合法）不計，繼續試下一筆
      if (r.heavy) processed++;
    } catch (e) {
      console.error(`[daily] error ${file.name}: ${e.message}`);
      results.push({ name: file.name, ok: false, error: e.message });
      processed++;  // 意外錯誤保守計入 quota
    }
  }

  // ④ 預查自動處理 —— 只有本輪「完全沒做錄音重活」時才走到這裡。
  //    錄音永遠優先：兩者相加約 33 + 30 會撞破 free tier 的 50 subrequest/invocation。
  if (processed === 0) {
    try {
      const sr = await processOneNewStudyDoc(env);
      if (sr) results.push(sr);
    } catch (e) {
      console.warn('[daily] 預查自動處理出錯（不影響錄音）:', e.message);
    }
  } else {
    console.log('[daily] 本輪已做錄音，跳過預查自動處理');
  }

  console.log(`[daily] done, processed=${processed}/${QUOTA}, remaining=${unprocessed.length - processed}`);
  return { quota: QUOTA, processed, remaining: unprocessed.length - processed, results };
}

// =============================================================================
// 加速輪（2026-12-23 使用者要求：「我想加速處理這些錄音檔」）
// =============================================================================
//
// 原本四個時段一天最多轉 4 份，舊錄音每週只轉好 10 份左右（2026-12-22 還有 809 份，要一年半）。
// 加速輪在台北 07:07～14:52、17:07～20:52 每 15 分鐘一次（wrangler.toml 第二條 cron），一次轉一份
// 「Notion 還沒有紀錄」的錄音。使用者定的規則：
//   - 每份只呼叫一次 Gemini：大檔不切兩半，被 RECITATION 擋下也不重送
//   - 失敗就回到原本的排程：不在 Notion 留紀錄（原本的三次機會一次都沒用掉），
//     加速輪在 KV（BOOST_FILES_KEY）記成失敗，之後不再碰那一份
//   - 忙線（503）不算失敗、不算次數，下一次加速輪再試同一份（2026-12-23 下午改：使用者在 AI Studio
//     看到 3.6 Flash 忙線沒有扣用量，原話「我目前看Gemini 3.6 Flash用量真的沒有記錄」「現在似乎全都忙線中」）。
//     同一份忙線 BOOST_MAX_BUSY_PER_FILE 次才當失敗，免得卡在一份上
//   - 不碰手動排隊、待重試（那是原本排程的事）
// 錄音從 Drive 直接串流給 Gemini（geminiUploadStream），不放進記憶體，大檔不會撞 128MB。
//
// 什麼時候不跑（boostBlockReason）：太平洋時間 23:00～00:59，也就是 Gemini 免費額度重置（太平洋午夜）前後各 1 小時。
// 冬天＝台北 15:00～16:59（cron 本來就沒排），夏天＝台北 14:00～15:59（14:xx 那 4 次會自己跳過）。
// 為什麼避開：2026-12-15～22 原本 16:00 那輪連續 8 天失敗（503），12/23 15:32～16:37 四次也全失敗，
// 同一天 06:32、12:31 卻成功。推測是全世界用免費額度的自動程式都在重置那一刻湧進來（沒有 Google 的資料佐證）。
// 2026-12-23 一度照「美國半夜比較穩」排在台北 13:07～20:52，就是撞上這段才改的（使用者同意）。
// 次數照太平洋日子算，所以幾點跑都不會吃掉原本四輪的額度，時段可以照忙線比例再調。
//
// 不影響原本排程的保護：
//   - 原本時段前 BOOST_GUARD_BEFORE_MIN 分、後 BOOST_GUARD_AFTER_MIN 分內不跑（兩輪同時跑會挑到同一份）
//   - 次數照「太平洋時間的日子」算（Gemini 的額度就是這樣算），存在 `boost:pt:<太平洋日期>`：
//     · 真的用到額度的（成功、Gemini 回了但沒內容、超過 100 秒）每天最多 boost_daily_max 次（預設 6），
//       同一天裡的 21:32、06:32、12:32、15:32 才有額度可用
//     · 不管有沒有用到額度，每天最多試 boost_daily_attempts 次（預設 20）：忙線（503）有一部分也會算次數
//       （2026-12-23 送出 19 次、AI Studio 記 11 次），限制試的次數才不會把額度吃光
//   - 碰到「今日配額用完」，到太平洋午夜重置前的加速輪都停
//
// 金鑰（boostApiKey）：有設 GEMINI_API_KEY_BOOST 就用它。那是另一個 Google 專案的金鑰，免費額度是每個專案、
// 每個模型各自一天 20 次，加速輪就不跟原本排程搶（2026-12-25 使用者決定）。沒設就跟原本排程共用 GEMINI_API_KEY，
// 上面的上限就是在保護共用的那 20 次。上傳和分析一定要用同一把：上傳的檔案只有同一個專案看得到。
//
// 每次的結果記在 `boost:pt:<太平洋日期>` 的 runs。/admin/boost-log 可以照台北日期（?date=）或
// 太平洋日期（?pt=，pt=last 是剛結束的那一天）查，每天 16:17 的回報讀 pt=last。

// 原本的四個時段（台北）。scheduled() 收到不在這份清單裡的時間，就當成加速輪。
// 🚨 改 wrangler.toml 的 crons 時要一起改：漏改的話，原本的時段會被當成加速輪（只轉新錄音、不做預查與重試）
const REGULAR_SLOTS = ['06:32', '12:32', '15:32', '21:32'];
const BOOST_GUARD_BEFORE_MIN = 8;
const BOOST_GUARD_AFTER_MIN = 18;
const BOOST_DAILY_MAX_DEFAULT = 6;
const BOOST_DAILY_ATTEMPTS_DEFAULT = 20;
const BOOST_MAX_BUSY_PER_FILE = 6;
const BOOST_MAX_NOTION_SKIPS = 2;          // 清單漏掉、Notion 其實有的，每次最多跳過幾筆（每筆多 3 個請求）
const BOOST_FILES_KEY = 'boost:files';     // { fileId: { at, name, error, busy, failed } }：failed＝不再碰
const BOOST_FILES_KEEP_DAYS = 90;
const BOOST_PT_KEEP_DAYS = 40;

function taipeiDate(ms) {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function taipeiMinutes(ms) {
  const t = new Date(ms + 8 * 60 * 60 * 1000);
  return t.getUTCHours() * 60 + t.getUTCMinutes();
}

function taipeiHHMM(ms) {
  const m = taipeiMinutes(ms);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function shiftDate(dateStr, days) {
  return new Date(Date.parse(dateStr + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}

// 太平洋時間的日期與幾點（夏令時間自動算）。Gemini 每天的額度在太平洋時間午夜重置
function pacificParts(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) % 24 };
}

// 現在能不能跑加速輪：null＝可以；不行就回傳原因
function boostBlockReason(ms) {
  const ph = pacificParts(ms).hour;
  if (ph === 23 || ph === 0) return `Gemini 額度重置前後最擠（太平洋時間 ${ph} 點）`;
  const now = taipeiMinutes(ms);
  for (const s of REGULAR_SLOTS) {
    const [h, m] = s.split(':').map(Number);
    let diff = now - (h * 60 + m);   // 正數：在原本時段之後幾分鐘
    if (diff < -720) diff += 1440;
    if (diff > 720) diff -= 1440;
    if (diff >= 0 && diff < BOOST_GUARD_AFTER_MIN) return `原本 ${s} 那輪可能還在跑`;
    if (diff < 0 && -diff < BOOST_GUARD_BEFORE_MIN) return `快到原本 ${s} 那輪`;
  }
  return null;
}

async function getBoostPt(env, ptDate) {
  const day = await env.PROCESS_QUEUE.get(`boost:pt:${ptDate}`, 'json');
  return day || { ptDate, used: 0, attempts: 0, busy: 0, quotaOut: false, runs: [] };
}

async function putBoostPt(env, day) {
  await env.PROCESS_QUEUE.put(`boost:pt:${day.ptDate}`, JSON.stringify(day),
    { expirationTtl: BOOST_PT_KEEP_DAYS * 24 * 60 * 60 });
}

function boostPtSummary(day, dailyMax, attemptsMax) {
  return {
    ptDate: day.ptDate, used: day.used, dailyMax, attempts: day.attempts, attemptsMax,
    busy: day.busy || 0, quotaOut: !!day.quotaOut,
  };
}

// 加速輪用哪把 Gemini 金鑰（說明見上面「金鑰」）
function boostApiKey(env) {
  return env.GEMINI_API_KEY_BOOST || env.GEMINI_API_KEY;
}

async function configInt(env, key, dflt) {
  const n = parseInt(await getConfigValue(env, key, String(dflt)), 10);
  return isNaN(n) ? dflt : n;
}

// 加速輪的錯誤分類（runBoost 照這個決定算不算次數、要不要交回原本排程）：
//   busy＝忙線（不算次數、下次再試同一份）；quota＝今日配額用完；
//   gemini＝Gemini 回了但沒用（算次數、交回原本排程）；pre＝還沒問到 Gemini 就失敗（不算次數、交回原本排程）
function boostError(message, kind) {
  const e = new Error(message);
  e.kind = kind;
  return e;
}

// opts.slot：cron 的台北時間（只寫進紀錄）；opts.nowMs：用哪個時間判斷時段（cron 傳 scheduledTime）
// opts.dry：只回報會挑哪一份，不轉、不記次數；opts.force：手動測試，不看時段（每天上限、配額用完照樣擋）
async function runBoost(env, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs || Date.now();
  const slot = opts.slot || '手動';
  const tag = `[boost ${slot}]`;
  if (!env.PROCESS_QUEUE) return { skipped: 'KV PROCESS_QUEUE 未設定' };

  if (!opts.force && !opts.dry) {
    const why = boostBlockReason(nowMs);
    if (why) {
      console.log(`${tag} 不跑：${why}`);
      return { skipped: why };
    }
  }

  const day = await getBoostPt(env, pacificParts(nowMs).date);
  const dailyMax = await configInt(env, 'boost_daily_max', BOOST_DAILY_MAX_DEFAULT);
  const attemptsMax = await configInt(env, 'boost_daily_attempts', BOOST_DAILY_ATTEMPTS_DEFAULT);
  const limits = boostPtSummary(day, dailyMax, attemptsMax);
  limits.ownKey = !!env.GEMINI_API_KEY_BOOST;   // true＝用加速輪專用金鑰（只回報有沒有設，不露出金鑰）
  if (!opts.dry) {
    let why = null;
    if (day.quotaOut) why = 'Gemini 今日配額已用完（太平洋時間午夜重置）';
    else if (day.used >= dailyMax) why = `今天已用 ${day.used} 次額度（上限 ${dailyMax}）`;
    else if (day.attempts >= attemptsMax) why = `今天已試 ${day.attempts} 次（上限 ${attemptsMax}）`;
    if (why) {
      console.log(`${tag} 不跑：${why}`);
      return Object.assign({ skipped: why }, limits);
    }
  }

  // 挑檔：跟原本排程同一套順序（今天上傳的優先，再來聚會日期新到舊），但跳過加速輪記成失敗的
  const candidates = await listAllAudioCandidates(env);
  const doneIds = await getAudioDoneIds(env);
  const skipRules = await getAutoSkipRules(env);
  const files = (await env.PROCESS_QUEUE.get(BOOST_FILES_KEY, 'json')) || {};
  const unprocessed = candidates
    .filter(f => !doneIds.has(f.id) && !autoSkipReason(f, skipRules))
    .sort((a, b) => {
      if (a.uploadedToday !== b.uploadedToday) return a.uploadedToday ? -1 : 1;
      const d = b.parsed.dateStr.localeCompare(a.parsed.dateStr);
      return d !== 0 ? d : b.name.localeCompare(a.name);
    });
  const pickable = unprocessed.filter(f => !(files[f.id] && files[f.id].failed));
  const failedTotal = Object.values(files).filter(x => x.failed).length;

  let file = null;
  let skips = 0;
  for (const f of pickable) {
    if (await isAudioAlreadyProcessed(env, f.id)) {
      if (!opts.dry) await addAudioDoneId(env, f.id);   // 補回清單，之後就不會再挑到
      if (++skips >= BOOST_MAX_NOTION_SKIPS) break;
      continue;
    }
    file = f;
    break;
  }

  const sizeMB = (f) => +(Number(f.size || 0) / 1024 / 1024).toFixed(1);
  if (opts.dry) {
    return Object.assign({}, limits, {
      remaining: unprocessed.length, failedTotal,
      wouldPick: file ? {
        name: file.name, sizeMB: sizeMB(file), fileId: file.id, busy: (files[file.id] && files[file.id].busy) || 0,
      } : null,
      notionSkips: skips,
    });
  }
  if (!file && skips >= BOOST_MAX_NOTION_SKIPS) {
    console.log(`${tag} 前 ${skips} 份 Notion 其實已經有了，已補進清單，下一輪再挑`);
    return { skipped: `前 ${skips} 份 Notion 已經有了（已補進清單），下一輪再挑` };
  }
  if (!file) {
    console.log(`${tag} 沒有可以轉的錄音（未轉 ${unprocessed.length}，加速輪記成失敗的 ${failedTotal}）`);
    return { skipped: '沒有可以轉的錄音', remaining: unprocessed.length };
  }

  // 先記「試了一次」再轉：這次就算被中斷，也算一次，不會超過每天試的上限
  day.attempts++;
  await putBoostPt(env, day);

  const startMs = Date.now();
  const entry = {
    tpDate: taipeiDate(startMs),
    time: taipeiHHMM(startMs),
    slot,
    fileId: file.id,
    name: file.name,
    date: file.parsed.dateStr,
    topic: file.parsed.topic || '',
    speaker: file.parsed.speaker || '',
    sizeMB: sizeMB(file),
    ok: false,
    counted: false,
    ownKey: !!env.GEMINI_API_KEY_BOOST,
  };
  console.log(`${tag} 試第 ${day.attempts}/${attemptsMax} 次（已用額度 ${day.used}/${dailyMax}）：${file.name}（${entry.sizeMB}MB）`);
  const rec = files[file.id] || { name: file.name, busy: 0 };
  let filesChanged = false;
  try {
    const r = await boostProcessFile(env, file);
    entry.ok = true;
    entry.counted = true;
    entry.notionId = r.notionId;
    entry.sec = r.elapsedSec;
    day.used++;
    if (files[file.id]) { delete files[file.id]; filesChanged = true; }
    console.log(`${tag} ✓ ${file.name} → ${r.notionId}（${r.elapsedSec} 秒）`);
  } catch (e) {
    const kind = e.kind || 'pre';
    entry.kind = kind;
    entry.error = String(e.message || e).substring(0, 300);
    rec.at = new Date().toISOString();
    rec.error = entry.error.substring(0, 150);
    if (kind === 'quota') {
      day.quotaOut = true;   // 不是這份的錯，不記進失敗名單
    } else if (kind === 'busy') {
      day.busy = (day.busy || 0) + 1;
      rec.busy = (rec.busy || 0) + 1;
      if (rec.busy >= BOOST_MAX_BUSY_PER_FILE) { rec.failed = true; entry.gaveUp = true; }
      files[file.id] = rec;
      filesChanged = true;
    } else {
      if (kind === 'gemini') { day.used++; entry.counted = true; }
      rec.failed = true;
      files[file.id] = rec;
      filesChanged = true;
    }
    console.warn(`${tag} ✗ ${file.name}（${kind}${entry.gaveUp ? `，忙線 ${rec.busy} 次，交回原本排程` : ''}）：${entry.error}`);
  }
  if (filesChanged) {
    const cutoff = Date.now() - BOOST_FILES_KEEP_DAYS * 24 * 60 * 60 * 1000;
    for (const id of Object.keys(files)) {
      if (new Date(files[id].at).getTime() < cutoff) delete files[id];
    }
    await env.PROCESS_QUEUE.put(BOOST_FILES_KEY, JSON.stringify(files));
  }
  entry.sec = entry.sec || Math.round((Date.now() - startMs) / 1000);
  entry.remaining = unprocessed.length - (entry.ok ? 1 : 0);
  day.runs.push(entry);
  await putBoostPt(env, day);
  return entry;
}

// 加速輪轉一份：串流上傳 → 呼叫一次 Gemini → 建 Notion 草稿。任何一步失敗就拋出，不寫 Notion
async function boostProcessFile(env, file) {
  const t0 = Date.now();
  const parsed = file.parsed;
  const size = parseInt(file.size, 10) || 0;
  if (!size) throw boostError('Drive 沒有給檔案大小', 'pre');
  const mimeType = await sniffAudioMime(env, file.id, file.name);

  // 聚會資訊跟原本的轉檔流程（processAudio）同一個格式
  const DOW_CN = ['日', '一', '二', '三', '四', '五', '六'];
  const meetingInfo = `【聚會資訊】（系統提供，請務必據此判斷聚會性質，不要自行臆測）
- 聚會類型：${parsed.type}
- 日期：${parsed.dateStr}（星期${DOW_CN[parsed.dow]}）
- 講員：${parsed.speaker || '（未提供）'}
- 主題：${parsed.topic || '（未提供）'}`;

  let uploaded;
  try {
    uploaded = await geminiUploadStream(env, file.id, size, mimeType, file.name);
  } catch (e) {
    e.kind = e.kind || 'pre';   // 還沒問到 Gemini：不算次數
    throw e;
  }
  const markdown = await geminiAnalyzeOnce(env, uploaded.uri, mimeType, meetingInfo);   // 錯誤自己帶 kind

  const audioUrl = `https://drive.google.com/file/d/${file.id}/view`;
  const elapsedSec = Math.round((Date.now() - t0) / 1000);
  let notionId;
  try {
    notionId = await createNotionPage(env, markdown, parsed, audioUrl,
      { processedAt: new Date(), elapsedSec, note: '加速輪' });
  } catch (e) {
    throw boostError(`Gemini 轉好了，但寫 Notion 失敗：${e.message}`, 'gemini');   // 額度已經用了
  }
  return { notionId, elapsedSec };
}

// 看檔案開頭幾個 byte 判斷真正的格式：不少舊錄音副檔名是 .mp3、裡面其實是 WAV（2026-12-23 抽樣 9 份有 4 份）
async function sniffAudioMime(env, fileId, name) {
  try {
    const b = new Uint8Array(await downloadDriveFilePart(env, fileId, 0, 11));
    const ascii = (i, n) => String.fromCharCode(...b.slice(i, i + n));
    if (ascii(0, 4) === 'RIFF') return 'audio/wav';
    if (ascii(0, 3) === 'ID3' || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) return 'audio/mpeg';
    if (ascii(0, 4) === 'OggS') return 'audio/ogg';
    if (ascii(4, 4) === 'ftyp') return 'audio/aac';
  } catch (e) {
    console.warn(`[boost] 讀不到檔頭，改看副檔名: ${e.message}`);
  }
  const ext = (String(name).match(/\.(\w+)$/) || [])[1] || '';
  return { wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/aac', aac: 'audio/aac' }[ext.toLowerCase()] || 'audio/mpeg';
}

// 把 Drive 上的錄音直接串流進 Gemini Files API（resumable 上傳），整份不經過 Worker 記憶體
async function geminiUploadStream(env, fileId, size, mimeType, displayName) {
  const apiKey = boostApiKey(env);
  if (!apiKey) throw new Error('未設定 GEMINI_API_KEY');

  const start = await fetch(`https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) {
    throw new Error(`Gemini 上傳開始失敗（HTTP ${start.status}）：${(await start.text()).substring(0, 200)}`);
  }

  const token = await getGoogleAccessToken(env);
  const dl = await fetch(`${DRIVE_API}/files/${fileId}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!dl.ok) throw new Error(`Drive 下載失敗 ${dl.status}: ${(await dl.text()).substring(0, 200)}`);

  // FixedLengthStream：讓上傳帶正確的 Content-Length（Google 要知道總長度），資料邊收邊送
  const { readable, writable } = new FixedLengthStream(size);
  const [upRes] = await Promise.all([
    fetch(uploadUrl, {
      method: 'POST',
      headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
      body: readable,
    }),
    dl.body.pipeTo(writable),
  ]);
  const upData = await readGeminiJson(upRes, '上傳');
  if (!upData.file?.uri) throw new Error('Gemini 上傳失敗：' + JSON.stringify(upData).substring(0, 300));

  // 等 Gemini 處理完檔案（跟 geminiAnalyze 一樣最多等 27 秒）
  let state = upData.file.state || 'PROCESSING';
  const waits = [2000, 3000, 4000, 5000, 6000, 7000];
  for (let i = 0; i < waits.length && state !== 'ACTIVE'; i++) {
    await new Promise(r => setTimeout(r, waits[i]));
    const chk = await fetch(`${GEMINI_BASE}/${upData.file.name}?key=${apiKey}`);
    const chkData = await readGeminiJson(chk, '檔案狀態');
    state = chkData.state;
    if (state === 'FAILED') throw new Error('Gemini 檔案處理失敗');
  }
  if (state !== 'ACTIVE') throw new Error('Gemini 檔案 ACTIVE 等待超時（27 秒）');
  return { uri: upData.file.uri, name: upData.file.name };
}

// 呼叫一次 Gemini（不重送；RECITATION 也不重送），指示與原本的轉檔流程相同（Config 的 gemini_prompt / gemini_system）
// 拋出的錯誤帶 kind（busy／quota／gemini，見 boostError），runBoost 照它決定算不算次數
async function geminiAnalyzeOnce(env, fileUri, mimeType, meetingInfo) {
  const apiKey = boostApiKey(env);   // 跟上傳同一把
  const model = env.GEMINI_MODEL || 'gemini-3.6-flash';
  const basePrompt = await getConfigValue(env, 'gemini_prompt', DEFAULT_GEMINI_PROMPT);
  const system = await getConfigValue(env, 'gemini_system', DEFAULT_GEMINI_SYSTEM);

  let res, genData;
  try {
    res = await fetch(`${GEMINI_BASE}/models/${model}:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: [{ parts: [
          { file_data: { mime_type: mimeType, file_uri: fileUri } },
          { text: meetingInfo + '\n\n' + basePrompt },
        ] }],
        generationConfig: geminiGenerationConfig(env, 12288),
      }),
    });
    genData = await readGeminiJson(res, '分析');
  } catch (e) {
    // 回應不是 JSON：503／429 當忙線；其他（例：超過 100 秒的 524）當 Gemini 失敗
    e.kind = (res && (res.status === 503 || res.status === 429)) ? 'busy' : 'gemini';
    throw e;
  }

  if (!genData?.candidates) {
    const err = genData?.error || {};
    const rawMsg = err.message || '無回應';
    const code = err.code || res.status;
    const detail = JSON.stringify(err);
    // 每分鐘次數超過（PerMinute）不算當天用完；其他配額錯誤保守當成當天用完
    if (/RESOURCE_EXHAUSTED|quota/i.test(detail) && !/PerMinute/i.test(detail)) {
      throw boostError(`Gemini 今日配額用完（${code}）`, 'quota');
    }
    if (/high demand|overloaded|unavailable|429|503/i.test(rawMsg) || code === 503 || code === 429) {
      throw boostError(`Gemini AI 忙線中（${code}）`, 'busy');
    }
    if (!genData?.error) throw boostError(`Gemini 沒有回應（${geminiStopReason(genData)}）`, 'gemini');
    throw boostError(`Gemini 失敗（HTTP ${code}）：${rawMsg.substring(0, 200)}`, 'gemini');
  }

  let text = geminiText(genData);
  if (!text) throw boostError(`Gemini 無回傳內容（${geminiStopReason(genData)}）`, 'gemini');
  text = text.replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
  if (genData.candidates[0]?.finishReason === 'MAX_TOKENS') {
    console.warn('[boost] 輸出達到 MAX_TOKENS 上限，內容可能不完整');
  }
  return text;
}

// 自動處理「新上傳」的預查文件，一輪 cron 最多做一份。
//
// 為什麼只做新的：舊檔多半是整批搬進 Drive 的，createdTime 全部相同
// （截至 2026-08 有 131 份的推估日期全是 2026-04-08）。自動處理它們會集體
// 堆到同一天，所以只撿最近上傳的，舊檔維持人工處理。
//
// 日期規則跟「手動點擊」一致：內文有日期優先，沒有就用 createdTime 推算當週的週三。
// 2026-10 改的，原本一律 requireContentDate（內文沒日期就拒收）——但實際的預查文件
// 內文根本不寫日期（例如 2026-10-21 的路得記第四章），等於永遠轉不進去。
// 推算在這裡夠準：2026-04～10 共 23 次正常上傳**全部都在週三晚上**（聚會當天 19:30 之後），
// getNextWednesdayTaipei 當天就會回傳同一個週三。錯了也能在 Notion 改（§1.3）。
//
// 整批搬檔防護：取代 requireContentDate 的保險。同一天上傳 >= STUDY_BULK_MOVE_MIN 份
// 就視為整批搬檔（實測 2026-04-08 一次 178 份、2026-08-13 一次 48 份；正常是每週三 1～2 份），
// 這時才要求內文日期，避免整批堆到同一天。
const STUDY_AUTO_MAX_AGE_DAYS = 14;
const STUDY_AUTO_MAX_CHECKS = 3;   // 最多查幾份的 dedup，控制 subrequest
const STUDY_BULK_MOVE_MIN = 5;     // 同一天上傳幾份以上視為整批搬檔

async function processOneNewStudyDoc(env, maxAgeHours) {
  const docs = await listStudyDocs(env);
  const cutoff = Date.now() - (maxAgeHours ? maxAgeHours * 60 * 60 * 1000 : STUDY_AUTO_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const fresh = docs
    .filter(d => d.createdTime && Date.parse(d.createdTime) >= cutoff)
    .sort((a, b) => Date.parse(b.createdTime) - Date.parse(a.createdTime));

  console.log(`[daily] [study] 共 ${docs.length} 份，${maxAgeHours ? `${maxAgeHours} 小時` : `${STUDY_AUTO_MAX_AGE_DAYS} 天`}內新上傳 ${fresh.length} 份`);
  if (!fresh.length) return null;

  // 上傳日（台北）各有幾份，用來判斷是不是整批搬檔
  const perDay = new Map();
  for (const d of fresh) {
    const day = new Date(Date.parse(d.createdTime) + TZ_OFFSET_MS).toISOString().slice(0, 10);
    perDay.set(day, (perDay.get(day) || 0) + 1);
  }

  let checks = 0;
  for (const doc of fresh) {
    if (checks >= STUDY_AUTO_MAX_CHECKS) break;
    checks++;
    if (await isStudyAlreadyProcessed(env, doc.id)) continue;

    const day = new Date(Date.parse(doc.createdTime) + TZ_OFFSET_MS).toISOString().slice(0, 10);
    const sameDay = perDay.get(day) || 1;
    const requireContentDate = sameDay >= STUDY_BULK_MOVE_MIN;
    if (requireContentDate) {
      console.log(`[daily] [study] ${day} 同一天有 ${sameDay} 份，視為整批搬檔 → 要求內文日期`);
    }

    // 一輪只實際處理一份（不論成功或被日期守衛擋下），避免 subrequest 失控
    console.log(`[daily] [study] 處理 ${doc.name}`);
    const r = await processSingleStudyDoc(env, doc.id, false, requireContentDate);
    if (r.success) {
      console.log(`[daily] [study] ✓ ${doc.name} → ${r.notionId} (${r.date})`);
    } else {
      console.log(`[daily] [study] ✗ ${doc.name}: ${r.error}`);
    }
    return {
      name: doc.name,
      ok: !!r.success,
      error: r.error || null,
      date: r.date || null,
      source: 'study',
    };
  }
  console.log('[daily] [study] 新上傳的都已處理過，無事可做');
  return null;
}

const DRIVE_LIST_MAX_PAGES = 5;   // × 1000 個音檔

// 列出所有候選音檔（已解析檔名 + 今天上傳旗標）
//
// 改用「副檔名 OR」當 Drive query 篩選，不用 'folder in parents'
// 因為錄音檔可能在子資料夾裡（按年份/月份分），parent 直查抓不到。
// SA 本身只看得到分享過來的資料夾樹，所以不會撈到外面的檔案。
async function listAllAudioCandidates(env) {
  const token = await getGoogleAccessToken(env);

  // Drive query 支援 OR：篩出所有副檔名屬於音檔的
  const extQ = AUDIO_EXTS.map(ext => `name contains '${ext}'`).join(' or ');
  const q = `(${extQ}) and trashed = false`;
  const baseUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,size,createdTime,mimeType,parents)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=name desc`;

  // 一定要翻頁：以前只拿第一頁（pageSize=500），2026-09 Drive 有 1,396 個音檔，
  // 依檔名倒序排在 500 名以後的（約 2024-07 以前）cron 永遠看不到。每頁 1 個 subrequest。
  let all = [];
  let pageToken = '';
  for (let page = 0; page < DRIVE_LIST_MAX_PAGES; page++) {
    const res = await fetch(baseUrl + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''),
                            { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      throw new Error(`Drive list ${res.status}: ${(await res.text()).substring(0, 200)}`);
    }
    const data = await res.json();
    all = all.concat(data.files || []);
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
    if (page === DRIVE_LIST_MAX_PAGES - 1) {
      console.warn(`[daily] ⚠️ Drive 音檔超過 ${DRIVE_LIST_MAX_PAGES} 頁（${all.length} 個），其餘這輪看不到`);
    }
  }

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  console.log(`[daily] Drive 回傳 ${all.length} 個音檔（副檔名篩選）`);

  const candidates = all
    .filter(f => isAudioFile(f.name))   // 再次保險（避免 Drive query 誤判）
    .map(f => {
      const parsed = parseFilename(f.name, f.createdTime);
      return {
        id: f.id,
        name: f.name,
        size: f.size,
        createdTime: f.createdTime,
        parsed,
        uploadedToday: new Date(f.createdTime) >= todayStart,
      };
    })
    .filter(f => f.parsed && f.parsed.type);  // 只留檔名可解析的

  console.log(`[daily] 檔名可解析 ${candidates.length} 個`);
  return dedupeByBasename(candidates);
}

// 同一份錄音上傳了多種格式（最常見是 .mp3 + .wav）時只留一個。
//
// 為什麼需要：dedup 是比 fileId，兩個不同格式的檔 = 兩個 fileId → 兩個都會被轉，
// Notion 同一天冒出兩筆一模一樣的紀錄，還各自吃掉一次 Gemini 額度。
// （2026-08 清出 19 組這種重複，wav 通常是 mp3 的兩倍大。）
//
// 判斷依據是「去掉副檔名後的檔名完全相同」—— 檔名已含日期+講題+講員，
// 撞名幾乎不可能是兩場不同的聚會。
const AUDIO_EXT_PRIORITY = ['.mp3', '.m4a', '.aac', '.ogg', '.wav'];

function dedupeByBasename(candidates) {
  const rank = (name) => {
    const i = AUDIO_EXT_PRIORITY.findIndex(e => name.toLowerCase().endsWith(e));
    return i < 0 ? AUDIO_EXT_PRIORITY.length : i;
  };
  const groups = new Map();
  for (const f of candidates) {
    const base = f.name.replace(/\.[^.]+$/, '');
    const cur = groups.get(base);
    if (!cur || rank(f.name) < rank(cur.name)) groups.set(base, f);
  }
  const kept = [...groups.values()];
  if (kept.length !== candidates.length) {
    const keptIds = new Set(kept.map(f => f.id));
    const dropped = candidates.filter(f => !keptIds.has(f.id)).map(f => f.name);
    console.log(`[daily] 同名多格式，略過 ${dropped.length} 個：${dropped.slice(0, 5).join(' | ')}` +
                (dropped.length > 5 ? ` …等 ${dropped.length} 個` : ''));
  }
  return kept;
}

// pageId（optional）：placeholder pattern — 若給，全程 update 該 page 的狀態，最後 finalizePageWithContent；
//   未給：legacy 模式，最後 createNotionPage 建新 page（給 cron 等沒走 placeholder 的呼叫者）
async function processAudio(env, payload, pageId) {
  const t0 = Date.now();
  let fileId = payload.fileId;
  let fileMeta;
  const setStatus = async (s) => { if (pageId) await updatePageStatus(env, pageId, s); };

  // 短檔案 ID 當 log 前綴，方便多筆並行時對齊
  const mark = (id) => `[${(id || '?').substring(0, 8)}]`;

  // 用 (date, type) 找檔案
  if (!fileId && payload.date && payload.type) {
    console.log(`${mark()} 用 date+type 找檔案：${payload.date} ${payload.type}`);
    const year = parseInt(payload.date.substring(0, 4), 10);
    const month = parseInt(payload.date.substring(5, 7), 10);
    const list = await listDriveFiles(env, year, month);
    const match = list.files.find(f => f.date === payload.date && f.type === payload.type);
    if (!match) {
      console.warn(`${mark()} ✗ 找不到對應錄音：${payload.date} ${payload.type}`);
      return { success: false, error: `找不到對應錄音：${payload.date} ${payload.type}` };
    }
    fileId = match.id;
  }

  if (!fileId) {
    return { success: false, error: '需要 fileId 或 (date + type)' };
  }

  const m = mark(fileId);
  const stepTimes = {};

  try {
    // === Step 1: Drive metadata ===
    let stepStart = Date.now();
    fileMeta = await getDriveFileMeta(env, fileId);
    stepTimes.meta = Date.now() - stepStart;
    const sizeMB = fileMeta.size ? +(fileMeta.size / 1024 / 1024).toFixed(1) : null;
    console.log(`${m} 1. metadata OK：${fileMeta.name} (${sizeMB}MB) — ${stepTimes.meta}ms`);

    const parsed = parseFilename(fileMeta.name, fileMeta.createdTime);
    if (!parsed) throw new Error(`檔名格式錯誤：${fileMeta.name}`);
    if (!parsed.type) throw new Error(`無法判斷聚會類型：${parsed.dateStr}`);

    // 聚會資訊 context — prepend 到 Gemini prompt，讓它知道聚會類型（修「安息日誤判」）
    const DOW_CN = ['日', '一', '二', '三', '四', '五', '六'];
    const meetingInfo = `【聚會資訊】（系統提供，請務必據此判斷聚會性質，不要自行臆測）
- 聚會類型：${parsed.type}
- 日期：${parsed.dateStr}（星期${DOW_CN[parsed.dow]}）
- 講員：${parsed.speaker || '（未提供）'}
- 主題：${parsed.topic || '（未提供）'}`;

    // === Step 2: Notion dedup check（用 fileId，不再用 date+type）===
    // 注意：placeholder pattern 下 caller (route) 已經做過 dedup 才建 placeholder，這邊 skip 避免自撞
    // （placeholder 內已填「錄音檔連結」，再 query 一次會撞到自己）
    stepStart = Date.now();
    if (!pageId && await isAudioAlreadyProcessed(env, fileId)) {
      stepTimes.dedup = Date.now() - stepStart;
      console.log(`${m} ⏭ Notion 已有此 fileId 的紀錄 — skip`);
      return { success: false, error: 'Notion 已有此錄音的紀錄', topic: parsed.topic };
    }
    stepTimes.dedup = Date.now() - stepStart;
    console.log(`${m} 2. dedup check ${pageId ? '已由 caller 完成' : 'OK'} — ${stepTimes.dedup}ms`);

    // === Step 3: 決定切割策略（依 metadata size 判斷，先不下載）===
    const mimeType = fileMeta.mimeType || 'audio/mpeg';
    const fileSize = parseInt(fileMeta.size, 10) || 0;

    // 大小守門：這兩種重試幾次都不會好 → permanent，直接標「失敗」不進重試（見 markAfterFailure）。
    // 自動掃描已經會跳過它們，這裡擋的是手動排隊／立即重試。
    const maxMB = await getMaxAutoSizeMB(env);
    if (fileSize === 0 || fileSize > maxMB * 1024 * 1024) {
      const err = new Error(fileSize === 0
        ? '錄音檔是空的（0MB），請確認 Drive 上的檔案是否上傳完整'
        : `錄音檔太大（${sizeMB}MB，上限 ${maxMB}MB），系統無法處理。請壓縮成較小的 mp3（64～128kbps）後重新上傳`);
      err.permanent = true;
      throw err;
    }

    // 切割閾值從 Config Sheet 讀（MB），預設 25
    const thresholdMB = parseFloat(await getConfigValue(env, 'split_threshold_mb', '40'));
    const thresholdBytes = isNaN(thresholdMB) ? DEFAULT_SPLIT_THRESHOLD_BYTES : thresholdMB * 1024 * 1024;
    const needSplit = fileSize > thresholdBytes
                   && SPLITTABLE_MIMES.indexOf(mimeType) >= 0;

    let markdown;
    if (needSplit) {
      // === 3-step pipeline with overlap ===
      // 用 Range 各自下載「前半」「後半」，避免整顆灌進 128MB worker 記憶體
      const overlapPct = parseFloat(await getConfigValue(env, 'split_overlap_pct', '10'));
      const validOverlap = (isNaN(overlapPct) || overlapPct < 0 || overlapPct > 40) ? 10 : overlapPct;
      // 每半段佔 (50 + overlap/2)%。例：overlap=10 → 每半 55%，前 0~55%、後 45~100%
      const halfBytes = Math.floor(fileSize * (50 + validOverlap / 2) / 100);

      console.log(`${m} 3-4. 大檔策略 (檔案 ${(fileSize/1024/1024).toFixed(1)}MB > 閾值 ${thresholdMB}MB, 重疊 ${validOverlap}%): 各半 ~${(halfBytes/1024/1024).toFixed(1)}MB`);

      // 前/後段各自的 prompt（Config Sheet 個別指定），向後相容：沒設就 fallback 到 split_summary
      const summaryFallback = await getConfigValue(env, 'gemini_split_summary_prompt', DEFAULT_SPLIT_SUMMARY_PROMPT);
      const FRONT_PROMPT = await getConfigValue(env, 'gemini_split_front_prompt', summaryFallback);
      const BACK_PROMPT = await getConfigValue(env, 'gemini_split_back_prompt', summaryFallback);
      const MERGE_PROMPT = await getConfigValue(env, 'gemini_split_merge_prompt', DEFAULT_SPLIT_MERGE_PROMPT);

      // Step 1: 前半 Range download + brain dump（用 block 限縮 scope，讓 part1 在 Gemini call 後可 GC）
      let brain1;
      stepStart = Date.now();
      {
        await setStatus('AI 分析中（前半）');
        console.log(`${m} 4a. 下載前半 0~${halfBytes-1} (${(halfBytes/1024/1024).toFixed(1)}MB)...`);
        const t1d = Date.now();
        const part1 = await downloadDriveFilePart(env, fileId, 0, halfBytes - 1);
        console.log(`${m} 4a. 前半下載 ${(part1.byteLength/1024/1024).toFixed(1)}MB — ${((Date.now()-t1d)/1000).toFixed(1)}s`);
        const t1g = Date.now();
        console.log(`${m} 4a. Gemini 理解前半（front prompt）...`);
        brain1 = await geminiAnalyze(env, part1, mimeType, fileMeta.name + ' (前半段)', meetingInfo, FRONT_PROMPT);
        stepTimes.gemini_part1 = Date.now() - t1g;
        console.log(`${m} 4a. 前半 brain dump OK：${brain1.length} 字 — ${(stepTimes.gemini_part1/1000).toFixed(1)}s`);
      }

      // Step 2: 後半 Range download + brain dump
      let brain2;
      {
        await setStatus('AI 分析中（後半）');
        const startByte = fileSize - halfBytes;
        console.log(`${m} 4b. 下載後半 ${startByte}~${fileSize-1} (${(halfBytes/1024/1024).toFixed(1)}MB)...`);
        const t2d = Date.now();
        const part2 = await downloadDriveFilePart(env, fileId, startByte, fileSize - 1);
        console.log(`${m} 4b. 後半下載 ${(part2.byteLength/1024/1024).toFixed(1)}MB — ${((Date.now()-t2d)/1000).toFixed(1)}s`);
        const t2g = Date.now();
        console.log(`${m} 4b. Gemini 理解後半（back prompt）...`);
        brain2 = await geminiAnalyze(env, part2, mimeType, fileMeta.name + ' (後半段)', meetingInfo, BACK_PROMPT);
        stepTimes.gemini_part2 = Date.now() - t2g;
        console.log(`${m} 4b. 後半 brain dump OK：${brain2.length} 字 — ${(stepTimes.gemini_part2/1000).toFixed(1)}s`);
      }

      // Step 3: 純文字整合（meetingInfo 也帶進去，讓整合階段知道聚會性質）
      await setStatus('整合中');
      const t3 = Date.now();
      console.log(`${m} 4c. Gemini 整合兩段為最終格式（純文字）...`);
      const combinedInput = `${meetingInfo}\n\n【前半段要點】\n\n${brain1}\n\n---\n\n【後半段要點】\n\n${brain2}`;
      markdown = await geminiAnalyzeText(env, MERGE_PROMPT, combinedInput);
      stepTimes.gemini_merge = Date.now() - t3;
      console.log(`${m} 4c. 整合完成：${markdown.length} 字 — ${(stepTimes.gemini_merge/1000).toFixed(1)}s`);

      stepTimes.gemini = Date.now() - stepStart;
      console.log(`${m} 4. 切割流程總耗時 ${(stepTimes.gemini/1000).toFixed(1)}s (含 3 次 Gemini call)`);
    } else {
      // 小檔：整顆下載
      await setStatus('下載中');
      stepStart = Date.now();
      console.log(`${m} 3. 小檔，整顆下載中...`);
      const audioBytes = await downloadDriveFile(env, fileId);
      stepTimes.download = Date.now() - stepStart;
      console.log(`${m} 3. 下載完成 ${(audioBytes.byteLength / 1024 / 1024).toFixed(1)}MB — ${(stepTimes.download / 1000).toFixed(1)}s`);

      await setStatus('AI 分析中');
      stepStart = Date.now();
      console.log(`${m} 4. 呼叫 Gemini...`);
      markdown = await geminiAnalyze(env, audioBytes, mimeType, fileMeta.name, meetingInfo);
      stepTimes.gemini = Date.now() - stepStart;
      console.log(`${m} 4. Gemini OK：${markdown.length} 字 — ${(stepTimes.gemini / 1000).toFixed(1)}s`);
    }

    // === Step 5: 寫入 Notion ===
    await setStatus('寫入內容');
    stepStart = Date.now();
    console.log(`${m} 5. 寫入 Notion...`);
    const audioUrl = `https://drive.google.com/file/d/${fileId}/view`;
    const totalMs = Date.now() - t0;
    const processingInfo = { processedAt: new Date(), elapsedSec: Math.round(totalMs / 1000) };

    let finalNotionId;
    if (pageId) {
      // placeholder pattern：補上內文 + 最終屬性，狀態設為「草稿」
      await finalizePageWithContent(env, pageId, markdown, processingInfo);
      finalNotionId = pageId;
    } else {
      // legacy：建立新 page（例如 cron path 沒走 placeholder）
      finalNotionId = await createNotionPage(env, markdown, parsed, audioUrl, processingInfo);
    }
    stepTimes.notion = Date.now() - stepStart;
    console.log(`${m} 5. Notion ${pageId ? '更新' : '建立'}：${finalNotionId} — ${stepTimes.notion}ms`);

    const totalSec = Math.round(totalMs / 1000);
    console.log(`${m} ✓ 完成 ${fileMeta.name} | 總耗時 ${totalSec}s | 步驟ms: ${JSON.stringify(stepTimes)}`);

    return {
      success: true,
      notionId: finalNotionId,
      topic: parsed.topic,
      speaker: parsed.speaker,
      date: parsed.isoDate,
      type: parsed.type,
      sizeMB,
      elapsedSec: totalSec,
    };
  } catch (e) {
    // 失敗時印出在哪一步、累積跑了多久（最重要的除錯資訊）
    const totalSec = Math.round((Date.now() - t0) / 1000);
    const lastStep = Object.keys(stepTimes).pop() || '(尚未開始)';
    console.error(`${m} ✗ 失敗於 [${lastStep}] 之後 | 累積 ${totalSec}s | 已完成步驟ms: ${JSON.stringify(stepTimes)} | error: ${e.message}`);
    // ⭐ placeholder 模式（有 pageId）必須 rethrow —— 否則呼叫端的 catch 接不到失敗，
    //    markForRetry 永遠不會執行，placeholder 卡在 in-flight 直到 15 分鐘卡死救援。
    //    sweeper 也會誤以為重試成功。
    if (pageId) throw e;
    // legacy 呼叫端（無 pageId）維持回傳錯誤物件的契約
    return {
      success: false,
      error: e.message,
      failedAfter: lastStep,
      elapsedSec: totalSec,
    };
  }
}

// =============================================================================
// 查經邀請頁（給 LINE 群組分享用）
// =============================================================================
//
// 幹部每週在 LINE 群組貼邀請。原本貼 meet.google.com 的原始連結，LINE 只顯示一行網址。
// 改貼自家網址後，LINE 會抓 og 標籤顯示預覽卡片，點開是一頁「大按鈕 + 上次查經」。
//
// **只有一個固定網址** `https://study.liming-tjc.org/`，日期自動算成接下來的那個週三。
//
// ⚠️ 固定網址的代價：**卡片上不能寫日期或書卷**。LINE 會記住它第一次抓到的卡片，
// 之後同一個網址不管內容怎麼改，卡片都不會更新 —— 寫了日期就會永遠停在第一次那天。
// 所以 og 標題／說明刻意寫成不會過時的句子（「每週三晚上 8:00」），
// 真正會變的日期與上次進度放在**頁面內容**裡，那是每次點開才抓的，一定是最新的。
//
// 帶日期的網址（/10-28）仍然可用，卡片上就會有那天的日期 —— 給臨時改期、或想測卡片時用
// （LINE 認網址，換個網址才會重抓）。平常不需要。
//
// 這裡直接回傳整頁 HTML（og 標籤寫在 head），不像 LimingUploader 那樣再 location.replace 轉址
// —— 因為落地頁本來就由這個 Worker 產生，沒有 GitHub Pages 那種 og 標籤寫死的問題。

const SITE_BASE = 'https://tjc-km.github.io/liming-meeting';
const DEFAULT_INVITE_TITLE = '黎明教會線上查經';
// LINE 預覽卡片的說明文字。{time} 會換成聚會時間（例如「晚上 8:00」），{title} 換成標題。
const DEFAULT_OG_DESC = '每週三{time}，點開看本週進度、加入 Google Meet。';
const DOW_CN_LABEL = ['日', '一', '二', '三', '四', '五', '六'];

// study.liming-tjc.org → 短網址（/10-29）；其他網域（workers.dev）→ /invite/10-29
// 回傳 null = 這個請求不是邀請頁，交給後面的路由
function inviteSubPath(url, path) {
  if (/^study\./i.test(url.hostname)) return path.replace(/^\//, '');
  if (path === '/invite') return '';
  if (path.startsWith('/invite/')) return path.slice('/invite/'.length);
  return null;
}

function htmlResponse(body, status) {
  return new Response(body, {
    status: status || 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function taipeiTodayISO() {
  return new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

// 寫進試算表給人看的時間（台北時間，到分）
function taipeiNowLabel() {
  return new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

function isValidISODate(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

// 接受 2026-10-29 或 10-29。只給月日時選「離今天最近的那一年」，跨年也不會錯
// （12 月貼 1 月的連結會解成明年）。
function normalizeInviteDate(raw) {
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw || '');
  if (m) {
    const iso = `${m[1]}-${pad2(+m[2])}-${pad2(+m[3])}`;
    return isValidISODate(iso) ? iso : null;
  }
  m = /^(\d{1,2})-(\d{1,2})$/.exec(raw || '');
  if (!m) return null;
  const today = taipeiTodayISO();
  const thisYear = +today.slice(0, 4);
  let best = null;
  for (const y of [thisYear - 1, thisYear, thisYear + 1]) {
    const iso = `${y}-${pad2(+m[1])}-${pad2(+m[2])}`;
    if (!isValidISODate(iso)) continue;
    const diff = Math.abs(Date.parse(iso) - Date.parse(today));
    if (!best || diff < best.diff) best = { iso, diff };
  }
  return best ? best.iso : null;
}

// 當天就是週三 → 回傳當天（跟 getNextWednesdayTaipei 的語意一致）
function nextWednesdayISO(fromISO) {
  const d = new Date(fromISO + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + ((3 - d.getUTCDay() + 7) % 7));
  return d.toISOString().slice(0, 10);
}

function formatDateLabel(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${DOW_CN_LABEL[d.getUTCDay()]}）`;
}

// '20:00' → '晚上 8:00'
function formatTimeLabel(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return hhmm || '';
  const h = +m[1];
  const period = h < 12 ? '上午' : (h < 18 ? '下午' : '晚上');
  return `${period} ${h % 12 === 0 ? 12 : h % 12}:${m[2]}`;
}

// 全部可在 Config Sheet 調，改完 1 分鐘生效、不用重新部署
// 試算表的開關值寬鬆認定 —— 人手填的，Y / y / 是 / 1 / TRUE 都算開
function isConfigOn(v) {
  return /^(y|yes|true|1|是|on|開)$/i.test(String(v == null ? '' : v).trim());
}

async function getInviteConfig(env) {
  return {
    title: await getConfigValue(env, 'STUDY_INVITE_TITLE', DEFAULT_INVITE_TITLE),
    meetUrl: await getConfigValue(env, 'STUDY_MEET_URL', ''),
    ogDesc: await getConfigValue(env, 'STUDY_OG_DESC', DEFAULT_OG_DESC),
    ogImage: await getConfigValue(env, 'STUDY_OG_IMAGE', ''),
    time: await getConfigValue(env, 'STUDY_TIME', STUDY_MEETING_TIME),
    // 「上次查經」那塊抓的是 Notion 的最新一筆。那筆如果是錯的（日期跑掉、抓到不相干的紀錄），
    // 在試算表把 STUDY_HIDE_LAST 填 Y 就整塊不顯示，頁面只剩 Google Meet 按鈕。
    // 1 分鐘內生效，不用重新部署，也不用先去修 Notion。
    hideLast: isConfigOn(await getConfigValue(env, 'STUDY_HIDE_LAST', '')),
    // 給預查撰寫者的檔案，放在 Drive、連結貼進試算表；換新版範本只要換 Drive 上的檔
    templateUrl: await getConfigValue(env, 'STUDY_TEMPLATE_URL', ''),
    guideUrl: await getConfigValue(env, 'STUDY_GUIDE_URL', ''),
  };
}

// 範本要「下載」不是「預覽」：Drive 檔案頁換成直接下載的網址。
// 檔案被存成 Google 文件時（docs.google.com/document）改用匯出 Word。
function driveDownloadUrl(u) {
  const id = fileIdFromUrl(u);
  if (!id) return u;
  if (/docs\.google\.com\/document\//.test(u)) return `https://docs.google.com/document/d/${id}/export?format=docx`;
  if (/drive\.google\.com\//.test(u)) return `https://drive.google.com/uc?export=download&id=${id}`;
  return u;
}

// 找「本週要討論的進度」。
//
// ⚠️ 查經聚會的流程是：① 分組討論本週進度 ② 主領預告分析**下週**進度。
// 主領的文件當晚上傳，內容是**下一週**要討論的 —— 所以聚會日期 10/21 那份
// 〈路得記第4章預查〉，其實是 10/28 要討論的東西。
//
// 因此「本週進度」= 這個日期**之前**最近一次聚會留下的那份文件，不是當天那份
// （當天那份要等聚會結束、主領上傳後才會有，而且是再下一週的內容）。
// 2026-10-22 使用者說明這個流程之前，頁面把它標成「上次查經」，大家只能靠默契推。
//
// ⚠️ 一定要有年齡上限。正常是「上一次聚會（7 天前）」留下的文件；如果那週停課或主領沒上傳，
// 沒有上限的話會撈到再更早的文件，然後掛上「本週進度」的標題 —— 那是在講一件假的事。
// 卡片上已經不顯示日期與主領（使用者要求只留主題），看的人無從察覺，所以只能在這裡擋。
// 撈不到就整塊不顯示，頁面仍然有 Google Meet 按鈕可用。
const STUDY_PROGRESS_MAX_AGE_DAYS = 13;   // 13 天：容得下幾天誤差，但擋得住「整整早一週」的文件

// Notion「狀態」設成這個值的預查，邀請頁不採用（不挑它當上週預查文件、它的題目也不顯示）。
// 紀錄本身留著，cron 才不會把同一份檔再轉一次；行事曆上照樣看得到（2026-11-17 使用者：
// 「Notion 轉檔沒關係，重點是 study 排除」）。例：王賽特傳道提早傳、內容也不準的撒上三。
const STUDY_EXCLUDED_STATUS = '不採用';

// 回傳 { last, excludedIds }：excludedIds 是同一段時間裡被標成不採用的紀錄，題目要一起濾掉
async function findLatestStudyBefore(env, dateStr) {
  const windowStart = new Date(Date.parse(dateStr + 'T00:00:00Z') - STUDY_PROGRESS_MAX_AGE_DAYS * 86400000)
    .toISOString().slice(0, 10);
  try {
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { and: [
          { property: '聚會類型', select: { equals: '週三晚間' } },
          { property: '預查資料連結', url: { is_not_empty: true } },
          { property: '聚會日期', date: { before: dateStr } },
          { property: '聚會日期', date: { on_or_after: windowStart } },
        ] },
        sorts: [{ property: '聚會日期', direction: 'descending' }],
        page_size: 10,
      }),
    });
    const pages = r.results || [];
    const excludedIds = pages.filter(x => x.properties['狀態']?.select?.name === STUDY_EXCLUDED_STATUS).map(x => x.id);
    const p = pages.find(x => !excludedIds.includes(x.id));
    if (!p) return { last: null, excludedIds };
    return { excludedIds, last: {
      id: p.id,
      topic: getTitle(p.properties['聚會主題']),
      speaker: getRichText(p.properties['講員']),
      date: p.properties['聚會日期']?.date?.start || null,
      // 「完整文件」PDF（worker 從 Word/PPT 轉出，PDF 直接沿用原檔）。
      // 沒有就退回預查原檔 —— Drive 的 /preview 對 docx/pptx/pdf 都能渲染。
      docUrl: p.properties['投影片']?.url || p.properties['預查資料連結']?.url || null,
    } };
  } catch (e) {
    console.warn('[invite] 查上週預查失敗:', e.message);
    return { last: null, excludedIds: [] };
  }
}

const INVITE_CSS = `*{box-sizing:border-box}body{margin:0;background:#f4f1ea;color:#2c2c2a;
font-family:"Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif;line-height:1.7}
main{max-width:520px;margin:0 auto;padding:32px 20px 48px}
.card+.card{margin-top:16px}
.doc .doclabel:first-child{margin-top:0}
h1{font-size:30px;margin:0 0 6px;font-weight:700}
.when{font-size:20px;color:#5f5e5a;margin:0 0 28px}
.join{display:block;background:#1d7a52;color:#fff;text-decoration:none;text-align:center;
font-size:22px;font-weight:700;padding:22px 16px;border-radius:14px;margin-bottom:28px}
.join:active{background:#165f40}
.card{background:#fff;border-radius:14px;padding:20px}
.label{font-size:15px;color:#7a7873;margin:0 0 8px}
.topic{font-size:22px;font-weight:700;margin:0 0 4px}
.progress{font-size:19px;font-weight:700;line-height:1.75;margin:0 0 6px}
.speaker{font-size:17px;color:#5f5e5a;margin:0 0 16px}
.more{display:block;font-size:18px;color:#1d7a52;text-decoration:none;font-weight:700;margin-top:14px}
.btn2{display:block;background:#fff;color:#1d7a52;border:2px solid #1d7a52;text-decoration:none;
text-align:center;font-size:19px;font-weight:700;padding:16px;border-radius:12px;margin-top:16px}
.btn2:active{background:#eef6f1}
.doclabel{font-size:15px;color:#7a7873;margin:18px 0 8px}
.qlist{margin:0;padding-left:26px;font-size:18px;line-height:1.7}
.qlist li{margin:0 0 10px}
.qtopic{font-size:16px;font-weight:700;color:#5f5e5a;margin:12px 0 6px}
.docframe{width:100%;height:62vh;min-height:360px;border:1px solid #e3e0d7;border-radius:10px;
background:#fff;display:block}
.foot{font-size:16px;color:#7a7873;text-align:center;margin:28px 0 0}
.tools{border-top:1px solid #e3e0d7;margin:28px 0 0;padding-top:16px;text-align:center}
.toolslabel{font-size:14px;color:#7a7873;margin:0 0 6px}
.mini{display:inline-block;border:1px solid #1d7a52;border-radius:999px;padding:8px 16px;margin:4px;
color:#1d7a52;font-size:16px;font-weight:700;text-decoration:none;background:#fff}
.mini:active{background:#eef6f1}
.warn{background:#fdf0e3;border-radius:14px;padding:18px;font-size:17px;margin-bottom:28px}
@media (min-width:700px){main{max-width:720px;padding:40px 32px 56px}.docframe{height:70vh}}
@media (min-width:1024px){
main.two{max-width:1280px;display:grid;grid-template-columns:minmax(360px,440px) minmax(0,1fr);
grid-template-rows:auto auto auto 1fr;grid-template-areas:"head doc" "info doc" "foot doc" "tools doc";
column-gap:32px;align-items:start}
main.two .head{grid-area:head}main.two .info{grid-area:info}main.two .foot{grid-area:foot}main.two .tools{grid-area:tools}
main.two .doc{grid-area:doc;margin-top:0;position:sticky;top:24px}
main.two .docframe{height:calc(100vh - 240px);min-height:420px}}`;

// rawDate = null → 固定網址：日期自動算成接下來的那個週三，卡片用不會過時的文案
async function renderInvitePage(env, url, rawDate) {
  const evergreen = !rawDate;
  const dateStr = evergreen ? nextWednesdayISO(taipeiTodayISO()) : normalizeInviteDate(rawDate);
  if (!dateStr) {
    return {
      status: 404,
      body: htmlShell('查不到這個日期',
        '<main><h1>查不到這個日期</h1><p class="when">網址可能打錯了，' +
        `請改用 <a href="${escapeHtml(url.origin)}/">${escapeHtml(url.host)}</a>。</p></main>`, {}),
    };
  }

  const cfg = await getInviteConfig(env);
  const timeLabel = formatTimeLabel(cfg.time);
  // 關掉時連查都不查 —— 省請求，也確保錯的資料不會從別的地方漏出來
  const sched = cfg.hideLast ? null : await getScheduleEntry(env, dateStr);
  const found = cfg.hideLast ? { last: null, excludedIds: [] } : await findLatestStudyBefore(env, dateStr);
  const last = found.last;
  const questions = cfg.hideLast ? []
    : (await getDiscussionQuestions(env, dateStr)).filter(q => !found.excludedIds.includes(q.source));
  if (cfg.hideLast) console.log('[invite] STUDY_HIDE_LAST 開啟，不顯示本週進度');

  // 卡片：固定網址不能寫日期（LINE 只抓一次，會永遠停在第一次那天）
  const ogTitle = evergreen ? cfg.title : `${cfg.title}．${formatDateLabel(dateStr)}${timeLabel}`;
  const ogDesc = cfg.ogDesc.replace(/\{time\}/g, timeLabel).replace(/\{title\}/g, cfg.title);

  // 版面：手機一欄，依序是標題 → 本週進度 → 上週預查文件 → 頁尾。
  // 寬螢幕（平板橫拿、電腦）有文件時分左右兩欄：左邊進度與題目，右邊文件固定在畫面上，
  // 一邊看題目一邊對照文件（2026-10-29 使用者：也有平板、電腦的使用者）。
  let head = `<div class="head"><h1>${escapeHtml(cfg.title)}</h1>` +
             `<p class="when">${escapeHtml(formatDateLabel(dateStr) + timeLabel)}</p>`;
  if (cfg.meetUrl) {
    head += `<a class="join" href="${escapeHtml(cfg.meetUrl)}">📹 加入 Google Meet</a>`;
  } else {
    head += '<div class="warn">還沒設定線上會議連結，請聯絡管理同工。</div>';
  }
  head += '</div>';

  let info = '';
  if (sched || last || questions.length) {
    info += '<section class="card info"><p class="label">本週進度</p>';
    if (sched) {
      // 安排表那格是人手打的自由文字（「團契查經，帶領：…，進度：…。預查：…。」），
      // 格式每月可能不同 —— 整段原文照搬，不解析（2026-10-22 使用者要求）。
      // 一句一行：「進度：得四1～23。」「預查：撒上一1～28。」分開比較好讀；
      // 有幾個月是用逗號接預查（「士十四1～20， 預查：…」），一樣在預查前換行
      const progressHtml = escapeHtml(sched.text)
        .replace(/。\s*(?=\S)/g, '。<br>')
        .replace(/([，,])\s*(?=預查[:：])/g, '$1<br>');
      info += `<p class="progress">${progressHtml}</p>` +
              (sched.lead ? `<p class="speaker">領會：${escapeHtml(sched.lead)}</p>` : '');
    } else if (last) {
      // 安排表還沒匯入（或那個月沒有檔）時的退路：用上週預告文件的主題。
      // 只放主題不放人名 —— 文件上掛的是上週預告的那位，不是今晚帶分組討論的人。
      info += `<p class="topic">${escapeHtml(last.topic)}</p>`;
    }
    // 題目來自試算表「問題討論」（轉檔時從上週文件抽出，人可以改），放在文件前面：
    // 來的人要先看的是題目，文件是給想深入的人往下捲
    if (questions.length) {
      info += '<p class="doclabel">💬 預查提供的問題討論<br>（僅參考，以當日帶領人員分享為主）</p>';
      // 來自兩份以上文件時，每組前面標文件主題，才看得出哪幾題是哪一章
      const groups = [];
      for (const q of questions) {
        const last = groups[groups.length - 1];
        if (last && last.source === q.source) last.items.push(q);
        else groups.push({ source: q.source, topic: q.topic, items: [q] });
      }
      for (const g of groups) {
        if (groups.length > 1 && g.topic) info += `<p class="qtopic">${escapeHtml(g.topic)}</p>`;
        info += '<ol class="qlist">' + g.items.map(q => `<li>${escapeHtml(q.text)}</li>`).join('') + '</ol>';
      }
    }
    info += '</section>';
  }

  // 文件可能還沒上傳（或還沒轉），這時只有安排表那段文字，照樣有用
  let doc = '';
  if (last) {
    doc += '<section class="card doc">';
    // 原始文件：嵌 Drive 的 PDF 預覽（連續直向捲動，所有頁攤開，不是翻頁式）。
    // 跟聚會頁的「📄 完整文件」同一招 —— 聚會頁那份是 AI 轉出來的文字，
    // 原始文件才是撰寫者寫的原貌（圖表、事件地圖等圖片裡的字抽不出來）。
    const docId = fileIdFromUrl(last.docUrl);
    if (docId) {
      // 標「上週」不是「原始」：這份文件是上一次聚會主領預告時上傳的，
      // 內容正好就是本週要討論的進度。findLatestStudyBefore 的 13 天上限保證
      // 它一定來自上一次聚會，不會是更早的（§3.6）。
      doc += '<p class="doclabel">📄 上週預查文件</p>' +
             `<iframe class="docframe" src="https://drive.google.com/file/d/${escapeHtml(docId)}/preview" allow="fullscreen" loading="lazy"></iframe>` +
             `<a class="more" href="${escapeHtml(last.docUrl)}" target="_blank" rel="noopener">↗ 在新分頁開啟</a>`;
    }
    // 不帶 theme：聚會頁自己會記住使用者上次選的字級（ThemeManager 存 localStorage），
    // 在這裡硬塞 theme=senior 會蓋掉他的選擇。
    doc += `<a class="btn2" href="${SITE_BASE}/meeting.html?id=${encodeURIComponent(last.id)}">純文字大字版</a>`;
    doc += '</section>';
  }

  let tail = `<p class="foot">每週三${escapeHtml(timeLabel)}，歡迎隨時加入</p>`;
  // 跟「本週進度」無關，STUDY_HIDE_LAST 開著時照樣顯示
  if (cfg.templateUrl || cfg.guideUrl) {
    tail += '<div class="tools"><p class="toolslabel">給預查文件撰寫者</p>';
    if (cfg.templateUrl) tail += `<a class="mini" href="${escapeHtml(driveDownloadUrl(cfg.templateUrl))}">📝 預查範本</a>`;
    if (cfg.guideUrl) tail += `<a class="mini" href="${escapeHtml(cfg.guideUrl)}" target="_blank" rel="noopener">📖 撰寫說明</a>`;
    tail += '</div>';
  }

  const body = `<main${doc ? ' class="two"' : ''}>${head}${info}${doc}${tail}</main>`;

  return {
    status: 200,
    body: htmlShell(evergreen ? cfg.title : ogTitle, body, {
      ogTitle, ogDesc, ogImage: cfg.ogImage,
      ogUrl: url.origin + (evergreen ? '/' : url.pathname),
    }),
  };
}

function htmlShell(title, body, og) {
  let head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
             `<title>${escapeHtml(title)}</title>`;
  if (og && og.ogTitle) {
    head += '<meta property="og:type" content="website">' +
            `<meta property="og:title" content="${escapeHtml(og.ogTitle)}">` +
            `<meta property="og:description" content="${escapeHtml(og.ogDesc || '')}">` +
            `<meta name="description" content="${escapeHtml(og.ogDesc || '')}">`;
    if (og.ogUrl) head += `<meta property="og:url" content="${escapeHtml(og.ogUrl)}">`;
    if (og.ogImage) head += `<meta property="og:image" content="${escapeHtml(og.ogImage)}">`;
  }
  return `<!DOCTYPE html><html lang="zh-Hant"><head>${head}<style>${INVITE_CSS}</style></head>` +
         `<body>${body}</body></html>`;
}

// =============================================================================
// 聚會安排表匯入（每月一份 xlsx → 週三的查經進度）
// =============================================================================
//
// 來源：Drive「05安排表」資料夾，每月一個檔，檔名 `<民國年><月>聚會安排表.xlsx`
//（例如 11510 = 民國 115 年 10 月 = 2026-10）。這些檔不是我們產的，是別人每月手寫。
//
// 為什麼要它：查經流程是「① 分組討論本週進度 ② 領會預告下週進度」，主領的文件當晚上傳、
// 內容是下一週的 —— 所以光看文件只能用推的。安排表每一列直接寫明那天要查什麼：
//
//   10/28, 三, 王塞特, 「不分組查經，進度：得四1～23。預查：撒上一1～28。」
//
// 「進度」是當晚討論的、「預查」是當晚預告下次的、「帶領」是分組討論的人
//（不分組查經就沒有帶領；團契查經依年齡分組、一般查經隨機分組、
//   一般及宗教教育查經多一組學生組）。
//
// ⚠️ 這格是人手打的自由文字，每月格式可能不同。所以**不解析它**，整段原文照搬到畫面上
// （2026-10-22 使用者的要求）。真正靠結構的只有「星期欄 == 三」跟日期欄，那個穩定得多。
const DEFAULT_SCHEDULE_FOLDER_ID = '1dCj76vGVwzOLnzUg2gPpbCne5HSxz7N1';   // Drive「05安排表」
const SCHEDULE_KV_PREFIX = 'schedule:';
// 不設過期：聚會頁會配對歷史月份的安排表（§3.7），過期了舊頁面就看不到進度。
// 一個月一筆約 1KB，放十年也才一百多 KB。

// 極簡 CSV 解析：安排表很多格有逗號與換行（都被引號包起來），不能用 split(',')
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }   // 跳脫的雙引號
        else inQuotes = false;
      } else cell += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(cell); cell = '';
    } else if (c === '\n') {
      row.push(cell); rows.push(row); row = []; cell = '';
    } else if (c !== '\r') {
      cell += c;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// 把安排表的 CSV 抽成週三清單。
// 欄位：0=日期 1=星期 2=領會 3=查經描述（週三那列才有，其他天是翻譯者或「-」）
function extractWednesdays(rows, year, month) {
  const out = [];
  for (const row of rows) {
    if (!row || row.length < 4) continue;
    const day = parseInt(String(row[0] || '').trim(), 10);
    const dow = String(row[1] || '').trim();
    if (dow !== '三' || !(day >= 1 && day <= 31)) continue;
    const text = String(row[3] || '').replace(/\s*\n\s*/g, ' ').trim();
    if (!text) continue;   // 沒寫就不要硬湊
    out.push({
      date: `${year}-${pad2(month)}-${pad2(day)}`,
      lead: String(row[2] || '').trim(),
      text,
    });
  }
  return out;
}

// 匯入某個月的安排表 → KV。回傳 { ok, count, entries, fileName } 方便 log 與 /admin 檢視。
async function importSchedule(env, year, month) {
  const folderId = await getConfigValue(env, 'SCHEDULE_FOLDER_ID', DEFAULT_SCHEDULE_FOLDER_ID);
  const token = await getGoogleAccessToken(env);
  const namePrefix = `${year - 1911}${pad2(month)}聚會安排表`;

  const q = `'${folderId}' in parents and name contains '${namePrefix}' and trashed = false`;
  const listRes = await fetch(
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&pageSize=5` +
    '&supportsAllDrives=true&includeItemsFromAllDrives=true',
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!listRes.ok) throw new Error(`安排表列檔失敗 ${listRes.status}`);
  const file = ((await listRes.json()).files || [])[0];
  if (!file) return { ok: false, error: `找不到 ${namePrefix}`, count: 0 };

  // xlsx 在 Worker 裡沒辦法直接解析 —— 複製成 Google 試算表再匯出 CSV，
  // 跟預查文件 extractDocText 同一招。暫存檔最後丟垃圾桶。
  //
  // ⚠️ 一定要指定 parents 到預查資料夾。安排表在別人的「我的雲端硬碟」底下，
  // 不指定的話暫存檔會落在服務帳號自己的雲端硬碟 —— 那裡沒有容量，
  // 會回 403「The user's Drive storage quota has been exceeded」。
  // 預查資料夾是共用雲端硬碟，容量算在共用硬碟上，服務帳號也有寫入權。
  const tempParent = env.DRIVE_STUDY_FOLDER_ID;
  if (!tempParent) throw new Error('未設定 DRIVE_STUDY_FOLDER_ID（安排表轉檔需要可寫的暫存位置）');
  const copyRes = await fetch(`${DRIVE_API}/files/${file.id}/copy?supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `_temp_schedule_${Date.now()}`,
      mimeType: 'application/vnd.google-apps.spreadsheet',
      parents: [tempParent],
    }),
  });
  if (!copyRes.ok) throw new Error(`安排表轉檔失敗 ${copyRes.status}: ${(await copyRes.text()).substring(0, 200)}`);
  const { id: tempId } = await copyRes.json();

  let entries;
  try {
    // CSV 只會匯出第一個工作表，安排表的第一個就是「原版」那張總表
    const expRes = await fetch(`${DRIVE_API}/files/${tempId}/export?mimeType=text/csv`,
                               { headers: { Authorization: `Bearer ${token}` } });
    if (!expRes.ok) throw new Error(`安排表匯出失敗 ${expRes.status}`);
    entries = extractWednesdays(parseCsv(await expRes.text()), year, month);
  } finally {
    try {
      await fetch(`${DRIVE_API}/files/${tempId}?supportsAllDrives=true`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
    } catch (e) { console.warn('[schedule] 暫存檔清除失敗:', e.message); }
  }

  // 一個週三都沒抓到 = 格式變了或檔案還是空殼。這時**不要覆蓋** KV ——
  // 寧可繼續用上次匯成功的內容，也不要把好資料洗成空的然後靜默退回文件主題。
  if (!entries.length) {
    console.warn(`[schedule] ${file.name} 解析不到任何週三，保留上次的內容不覆蓋`);
    return { ok: false, error: '解析不到任何週三（格式可能變了）', count: 0, fileName: file.name };
  }

  // 正本寫試算表（使用者看得到、改得了）；KV 只是試算表讀不到時的退路
  let sheet = null, sheetError = null;
  if (dataSheetId(env)) {
    try { sheet = await writeScheduleToSheet(env, entries, file.name); }
    catch (e) { sheetError = e.message; console.warn('[schedule] 寫入試算表失敗:', e.message); }
  }
  const key = `${SCHEDULE_KV_PREFIX}${year}-${pad2(month)}`;
  if (env.PROCESS_QUEUE) {
    await env.PROCESS_QUEUE.put(key, JSON.stringify({
      entries, fileName: file.name, fileModified: file.modifiedTime, importedAt: new Date().toISOString(),
    }));
  }
  console.log(`[schedule] ${file.name} → ${entries.length} 個週三`);
  return { ok: true, count: entries.length, entries, fileName: file.name, sheet, sheetError };
}

// 查某個日期的安排表內容。沒有就回 null（頁面自己決定怎麼退場）。
// 試算表讀得到就以它為準 —— 使用者刪掉的列就是不要顯示，不能再去 KV 翻出來。
async function getScheduleEntry(env, dateStr) {
  if (dataSheetId(env)) {
    try {
      const row = (await readDataTab(env, 'schedule')).find(r => cellText(r, 0) === dateStr);
      if (!row) return null;
      const text = cellText(row, 4) || cellText(row, 2);
      return text ? { date: dateStr, text, lead: cellText(row, 3), manual: !!cellText(row, 4) } : null;
    } catch (e) {
      console.warn('[schedule] 試算表讀取失敗，退回 KV:', e.message);
    }
  }
  if (!env.PROCESS_QUEUE) return null;
  try {
    const cached = await env.PROCESS_QUEUE.get(`${SCHEDULE_KV_PREFIX}${dateStr.slice(0, 7)}`, 'json');
    if (!cached) return null;
    return (cached.entries || []).find(e => e.date === dateStr) || null;
  } catch (e) {
    console.warn('[schedule] KV 讀取失敗:', e.message);
    return null;
  }
}

// cron 每天跑一次：重新匯入「今天」與「下個週三」所在的月份（常常是同一個月，就只做一次）。
// 每天重匯是故意的 —— 安排表會被人中途修改（實測 11 月那份 9/30 建立、10/17 又改過）。
// 一次匯入約 4 個 subrequest，兩個月也才 8 個，不會壓到錄音處理的預算。
async function refreshSchedulesWeekly(env) {
  if (!env.PROCESS_QUEUE) return;
  const today = taipeiTodayISO();
  const months = [...new Set([today.slice(0, 7), nextWednesdayISO(today).slice(0, 7)])];

  // ① 缺的月份隨時補（看試算表，讀不到才看 KV）。
  //    不能純粹等星期一：月初換新檔時（例如 12/1 是星期二）會卡到下週一頁面才有進度。
  const missing = [];
  for (const ym of months) {
    if (!(await scheduleMonthPresent(env, ym))) missing.push(ym);
  }

  // ② 資料都在的話，只有星期一重匯一次（安排表偶爾會被中途修改）
  const isMonday = new Date(`${today}T00:00:00Z`).getUTCDay() === 1;
  const weeklyKey = `${SCHEDULE_KV_PREFIX}lastWeekly`;
  let ranToday = false;
  try { ranToday = (await env.PROCESS_QUEUE.get(weeklyKey)) === today; } catch (e) { /* 忽略 */ }

  const targets = [...new Set([...missing, ...((isMonday && !ranToday) ? months : [])])];
  if (!targets.length) return;

  let anyOk = false;
  for (const ym of targets) {
    const [y, m] = ym.split('-').map(Number);
    try {
      const r = await importSchedule(env, y, m);
      if (r.ok) anyOk = true;
      else console.warn(`[schedule] ${ym} 匯入略過：${r.error}`);
    } catch (e) {
      console.warn(`[schedule] ${ym} 匯入失敗（不影響其他工作）:`, e.message);
    }
  }

  // 全部都失敗就不要記號，下一輪 cron 會再試一次，不用等到下週一
  if (isMonday && anyOk) {
    try { await env.PROCESS_QUEUE.put(weeklyKey, today, { expirationTtl: 14 * 24 * 60 * 60 }); }
    catch (e) { /* 寫不進去頂多今天多匯幾次 */ }
  }
}

// === 資料試算表：安排表 + 問題討論（2026-10-23）===
//
// 使用者要能自己看、自己改，所以不放 KV。試算表「查經聚會轉檔紀錄」（wrangler.toml 的
// DATA_SHEET_ID）兩個工作表，不存在會自動建：
//
//   安排表    A日期 B星期 C系統匯入 D領會 E人工修正 F來源檔 G匯入時間
//   問題討論  A討論日期 B文件日期 C主題 D題號 E題目 F來源 G抽取時間
//
// 系統只寫自己的欄，人改的欄不碰：
//   - 安排表每週重匯會覆蓋 C/D/F/G，E 永遠保留；畫面顯示 E 有填就用 E，否則用 C。
//   - 問題討論同一份文件（F = Notion 頁面 ID）只寫一次；之後 E 隨人改、整列可刪可加。
//     人工加的列只要填 A 與 E 就會顯示。
// 讀取快取 1 分鐘（跟 Config 一樣的理由：Sheets API 每分鐘 60 次讀取上限）。
// 試算表讀不到時安排表退回 KV（匯入時仍會寫一份），問題討論就當作沒有。
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const DATA_SHEET_TABS = {
  schedule: { title: '安排表', header: ['日期', '星期', '系統匯入', '領會', '人工修正', '來源檔', '匯入時間'] },
  questions: { title: '問題討論', header: ['討論日期', '文件日期', '主題', '題號', '題目', '來源', '抽取時間'] },
};
const DATA_CACHE_TTL_MS = 60 * 1000;
const _dataTabCache = {};    // 工作表名稱 → { rows, time }
let _dataSheetMeta = null;   // 工作表名稱 → sheetId（刪列要用）

function dataSheetId(env) { return env.DATA_SHEET_ID || ''; }
function cellText(row, i) { return row && row[i] != null ? String(row[i]).trim() : ''; }
function tabRange(title, a1) { return encodeURIComponent(`'${title}'!${a1}`); }

async function sheetsFetch(env, pathAndQuery, init) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${SHEETS_API}/${dataSheetId(env)}${pathAndQuery}`, Object.assign({}, init || {}, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }));
  if (!res.ok) {
    // 工作表被人改名／刪掉時中繼資料就錯了，清掉讓下一次重抓
    if (res.status === 400 || res.status === 404) _dataSheetMeta = null;
    throw new Error(`Sheets ${res.status}: ${(await res.text()).substring(0, 200)}`);
  }
  return res.json();
}

// 缺的工作表補建（含標題列）。第一次用、或使用者換一本新試算表時才會真的動到。
async function ensureDataSheetTabs(env) {
  if (!dataSheetId(env)) throw new Error('未設定 DATA_SHEET_ID');
  if (_dataSheetMeta) return _dataSheetMeta;
  const meta = await sheetsFetch(env, '?fields=sheets.properties(sheetId,title)');
  const byTitle = {};
  for (const s of (meta.sheets || [])) byTitle[s.properties.title] = s.properties.sheetId;

  const missing = Object.values(DATA_SHEET_TABS).filter(t => byTitle[t.title] == null);
  if (missing.length) {
    const r = await sheetsFetch(env, ':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({ requests: missing.map(t => ({ addSheet: { properties: { title: t.title } } })) }),
    });
    for (const rep of (r.replies || [])) {
      if (rep.addSheet) byTitle[rep.addSheet.properties.title] = rep.addSheet.properties.sheetId;
    }
    await sheetsFetch(env, '/values:batchUpdate', {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: missing.map(t => ({ range: `'${t.title}'!A1`, values: [t.header] })),
      }),
    });
    console.log(`[datasheet] 建立工作表：${missing.map(t => t.title).join('、')}`);
  }
  _dataSheetMeta = byTitle;
  return byTitle;
}

// 回傳去掉標題列的資料列；index + 2 = 試算表的列號
async function readDataTab(env, key, fresh) {
  const title = DATA_SHEET_TABS[key].title;
  const c = _dataTabCache[title];
  if (!fresh && c && Date.now() - c.time < DATA_CACHE_TTL_MS) return c.rows;
  await ensureDataSheetTabs(env);
  const data = await sheetsFetch(env, `/values/${tabRange(title, 'A:G')}`);
  const rows = (data.values || []).slice(1);
  _dataTabCache[title] = { rows, time: Date.now() };
  return rows;
}

async function appendDataRows(env, key, values) {
  const title = DATA_SHEET_TABS[key].title;
  await sheetsFetch(env, `/values/${tabRange(title, 'A:G')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
                    { method: 'POST', body: JSON.stringify({ values }) });
  delete _dataTabCache[title];
}

// 由下往上刪，前面的列號才不會因為刪掉後面的而位移
async function deleteDataRows(env, key, rowNos) {
  const title = DATA_SHEET_TABS[key].title;
  const sheetId = (await ensureDataSheetTabs(env))[title];
  const requests = [...rowNos].sort((a, b) => b - a).map(r => ({
    deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: r - 1, endIndex: r } },
  }));
  await sheetsFetch(env, ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
  delete _dataTabCache[title];
}

// 安排表：同一天已有列就只更新系統欄（C/D/F/G），沒有就新增一列。E「人工修正」永遠不碰。
async function writeScheduleToSheet(env, entries, fileName) {
  const title = DATA_SHEET_TABS.schedule.title;
  const rows = await readDataTab(env, 'schedule', true);
  const rowByDate = {};
  rows.forEach((r, i) => { const d = cellText(r, 0); if (d && rowByDate[d] == null) rowByDate[d] = i + 2; });

  const now = taipeiNowLabel();
  const updates = [], appends = [];
  for (const e of entries) {
    const rowNo = rowByDate[e.date];
    if (rowNo) {
      updates.push({ range: `'${title}'!C${rowNo}:D${rowNo}`, values: [[e.text, e.lead]] });
      updates.push({ range: `'${title}'!F${rowNo}:G${rowNo}`, values: [[fileName, now]] });
    } else {
      appends.push([e.date, '三', e.text, e.lead, '', fileName, now]);
    }
  }
  if (updates.length) {
    await sheetsFetch(env, '/values:batchUpdate', {
      method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: updates }),
    });
    delete _dataTabCache[title];
  }
  if (appends.length) await appendDataRows(env, 'schedule', appends);
  return { updated: updates.length / 2, appended: appends.length };
}

async function scheduleMonthPresent(env, ym) {
  if (dataSheetId(env)) {
    try {
      return (await readDataTab(env, 'schedule')).some(r => cellText(r, 0).startsWith(ym));
    } catch (e) { /* 退回 KV */ }
  }
  try { return !!(await env.PROCESS_QUEUE.get(`${SCHEDULE_KV_PREFIX}${ym}`)); } catch (e) { return false; }
}

// --- 問題討論 ---
//
// 範本給了，但長輩編出來的文件還是各寫各的（2026-10 實測五位作者五種寫法：「五、問題討論」
// 「三、建議討論方向」「【Q&A】」「『查經討論與信仰反思』」「十一、生活與工作討論題」…）。
// 所以分三層，越後面越貴：
//   ① 規則：由後往前，每個像標題的短行都試，直到底下抓得到「看起來像問題」的一段
//   ② 規則全落空才請 Gemini 判讀（extractQuestionsWithGemini），而且只收原文裡找得到的句子
//   ③ 人到試算表改
// 由後往前、逐個試，是因為同一篇常有好幾段（黃以諾執事 6/17：「五、討論問題」是問答，
// 最後的「建議討論方向：」才是題目），而內文裡含「討論」「反思」的短句抓不到問題會自動跳過。
// 一篇有好幾段題目時取最後一段（王賽特傳道 10/28：「三、思考問題參考」是附答案的教義問答，
// 最後的「五、心得分享參考」才是分組討論用的，2026-10-29 使用者決定）
const Q_SECTION = /(討論|Q\s*&\s*A|反思|思考題|思考問題|提問|分享|心得)/i;
const Q_HEADING = /^(?:[一二三四五六七八九十壹貳參肆伍陸柒捌玖拾]+[、.．]|#+\s|第[一二三四五六七八九十\d]+[部分章節段])/;
const Q_NUM = /^(?:Q\s*\d{1,2}\s*[\.、．:：)）]?|問題\s*\d{1,2}\s*[\.、．:：)）]?|問\s*[:：]|\d{1,2}\s*[\.、．:：)）]|[（(]\s*\d{1,2}\s*[)）]|[（(]\s*[一二三四五六七八九十]{1,3}\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]|第\s*[一二三四五六七八九十\d]+\s*題\s*[\.、．:：]?|[一二三四五六七八九十]{1,3}[、.．])\s*(.+)$/;
const Q_ANSWER = /^(參考答案|參考回答|參考經文|答案|答|提示|解答|A\s*\d{0,2})\s*[:：]/i;
const Q_WORDS = /[？?]|什麼|什麽|甚麼|如何|為何|為什麼|為什麽|是否|嗎|呢|怎樣|怎麼|哪些|哪一|何種|有何/;
const Q_MAX = 20;
const Q_GUIDE = /^(請|試|例如|比如|可從|回想|想想|[（(])/;

// 換行斷句的文件（多半是 PDF 或從 PDF 貼過來的）在中文字中間會留下空白：「焦慮自   卑」「成 就」。
// 但「信靠 神」「當 神 賜下」是刻意在神、主前後空一格（挪抬），那種不動。
const Q_NO_JOIN = /[神主祂耶基聖]/;
function tidyQuestion(q) {
  return q
    .replace(/^[0-9]{1,2}(?:\s*[\.、．:：)）]\s*|(?=[\u4e00-\u9fff「『]))/, '')   // 「1. １.」雙重題號剩下的那個
    .replace(/([？?])[^？?]{1,30}[：:]\s*$/, '$1')   // 問號後面帶出答案的引言（「可分為兩方面來教導：」）
    .replace(/([\u4e00-\u9fff，、。？！：；「」（）])\s{2,}(?=[\u4e00-\u9fff，、。？！：；「」（）])/g, '$1')
    .replace(/([\u4e00-\u9fff])\s(?=([\u4e00-\u9fff]))/g, (all, a, b) => (Q_NO_JOIN.test(a) || Q_NO_JOIN.test(b)) ? all : a)
    .trim().slice(0, 300);
}

// 從標題的下一行開始收題目，遇到下一段的標題就停
function collectQuestionsAfter(lines, start) {
  const qs = [];
  let inAnswer = false;
  let numbered = null;   // null=還不知道、true=有編號、false=一行一題
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
    if (Q_ANSWER.test(t)) { inAnswer = true; continue; }
    const endsQ = /[？?]$/.test(t);
    const isHeading = Q_HEADING.test(t) && t.length <= 30 && !endsQ;
    // 「結語」「禱告」這種沒標點的短字串也是下一段的標題
    const isLabel = t.length <= 8 && !/[？?。！!，,、；;：:]/.test(t) && !Q_NUM.test(t);
    if (isHeading || (qs.length && isLabel)) break;
    const m = t.match(Q_NUM);
    if (m) {
      // 短又不是問句的編號行：下一行是問句，就是這一題的小標（「（一）信仰的承接」＋下一行題目）；
      // 不是的話就是下一段的標題（「3. 結論」）
      if (m[1].length <= 8 && !Q_WORDS.test(m[1])) {
        const next = (lines[i + 1] || '').replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
        if (Q_WORDS.test(next) && !Q_NUM.test(next) && !Q_ANSWER.test(next)) {
          inAnswer = false;
          if (numbered === null) numbered = true;
          const label = m[1].trim().replace(/[：:]$/, '');   // 「1、神的言語稀少：」本身已有冒號
          qs.push(`${label}：${next.trim()}`);
          i++;
          continue;
        }
        if (qs.length) break;
      }
      inAnswer = false;
      if (numbered === null) numbered = true;
      qs.push(m[1].trim());
      continue;
    }
    if (inAnswer) continue;
    if (numbered !== true && endsQ) {   // 沒編號的題目：一行一題
      numbered = false;
      qs.push(t);
      continue;
    }
    // 有編號的題目被拆成多段時接回上一題；一行一題的格式不接
    // 題目已經用問號結束時，後面的段落多半是答案（王賽特傳道 10/28 那篇沒寫「參考答案：」）；
    // 只有接著問、或是「請分享…」「（經文）」這類引導才是題目的一部分（許恩得弟兄的寫法）
    const looksLikeSection = t.length <= 30 && Q_SECTION.test(t) && !/[。！!，,？?]$/.test(t);
    // 「獻身是否只指成為傳道人？可分為兩方面來教導：」問號後面用冒號帶出答案，也算題目已結束
    const prevDone = qs.length && /[？?](?:[^？?]{0,30}[：:])?\s*$/.test(qs[qs.length - 1]);
    const isPartOfQuestion = /[？?]$/.test(t) || Q_GUIDE.test(t);
    if (numbered === true && qs.length && t.length < 120 && !looksLikeSection && (!prevDone || isPartOfQuestion)) {
      qs[qs.length - 1] += ' ' + t;
    }
  }
  return qs;
}

// 至少一半像問句才算數 —— 擋掉「三、反思」底下其實是條列心得的情況
function looksLikeQuestions(qs) {
  return qs.length > 0 && qs.filter(q => Q_WORDS.test(q)).length * 2 >= qs.length;
}

// PDF 抽出來的字有時把下一題接在同一行（蔡學章弟兄 12/2：「…試分享你的看法。  Q2: 今天…」），
// 句尾後面又出現「Q2:」這種題號，就從那裡拆成兩行。只認 Q 開頭的題號：純數字「2.」在內文裡太常見
const Q_INLINE_NEXT = /(?<=[。．？?！!」』）)])\s*(?=Q\s*\d{1,2}\s*[\.、．:：)）])/i;

function extractDiscussionQuestions(text) {
  const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean)
    .flatMap(s => s.split(Q_INLINE_NEXT).map(x => x.trim()).filter(Boolean));
  for (let i = lines.length - 1; i >= 0; i--) {
    const h = lines[i];
    if (h.length > 30 || !Q_SECTION.test(h)) continue;
    // 句號、逗號結尾的是內文（「…的經驗？ 試討論之。」）；問號結尾要有段落編號才算標題
    if (/[。！!，,]$/.test(h) || (/[？?]$/.test(h) && !Q_HEADING.test(h))) continue;
    const qs = collectQuestionsAfter(lines, i);
    if (looksLikeQuestions(qs)) return { heading: h, questions: qs.slice(0, Q_MAX).map(tidyQuestion) };
  }
  return { heading: null, questions: [] };
}

// 規則抓不到時請 Gemini 找。長輩編出來的文件格式控制不了（2026-10-23 使用者），
// 但 AI 只能從原文挑：回來的每一題都要在原文裡找得到（去掉空白、全半形標點統一後整句比對），
// 對不上的就丟掉 —— 寧可少一題，也不要把 AI 自己編的題目當成主領寫的放上邀請頁。
const Q_GEMINI_PROMPT = `以下是一份教會查經預查文件的純文字。請找出文件裡「給大家討論或思考的問題」。
這段可能叫問題討論、討論題目、建議討論方向、Q&A、思考問題、分享題、反思、小組討論，也可能沒有標題。

規則：
- 文件有專門列題目的段落時，只回傳那一段；有好幾段時，回傳文件裡最後的那一段；沒有專門段落，才從全文挑出明確要大家討論的問題
- 每一題都要逐字照抄文件原文，不可改寫、不可合併、不可自己出題
- 不要包含題號、參考答案、說明或引導文字
- 文件裡沒有討論題目就回傳空陣列，不要硬湊

只輸出 JSON，不要其他文字：{"questions": ["第一題原文", "第二題原文"]}`;

function normalizeForMatch(s) {
  return String(s || '').replace(/\s+/g, '')
    .replace(/[？]/g, '?').replace(/[！]/g, '!').replace(/[：]/g, ':').replace(/[，]/g, ',')
    .replace(/[（]/g, '(').replace(/[）]/g, ')').replace(/[；]/g, ';');
}

// 用輕量模型：額度跟錄音轉檔的 GEMINI_MODEL 分開算，抽題目不會搶到轉錄音的次數。
// 2026-10 實測 17 篇，找到的段落跟規則一致，一篇約 15 秒（gemini-2.5-flash-lite 已不開放給新使用者）
const Q_GEMINI_MODEL = 'gemini-3.5-flash-lite';

async function extractQuestionsWithGemini(env, text) {
  const src = String(text || '');
  if (src.trim().length < 50) return { questions: [], dropped: 0 };
  if (!env.GEMINI_API_KEY) throw new Error('未設定 GEMINI_API_KEY');
  const res = await fetch(`${GEMINI_BASE}/models/${Q_GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: Q_GEMINI_PROMPT }, { text: src.slice(0, 40000) }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 4096, responseMimeType: 'application/json' },
    }),
  });
  const data = await readGeminiJson(res, '抽題');
  if (!data?.candidates) throw new Error(`Gemini 抽題失敗 (HTTP ${data?.error?.code || res.status}): ${(data?.error?.message || '無回應').slice(0, 200)}`);
  const raw = (data.candidates[0]?.content?.parts || []).map(p => p.text).filter(Boolean).join('');
  const m = raw.replace(/```(?:json)?/g, '').match(/\{[\s\S]*\}/);
  let list = [];
  try { list = (JSON.parse(m ? m[0] : raw).questions || []).map(q => String(q).trim()).filter(Boolean); }
  catch (e) { throw new Error('Gemini 回傳的不是 JSON：' + raw.slice(0, 120)); }

  const hay = normalizeForMatch(src);
  const kept = list.map(q => q.replace(Q_NUM, '$1').trim()).filter(q => hay.includes(normalizeForMatch(q)));
  if (kept.length < list.length) console.warn(`[questions] Gemini 有 ${list.length - kept.length} 題在原文找不到，已丟棄`);
  return { questions: kept.slice(0, Q_MAX).map(tidyQuestion), dropped: list.length - kept.length };
}

function addDaysISO(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

// 討論日期 = 文件日期 + 7：主領當晚上傳的文件，是下一週要討論的（§3.6）
async function saveDiscussionQuestions(env, opts) {
  if (!dataSheetId(env)) return { ok: false, error: '未設定 DATA_SHEET_ID' };
  let { heading, questions } = extractDiscussionQuestions(opts.text);
  let via = 'rule', dropped = 0;
  if (!questions.length) {
    try {
      ({ questions, dropped } = await extractQuestionsWithGemini(env, opts.text));
      via = 'gemini';
    } catch (e) {
      console.warn('[questions] Gemini 判讀失敗:', e.message);
    }
  }
  const discussDate = addDaysISO(opts.docDate, 7);
  if (opts.dry) return { ok: true, dry: true, via, heading, discussDate, count: questions.length, dropped, questions };
  if (!questions.length) return { ok: false, via, heading, count: 0, error: '找不到問題討論' };

  const rows = await readDataTab(env, 'questions', true);
  const existing = [];
  rows.forEach((r, i) => { if (cellText(r, 5) === opts.notionId) existing.push(i + 2); });
  if (existing.length && !opts.force) return { ok: true, skipped: true, heading, count: existing.length };
  if (existing.length) await deleteDataRows(env, 'questions', existing);

  // AI 判讀的在抽取時間後面註明，看試算表的人知道哪幾篇值得對一下原文
  const now = taipeiNowLabel() + (via === 'gemini' ? '（AI 判讀）' : '');
  await appendDataRows(env, 'questions',
    questions.map((q, i) => [discussDate, opts.docDate, opts.topic || '', i + 1, q, opts.notionId, now]));
  return { ok: true, via, heading, discussDate, count: questions.length, dropped, questions };
}

// 某個週三要討論的題目（人工加的列沒題號就排在後面）
async function getDiscussionQuestions(env, dateStr) {
  if (!dataSheetId(env)) return [];
  try {
    const rows = await readDataTab(env, 'questions');
    // 同一天可能有兩份文件的題目（主領一次傳兩章），按文件分組、組內照題號，不要交錯
    const groupOrder = {};
    return rows
      .map((r, i) => ({ date: cellText(r, 0), topic: cellText(r, 2), source: cellText(r, 5),
                        no: parseInt(cellText(r, 3), 10) || 1000 + i, text: cellText(r, 4), row: i }))
      .filter(q => q.date === dateStr && q.text)
      .map(q => {
        if (groupOrder[q.source] == null) groupOrder[q.source] = q.source ? q.row : 1e6;
        return q;
      })
      .sort((a, b) => (groupOrder[a.source] - groupOrder[b.source]) || (a.no - b.no));
  } catch (e) {
    console.warn('[questions] 試算表讀取失敗:', e.message);
    return [];
  }
}

// 補抽已經在 Notion 的預查（新轉的會在轉檔時自動抽）。
// id=<Notion 頁面 ID> 或 month=YYYY-MM；dry=1 只看結果不寫；force=1 刪掉舊列重抽
async function handleExtractQuestions(env, params) {
  const dry = params.get('dry') === '1';
  const force = params.get('force') === '1';
  let ids = [];
  if (params.get('id')) {
    ids = [params.get('id')];
  } else if (/^\d{4}-\d{2}$/.test(params.get('month') || '')) {
    const ym = params.get('month');
    const r = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { and: [
          { property: '聚會類型', select: { equals: '週三晚間' } },
          { property: '預查資料連結', url: { is_not_empty: true } },
          { property: '聚會日期', date: { on_or_after: `${ym}-01` } },
          { property: '聚會日期', date: { before: addDaysISO(`${ym}-01`, 32).slice(0, 7) + '-01' } },
        ] },
        sorts: [{ property: '聚會日期', direction: 'ascending' }],
        page_size: 20,
      }),
    });
    ids = (r.results || []).map(p => p.id);
  } else {
    return { error: 'id 或 month=YYYY-MM 必填' };
  }

  const out = [];
  for (const id of ids) {
    try {
      const m = await getMeeting(env, id);
      const docDate = (m.date || '').slice(0, 10);
      const r = await saveDiscussionQuestions(env, { notionId: id, docDate, topic: m.topic, text: m.body || '', dry, force });
      out.push(Object.assign({ id, docDate, topic: m.topic, speaker: m.speaker }, r));
    } catch (e) {
      out.push({ id, ok: false, error: e.message });
    }
  }
  return { count: out.length, results: out };
}
