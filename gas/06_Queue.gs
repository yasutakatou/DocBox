/**
 * 06_Queue.gs
 * ジョブ（案件ごとのDriveフォルダにJSONで保存。ジョブID＝DriveのファイルID）と、時間主導トリガーで動くワーカー。
 * キューには「生成ジョブの1ステップ」と「小さな作業（接続確認・サンプル書き込みなど）」の2種類が入る。
 */

const Jobs = {
  create(project, data) {
    const folderId = projectFolders_(project).jobsId;
    const job = Object.assign({ projectId: project.id, createdAt: nowIso_(), retries: 0 }, data);
    const f = DriveApp.getFolderById(folderId).createFile(`job_${fmtDate_(new Date(), 'yyyyMMdd-HHmmss')}_${job.user || ''}.json`, JSON.stringify(job), 'application/json');
    job.id = f.getId();
    return job;
  },
  load(project, id) {
    if (!/^[\w-]{20,80}$/.test(String(id))) return null;
    try {
      const job = JSON.parse(DriveApp.getFileById(id).getBlob().getDataAsString('UTF-8'));
      if (job.projectId !== project.id) return null; // 他案件のジョブは読まない
      job.id = id;
      return job;
    } catch (e) {
      console.warn('job load', id, e.message);
      return null;
    }
  },
  save(job) {
    job.updatedAt = nowIso_();
    DriveApp.getFileById(job.id).setContent(JSON.stringify(job));
  },
};

const Queue = {
  KEY: 'JOB_QUEUE',
  read_() { return Store.getJson(this.KEY) || []; },
  key_(it) {
    if (it.act) return it.j ? `a:${it.act}:${it.j}` : 'a:' + it.id; // モーダル送信の続き（同じ依頼への二重送信はまとめる）
    if (it.task) return it.id ? 't:' + it.id : `t:${it.task}:${it.p}:${it.l || ''}`;
    return 'j:' + it.j;
  },
  enqueue(item, front) { this.enqueueMany([item], front); },
  /** まとめて登録（ロックとトリガーの確認を1回で済ませる） */
  enqueueMany(items, front) {
    if (!items.length) return;
    withLock_(() => {
      const keys = items.map(it => this.key_(it));
      const q = this.read_().filter(x => keys.indexOf(this.key_(x)) < 0);
      const add = items.map(it => Object.assign({ at: Date.now() }, it));
      Store.setJson(this.KEY, front ? add.concat(q) : q.concat(add));
    });
    ensureWorker_();
  },
  dequeue() {
    return withLock_(() => {
      const q = this.read_();
      const item = q.shift();
      Store.setJson(this.KEY, q);
      return item || null;
    });
  },
  size() { return this.read_().length; },
  removeProject(pid) { withLock_(() => Store.setJson(this.KEY, this.read_().filter(x => x.p !== pid))); },
};

function ensureWorker_() {
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'runWorker');
  if (!exists) ScriptApp.newTrigger('runWorker').timeBased().after(1000).create();
}

/** 5分毎：取りこぼしたジョブを拾い、テンプレート一覧とフォルダ一覧のキャッシュを温める */
function watchdog() {
  if (Queue.size() > 0 && !CacheService.getScriptCache().get('WORKER_RUNNING')) ensureWorker_();
  const start = Date.now();
  try { AclStore.maintain(); } catch (e) { console.warn('acl maintain', e.message); } // アクセス制限の表を読み直す
  Registry.list().forEach(p => {
    if (Date.now() - start > 3 * 60 * 1000) return;
    if (ProjectIndex.isFresh(p)) return;
    try { ProjectIndex.refresh(p); } catch (e) { console.warn('prewarm', p.id, e.message); }
  });
}

function runWorker() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runWorker').forEach(t => ScriptApp.deleteTrigger(t));
  const cache = CacheService.getScriptCache();
  const acquired = withLock_(() => {
    if (cache.get('WORKER_RUNNING')) return false;
    cache.put('WORKER_RUNNING', '1', 360);
    return true;
  });
  if (!acquired) return;

  const start = Date.now();
  const hasTime = () => Date.now() - start < APP.WORKER_BUDGET_MS;
  try {
    let item;
    while (hasTime() && (item = Queue.dequeue())) {
      if (item.task) { runTask_(item); continue; }
      if (item.act) {
        let next = null;
        try { next = runAction_(item); } catch (err) {
          console.error('action', item.act, err && err.stack || err);
          try { notify_(item.u, item.ch, { text: `⚠️ ${err.message}（DocBot 版：${APP.VERSION}）` }); } catch (e) { /* noop */ }
        }
        if (!next) continue;
        item = next; // 続けてジョブを進める
      }
      let more = true;
      while (more && hasTime()) more = processJobStep_(item);
      if (more) { Queue.enqueue(item, true); break; }
    }
  } finally {
    cache.remove('WORKER_RUNNING');
    if (Queue.size() > 0) ensureWorker_();
  }
}

