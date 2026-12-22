import { DurableObject } from "cloudflare:workers";

// 投票の部屋の保存期間（作成からこの日数が過ぎると自動で削除）
const RETENTION_DAYS = 30;
const MAX_QUESTIONS = 30;
const MAX_TEXT = 200;
const MAX_OPTION = 60;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 10;
// 集計の配信をまとめる間隔（ミリ秒）。投票が続いても講師画面への送信はこの間隔に1回
const TALLY_INTERVAL = 300;

/**
 * 1つの投票の部屋 = 1つのDurable Object。
 * 問いと票はSQLiteに保存し、参加者・講師とはWebSocketでつながる。
 * 講師が「表示」した問いが、参加者全員の画面に出る。
 */
export class Poll extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.createTables();
    this.tallyTimer = null;
  }

  createTables() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, multi INTEGER NOT NULL DEFAULT 0,
      options TEXT NOT NULL, position INTEGER NOT NULL,
      closed INTEGER NOT NULL DEFAULT 0, revealed INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS votes (
      qid TEXT NOT NULL, cid TEXT NOT NULL, choices TEXT NOT NULL, updated_at INTEGER,
      PRIMARY KEY (qid, cid))`);
  }

  getMeta(key) {
    const rows = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : null;
  }

  setMeta(key, value) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
  }

  // Workerから呼ばれる（RPC）
  async init(title, adminKey, { questions = [], hideTally = false } = {}) {
    if (this.getMeta("createdAt")) return false;
    const now = Date.now();
    this.setMeta("title", title);
    this.setMeta("adminKey", adminKey);
    this.setMeta("createdAt", now);
    this.setMeta("current", "");
    this.setMeta("hideTally", hideTally ? "1" : "");
    questions.forEach((q, i) => this.insertQuestion(q, i + 1));
    await this.ctx.storage.setAlarm(now + RETENTION_DAYS * 86400000);
    return true;
  }

  // Workerから呼ばれる（RPC）。複製用に、票や締切・公開の状態を除いた問いと、部屋の設定を返す
  contentForCopy(key) {
    if (!this.getMeta("createdAt")) return { status: 404 };
    if (key !== this.getMeta("adminKey")) return { status: 403 };
    return {
      status: 200,
      hideTally: Boolean(this.getMeta("hideTally")),
      questions: this.listQuestions().map(({ text, options, multi }) => ({ text, options, multi })),
    };
  }

  // Workerから呼ばれる（RPC）。講師の鍵が合っていれば部屋を削除する
  async deleteByAdmin(key) {
    if (!this.getMeta("createdAt")) return 404;
    if (key !== this.getMeta("adminKey")) return 403;
    await this.destroy("deleted");
    return 204;
  }

  // 部屋のデータをすべて消す。つながっている画面には reason を知らせて切断する。
  // 消したあとも同じオブジェクトが呼ばれることがあるので、空の表を作り直して
  // 「投票が見つかりません」（404）を返せる状態にしておく
  async destroy(reason) {
    const msg = JSON.stringify({ type: "pollDeleted", reason });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); ws.close(1000, reason); } catch { /* 無視 */ }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.createTables();
  }

  info() {
    const createdAt = Number(this.getMeta("createdAt"));
    return { title: this.getMeta("title"), createdAt, expiresAt: createdAt + RETENTION_DAYS * 86400000 };
  }

  // ---------- 問いと集計 ----------

  row2q(r) {
    return {
      id: r.id, text: r.text, multi: Boolean(r.multi), options: JSON.parse(r.options),
      closed: Boolean(r.closed), revealed: Boolean(r.revealed),
    };
  }

  listQuestions() {
    return this.sql.exec("SELECT * FROM questions ORDER BY position").toArray().map((r) => this.row2q(r));
  }

  insertQuestion({ text, options, multi }, position) {
    const id = "q" + crypto.randomUUID().slice(0, 8);
    this.sql.exec("INSERT INTO questions (id, text, multi, options, position) VALUES (?, ?, ?, ?, ?)",
      id, text, multi ? 1 : 0, JSON.stringify(options), position);
  }

  getQuestion(id) {
    const rows = this.sql.exec("SELECT * FROM questions WHERE id = ?", id).toArray();
    return rows.length ? this.row2q(rows[0]) : null;
  }

  currentId() {
    const id = this.getMeta("current") || "";
    return id && this.getQuestion(id) ? id : "";
  }

  // 選択肢ごとの票数と、回答した人数
  tally(q) {
    const counts = q.options.map(() => 0);
    const rows = this.sql.exec("SELECT choices FROM votes WHERE qid = ?", q.id).toArray();
    for (const r of rows) {
      for (const i of JSON.parse(r.choices)) if (i >= 0 && i < counts.length) counts[i]++;
    }
    return { qid: q.id, counts, voters: rows.length };
  }

  myVote(qid, cid) {
    const rows = this.sql.exec("SELECT choices FROM votes WHERE qid = ? AND cid = ?", qid, cid).toArray();
    return rows.length ? JSON.parse(rows[0].choices) : null;
  }

  // 接続ごとに見せる内容を作る。参加者には今の問いだけ、結果は講師が公開したときだけ
  stateFor(att) {
    const current = this.currentId();
    if (att.isAdmin) {
      const questions = this.listQuestions();
      return {
        type: "state", poll: this.info(), isAdmin: true, current, questions,
        // hideTally：講師の画面で投票中は集計を隠す設定。tallyShown：今の問いの集計を出したか
        hideTally: Boolean(this.getMeta("hideTally")), tallyShown: Boolean(this.getMeta("tallyShown")),
        tallies: Object.fromEntries(questions.map((q) => [q.id, this.tally(q)])),
      };
    }
    const q = current ? this.getQuestion(current) : null;
    return {
      type: "state", poll: this.info(), isAdmin: false, current,
      question: q,
      myVote: q ? this.myVote(q.id, att.cid) : null,
      tally: q && q.revealed ? this.tally(q) : null,
    };
  }

  sockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  // 全員に、それぞれの立場に応じた最新の状態を送る
  broadcastState() {
    for (const ws of this.sockets()) {
      try { ws.send(JSON.stringify(this.stateFor(ws.deserializeAttachment()))); } catch { /* 無視 */ }
    }
    this.broadcastCount();
  }

  broadcastCount() {
    const all = this.sockets();
    const n = all.filter((ws) => !ws.deserializeAttachment().isAdmin).length;
    const msg = JSON.stringify({ type: "count", n });
    for (const ws of all) {
      try { ws.send(msg); } catch { /* 無視 */ }
    }
  }

  // 投票のたびに全員へ送ると多くなるので、短い間隔でまとめて送る
  scheduleTally(qid) {
    this.pendingTally = qid;
    if (this.tallyTimer) return;
    this.tallyTimer = setTimeout(() => {
      this.tallyTimer = null;
      const q = this.getQuestion(this.pendingTally);
      if (!q) return;
      const msg = JSON.stringify({ type: "tally", tally: this.tally(q) });
      for (const ws of this.sockets()) {
        const a = ws.deserializeAttachment();
        if (a.isAdmin || (q.revealed && q.id === this.currentId())) {
          try { ws.send(msg); } catch { /* 無視 */ }
        }
      }
    }, TALLY_INTERVAL);
  }

  // ---------- 接続 ----------

  async fetch(request) {
    if (!this.getMeta("createdAt")) {
      return new Response("投票が見つかりません", { status: 404 });
    }
    const url = new URL(request.url);
    if (url.pathname.endsWith("/export.csv")) return this.exportCsv();

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket接続が必要です", { status: 426 });
    }
    const cid = (url.searchParams.get("cid") || "").slice(0, 64) || crypto.randomUUID();
    const isAdmin = url.searchParams.get("key") === this.getMeta("adminKey");

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const att = { cid, isAdmin };
    server.serializeAttachment(att);
    server.send(JSON.stringify(this.stateFor(att)));
    this.broadcastCount();
    return new Response(null, { status: 101, webSocket: client });
  }

  cleanQuestion(msg) {
    const text = String(msg.text ?? "").trim().slice(0, MAX_TEXT);
    const options = (Array.isArray(msg.options) ? msg.options : [])
      .map((o) => String(o ?? "").trim().slice(0, MAX_OPTION))
      .filter(Boolean)
      .slice(0, MAX_OPTIONS);
    if (!text) return { error: "問いを入力してください" };
    if (options.length < MIN_OPTIONS) return { error: `選択肢は${MIN_OPTIONS}つ以上入れてください` };
    return { text, options, multi: msg.multi ? 1 : 0 };
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!this.getMeta("createdAt")) return; // 削除と行き違いで届いた操作は捨てる
    const { cid, isAdmin } = ws.deserializeAttachment();
    const error = (message) => ws.send(JSON.stringify({ type: "error", message }));

    if (msg.type === "vote") {
      const q = this.getQuestion(String(msg.qid ?? ""));
      if (!q || q.id !== this.currentId()) return error("この問いの投票は受け付けていません");
      if (q.closed) return error("投票は締め切られました");
      let choices = [...new Set((Array.isArray(msg.choices) ? msg.choices : [])
        .map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < q.options.length))].sort((a, b) => a - b);
      if (!q.multi) choices = choices.slice(0, 1);
      if (!choices.length) {
        this.sql.exec("DELETE FROM votes WHERE qid = ? AND cid = ?", q.id, cid);
      } else {
        this.sql.exec("INSERT OR REPLACE INTO votes (qid, cid, choices, updated_at) VALUES (?, ?, ?, ?)",
          q.id, cid, JSON.stringify(choices), Date.now());
      }
      ws.send(JSON.stringify({ type: "voted", qid: q.id, myVote: choices.length ? choices : null }));
      this.scheduleTally(q.id);
      return;
    }

    // ここから下は講師（部屋を作ったブラウザ）だけができる操作
    if (!isAdmin) return;

    if (msg.type === "addQuestion") {
      const c = this.cleanQuestion(msg);
      if (c.error) return error(c.error);
      const n = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS maxPos FROM questions").one();
      if (n.n >= MAX_QUESTIONS) return error(`問いは${MAX_QUESTIONS}までです`);
      this.insertQuestion(c, n.maxPos + 1);
      return this.broadcastState();
    }

    if (msg.type === "updateQuestion") {
      const q = this.getQuestion(String(msg.id ?? ""));
      if (!q) return;
      const c = this.cleanQuestion(msg);
      if (c.error) return error(c.error);
      // 選択肢や単一/複数が変わると、これまでの票の意味が変わるので消す
      const changed = JSON.stringify(c.options) !== JSON.stringify(q.options) || Boolean(c.multi) !== q.multi;
      this.sql.exec("UPDATE questions SET text = ?, multi = ?, options = ? WHERE id = ?",
        c.text, c.multi, JSON.stringify(c.options), q.id);
      if (changed) this.sql.exec("DELETE FROM votes WHERE qid = ?", q.id);
      return this.broadcastState();
    }

    if (msg.type === "deleteQuestion") {
      const id = String(msg.id ?? "");
      this.sql.exec("DELETE FROM questions WHERE id = ?", id);
      this.sql.exec("DELETE FROM votes WHERE qid = ?", id);
      if (this.getMeta("current") === id) this.setMeta("current", "");
      return this.broadcastState();
    }

    if (msg.type === "moveQuestion") {
      const list = this.listQuestions();
      const i = list.findIndex((q) => q.id === msg.id);
      const j = i + (msg.dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
      list.forEach((q, k) => this.sql.exec("UPDATE questions SET position = ? WHERE id = ?", k + 1, q.id));
      return this.broadcastState();
    }

    if (msg.type === "show") {
      // 空文字なら「待機画面」に戻す
      const id = String(msg.id ?? "");
      if (id && !this.getQuestion(id)) return;
      this.setMeta("current", id);
      this.setMeta("tallyShown", "");
      return this.broadcastState();
    }

    if (msg.type === "setHideTally") {
      this.setMeta("hideTally", msg.value ? "1" : "");
      this.setMeta("tallyShown", "");
      return this.broadcastState();
    }

    if (msg.type === "setTallyShown") {
      // 別の端末で問いが切り替わった直後に、次の問いの集計を出してしまわないように確かめる
      if (msg.id !== this.currentId()) return;
      this.setMeta("tallyShown", msg.value ? "1" : "");
      return this.broadcastState();
    }

    if (msg.type === "setClosed" || msg.type === "setRevealed") {
      const q = this.getQuestion(String(msg.id ?? ""));
      if (!q) return;
      const col = msg.type === "setClosed" ? "closed" : "revealed";
      this.sql.exec(`UPDATE questions SET ${col} = ? WHERE id = ?`, msg.value ? 1 : 0, q.id);
      return this.broadcastState();
    }

    if (msg.type === "resetVotes") {
      const q = this.getQuestion(String(msg.id ?? ""));
      if (!q) return;
      this.sql.exec("DELETE FROM votes WHERE qid = ?", q.id);
      this.sql.exec("UPDATE questions SET closed = 0, revealed = 0 WHERE id = ?", q.id);
      // 投票をやり直すので、集計も隠した状態に戻す
      if (q.id === this.currentId()) this.setMeta("tallyShown", "");
      return this.broadcastState();
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* すでに閉じている */ }
    this.broadcastCount();
  }

  async webSocketError() {
    this.broadcastCount();
  }

  exportCsv() {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [["番号", "問い", "形式", "選択肢", "票数", "割合（回答者に対する%）", "回答者数"].map(esc).join(",")];
    this.listQuestions().forEach((q, n) => {
      const t = this.tally(q);
      q.options.forEach((opt, i) => {
        const pct = t.voters ? Math.round((t.counts[i] / t.voters) * 1000) / 10 : 0;
        lines.push([n + 1, q.text, q.multi ? "複数選択" : "単一選択", opt, t.counts[i], pct, t.voters].map(esc).join(","));
      });
    });
    // 先頭のBOMはExcelで文字化けさせないため
    const csv = "﻿" + lines.join("\r\n") + "\r\n";
    const name = `${this.getMeta("title")}.csv`;
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="poll.csv"; filename*=UTF-8''${encodeURIComponent(name)}`,
      },
    });
  }

  // 保存期間が過ぎたらすべて削除
  async alarm() {
    await this.destroy("expired");
  }
}