/** @return {boolean} 続きのステップがあるか */
function processJobStep_(item) {
  const project = Registry.get(item.p);
  if (!project) return false;
  const job = Jobs.load(project, item.j);
  if (!job) return false;
  try {
    const more = Pipeline.step(project, job);
    job.lastError = null;
    job.retries = 0;
    Jobs.save(job);
    return more;
  } catch (err) {
    console.error(`job ${job.id} step ${job.step}`, err && err.stack || err);
    job.retries = (job.retries || 0) + 1;
    job.lastError = String(err.message || err);
    if (job.retries <= 2) { Jobs.save(job); return true; } // 同じステップを再試行
    const failedStep = job.step;
    job.step = 'failed';
    Jobs.save(job);
    try {
      const msg = SlackUI.progress(job, `⚠️ 処理に失敗しました（${failedStep}）：${job.lastError.slice(0, 300)}\nもう一度依頼してください。続く場合は管理者に連絡してください。`);
      if (job.statusTs) Slack.update(job.channel, job.statusTs, msg); else Slack.post(job.channel, job.threadTs, msg);
    } catch (e) { console.error(e); }
    return false;
  }
}

/* ───────── 小さな作業 ───────── */
function runTask_(item) {
  if (item.task === 'refresh') { refreshMenus_(item.u, item.ru); return; } // ホームタブ・メニューの表示の更新
  const project = Registry.get(item.p);
  if (!project) return;
  try {
    switch (item.task) {
      case 'init': projectFolders_(project); break;
      case 'check': taskCheck_(project, item); break;
      case 'seed': taskSeed_(project, item); break;
    }
  } catch (err) {
    console.error('task', item.task, err && err.stack || err);
    try { notify_(item.u, item.ch, { text: `⚠️ ${project.name}：${err.message}` }); } catch (e) { /* noop */ }
  }
}

/** 置き場の接続確認。結果を案件に記録し、登録した人に知らせる */
function taskCheck_(project, item) {
  const loc = findLocation_(project, item.l);
  if (!loc) return;
  let hc;
  try { hc = createAdapter_(project, loc).healthCheck(); } catch (e) { hc = { ok: false, detail: e.message }; }
  const updated = Registry.update(project.id, p => {
    const l = findLocation_(p, loc.id);
    if (!l) return;
    l.status = hc.ok ? 'ok' : 'error';
    l.detail = hc.detail;
    l.checkedAt = nowIso_();
    if (hc.name && !l.customLabel) l.label = hc.name;
    if (hc.conf) Object.assign(l.conf, hc.conf);
  });
  const l = findLocation_(updated, loc.id);
  const isTpl = updated.templateStore && updated.templateStore.id === loc.id;
  let extra = '';
  if (hc.ok) {
    try {
      const idx = ProjectIndex.refresh(updated);
      if (isTpl) extra = `\nテンプレート ${idx.templates ? idx.templates.items.length : 0}件を見つけました。` +
        (idx.templates && !idx.templates.items.length ? 'メニューの「✨ サンプルテンプレートを書き込む」で見本を置けます。' : '');
      else extra = `\nフォルダ ${((idx.sources[loc.id] || {}).folders || []).length}件を見つけました。`;
    } catch (e) { extra = '\n（一覧の読み込みに失敗しました：' + e.message + '）'; }
  }
  const role = isTpl ? 'テンプレート置き場' : 'ソース置き場';
  if (item.u) {
    notify_(item.u, item.ch, {
      text: hc.ok
        ? `✅ 「${updated.name}」の${role} ${Locations.short(l)} に接続しました。${extra}`
        : `⚠️ 「${updated.name}」の${role} ${Locations.short(l)} に接続できませんでした：${hc.detail}\nメニューから置き場を削除して登録し直すか、権限を確認してください。`,
    });
    publishHome_(item.u);
  }
}

function taskSeed_(project, item) {
  const loc = project.templateStore;
  if (!loc || loc.id !== item.l) throw new Error('テンプレート置き場が変わったため中止しました。');
  const n = Templates.writeSamples(project);
  const idx = ProjectIndex.refresh(project);
  notify_(item.u, item.ch, { text: `✨ 「${project.name}」のテンプレート置き場にサンプルを ${n} 件書き込みました（現在 ${idx.templates.items.length} 件）。中身は自由に書き換えてください。` });
  publishHome_(item.u);
}
