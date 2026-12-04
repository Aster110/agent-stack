import Database from "better-sqlite3"
import type { MeshMessage, MessageStatus, LocalNode } from "@cc-mesh/protocol"
import { now, normalizeDeliveryMode, LEDGER_SINK } from "@cc-mesh/protocol"
import path from "node:path"
import fs from "node:fs"

// 消息优先级（方案 B PR1：只存储、只透传，V1 无调度行为——为指挥平面预留 schema）。
// 2026-08-27 类型上移 protocol（Ledger 接缝要跨包用），此处 re-export 保持既有 import 路径不变。
export type { MessagePriority } from "@cc-mesh/protocol"
import type { MessagePriority } from "@cc-mesh/protocol"

// getInbox 返回的行——在 MeshMessage 之上带 priority（协议类型不动，priority 是 relay 本地关注点）。
export type StoredMessage = MeshMessage & { priority: MessagePriority }

// getLedgerRowsSinceSeq 返回的行——账本同步要的三样全带齐：正文 + 落库时的 status/priority + 本机 seq。
export type LedgerRow = MeshMessage & { priority: MessagePriority; status: MessageStatus; seq: number }

/**
 * 机器体检上报（quota_report / screen_report / wake_audit …）：发给云端账本 @ledger 的流水，不是消息。
 * 存 reports 表，不进 messages：不路由、不投递、不进任何收件箱 / 门铃 / 唤醒对账。
 */
export interface ReportInput {
  id: string
  from: string
  type: string
  payload: string
  replyTo?: string
  meta?: Record<string, unknown>
  createdAt: string
}

/** meta → TEXT 列：undefined/null 存 NULL（不存字符串 "null"）；不可序列化对象降级 NULL，不让写库爆。 */
function serializeMeta(meta: MeshMessage["meta"]): string | null {
  if (meta == null) return null
  try {
    return JSON.stringify(meta)
  } catch {
    return null
  }
}

/** TEXT 列 → meta：NULL/坏 JSON/非对象一律 undefined（老库与手改容错，读取永不抛）。 */
function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export class Store {
  private db: Database.Database

  constructor(dbPath?: string) {
    const resolvedPath = dbPath ?? path.join(process.cwd(), "mesh.db")
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    this.db = new Database(resolvedPath)
    this.db.pragma("journal_mode = WAL")
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        "from" TEXT NOT NULL,
        "to" TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT,
        reply_to TEXT,
        status TEXT DEFAULT 'submitted',
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );

      CREATE TABLE IF NOT EXISTS nodes (
        node_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        short_id TEXT NOT NULL,
        session_id TEXT,
        pid INTEGER,
        role TEXT NOT NULL,
        description TEXT DEFAULT '',
        status TEXT DEFAULT 'idle',
        registered_at TEXT NOT NULL,
        last_seen TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blackboard (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_by TEXT,
        updated_at TEXT DEFAULT (datetime('now','localtime'))
      );

      -- per-node ack 游标（单调推进，取 max；正文补拉的真相源是 messages.seq）
      CREATE TABLE IF NOT EXISTS ack_cursors (
        node_id TEXT PRIMARY KEY,
        last_ack_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_messages_to ON messages("to");
      CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);

      -- 机器体检上报（发给 @ledger 的流水）：与 messages 分开存，共用同一个单调 seq 计数，
      -- 由 LedgerSync 两表按 seq 合并上云（Hub 看到的仍是 to='@ledger' 的 message 事件）。
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        "from" TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT,
        reply_to TEXT,
        meta TEXT,
        created_at TEXT NOT NULL,
        seq INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reports_seq ON reports(seq);
    `)

    // 增量列迁移：CREATE TABLE IF NOT EXISTS 不会给已存在的老表加列，
    // 老库（relay 重启重载）需要 ALTER TABLE ADD COLUMN 补列。
    // ALTER ADD COLUMN 无 IF NOT EXISTS，重复执行会抛 duplicate column，
    // 用 pragma table_info 预检保证幂等。
    this.addColumnIfMissing("nodes", "delivery_mode", "TEXT")
    // identity_fp：inject 节点的身份指纹（session_name|cwd|前台进程）。
    // 老库无此列 → 补；老行为 NULL → 读取侧回落 undefined（那些节点只验活不验身份）。
    this.addColumnIfMissing("nodes", "identity_fp", "TEXT")
    // messages 游标 + 销账标记。seq 单调自增（游标补拉），acked 是审计/诚实终态轨。
    this.addColumnIfMissing("messages", "seq", "INTEGER")
    this.addColumnIfMissing("messages", "acked", "INTEGER NOT NULL DEFAULT 0")
    // priority：可选优先级列（方案 B PR1）。旧库/旧行 NULL → 读取侧 COALESCE 回退 'normal'。
    // addColumnIfMissing 用 table_info 预检保证幂等，容错重复启动的 "duplicate column"。
    this.addColumnIfMissing("messages", "priority", "TEXT")
    // meta：结构化元数据 JSON（如派单 _task 信封）。只进库/上账本，注入终端时不带。
    // 老库无此列 → addColumnIfMissing 补；旧行为 NULL → 读取侧回落 undefined。
    this.addColumnIfMissing("messages", "meta", "TEXT")
    // 老库回填：老消息 seq 为 NULL 会被 WHERE seq>since 永久漏掉，
    // 按 created_at + rowid 顺序回填单调 seq（一次性，幂等：只填 NULL 行）。
    this.backfillSeq()
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq);`)
    // 一次性迁移（幂等）：messages 里已有的 @ledger 行搬进 reports（seq 原样保留）。
    this.moveLedgerRowsToReports()
    // 启动自检：把「不可能游标」喊出来。只报不改——理由见 getAckCursor 注释。
    // 这是本次事故唯一真正缺的东西：坏了 5 天，全程零报错、零日志。
    for (const c of this.findImpossibleCursors()) {
      console.warn(
        `[store] ⚠️ 不可能的 ack 游标：${c.nodeId} last_ack_seq=${c.lastAckSeq} > head=${c.headSeq}。` +
        `该节点正在静默失聪（send 返回 accepted 但永远取不到货）。` +
        `修法：确定该从哪个 seq 续，再直接改库 ack_cursors（API 层有防倒退闸，改不下来）。`,
      )
    }
  }

  /**
   * 把 messages 里的 @ledger 行搬进 reports，seq 原样保留（账本游标已经上行过的不会重发，没上行的照样会发）。
   *
   * 唯一例外是 messages 的 head 行（seq = MAX(seq)）：它恰好是上报也留在原地——
   * messages 的 head 是 ack 游标的物理上界（见 headSeq），搬走会让上界回退。
   * 下次启动它不再是 head 时照常搬走。重复跑无副作用。
   */
  private moveLedgerRowsToReports(): number {
    const head = this.headSeq()
    const move = this.db.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO reports (id, "from", type, payload, reply_to, meta, created_at, seq)
        SELECT id, "from", type, payload, reply_to, meta, created_at, seq FROM messages
        WHERE "to" = ? AND seq IS NOT NULL AND seq < ?
      `).run(LEDGER_SINK, head)
      return this.db.prepare(`
        DELETE FROM messages WHERE "to" = ? AND seq IS NOT NULL AND seq < ? AND id IN (SELECT id FROM reports)
      `).run(LEDGER_SINK, head).changes
    })
    return move() as number
  }

  /**
   * 下一个 seq：messages 与 reports 共用一个单调计数（取两表 MAX(seq)+1）。
   * 账本游标只有一个，两表的行按 seq 合并上行，所以 seq 必须全局单调、互不重叠。
   */
  private nextSeq(): number {
    const row = this.db.prepare(`
      SELECT MAX(m) AS m FROM (
        SELECT COALESCE(MAX(seq), 0) AS m FROM messages
        UNION ALL
        SELECT COALESCE(MAX(seq), 0) AS m FROM reports
      )
    `).get() as any
    return ((row?.m as number) ?? 0) + 1
  }

  /** 回填老消息的 seq（NULL → 按 rowid 顺序赋单调值），保证游标可达。 */
  private backfillSeq(): void {
    const nullCount = (this.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE seq IS NULL").get() as any).c as number
    if (nullCount === 0) return
    const base = this.nextSeq() - 1
    // 按 rowid 升序（= 物理插入顺序）回填，从 base+1 起递增
    const rows = this.db.prepare("SELECT rowid FROM messages WHERE seq IS NULL ORDER BY rowid ASC").all() as Array<{ rowid: number }>
    const upd = this.db.prepare("UPDATE messages SET seq = ? WHERE rowid = ?")
    let next = base + 1
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        upd.run(next, r.rowid)
        next++
      }
    })
    tx()
  }

  /** 幂等加列：列已存在则跳过，避免 ALTER ADD COLUMN 抛 "duplicate column"。 */
  private addColumnIfMissing(table: string, column: string, decl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (cols.some((c) => c.name === column)) return
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  }

  // ===== Messages =====

  saveMessage(msg: MeshMessage, status: MessageStatus = "submitted", priority: MessagePriority = "normal"): void {
    // 单调自增 seq：id 是 TEXT PRIMARY KEY 不能用 AUTOINCREMENT，
    // 用两表 MAX(seq)+1 赋值（单机 better-sqlite3 同步执行，无并发竞态）。
    // INSERT OR REPLACE 同 id 也走这条 → seq 只增不退，不破坏游标单调性。
    const nextSeq = this.nextSeq()
    this.db.prepare(`
      INSERT OR REPLACE INTO messages (id, "from", "to", type, payload, reply_to, status, created_at, seq, acked, priority, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(msg.id, msg.from, msg.to, msg.type, msg.payload, msg.replyTo ?? null, status, msg.createdAt, nextSeq, priority, serializeMeta(msg.meta))
  }

  /**
   * 幂等落库（downlink 跨机着陆用）：按 id INSERT OR IGNORE——已存在则原样不动
   * （不 bump seq、不改 status/priority）。uplink 有 retry，重复投递不产生重复行。
   * 返回是否新插入（true=新行，false=已存在被忽略）。
   */
  saveMessageIfAbsent(msg: MeshMessage, status: MessageStatus = "submitted", priority: MessagePriority = "normal"): boolean {
    const nextSeq = this.nextSeq()
    const info = this.db.prepare(`
      INSERT OR IGNORE INTO messages (id, "from", "to", type, payload, reply_to, status, created_at, seq, acked, priority, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(msg.id, msg.from, msg.to, msg.type, msg.payload, msg.replyTo ?? null, status, msg.createdAt, nextSeq, priority, serializeMeta(msg.meta))
    return info.changes > 0
  }

  // ===== Reports（机器体检上报，发给 @ledger 的流水）=====

  /** 落一条上报（id 幂等）。返回是否新插入。 */
  saveReport(r: ReportInput): boolean {
    const info = this.db.prepare(`
      INSERT OR IGNORE INTO reports (id, "from", type, payload, reply_to, meta, created_at, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(r.id, r.from, r.type, r.payload, r.replyTo ?? null, serializeMeta(r.meta), r.createdAt, this.nextSeq())
    return info.changes > 0
  }

  /**
   * 游标取数口（LedgerSync 专用）：messages 与 reports 两表按 seq 合并，WHERE seq > since ORDER BY seq ASC LIMIT n。
   * 与 getInbox 的区别：不按收件人过滤——账本要的是本机全量流水（含广播行与上报）。
   * 上报行按原来的 message 事件形状上云：to='@ledger'、status='delivered'、priority='normal'。
   * priority 旧行 NULL → COALESCE 'normal'；replyTo/meta 为空一律 undefined（上账本的 JSON 不带 null 噪音）。
   */
  getLedgerRowsSinceSeq(since: number, limit: number): LedgerRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT id, "from", "to", type, payload, reply_to as replyTo, created_at as createdAt, seq, status,
               COALESCE(priority, 'normal') as priority, meta
        FROM messages WHERE seq > ?
        UNION ALL
        SELECT id, "from", ? as "to", type, payload, reply_to as replyTo, created_at as createdAt, seq, 'delivered' as status,
               'normal' as priority, meta
        FROM reports WHERE seq > ?
      )
      ORDER BY seq ASC
      LIMIT ?
    `).all(since, LEDGER_SINK, since, limit) as any[]
    return rows.map((r) => {
      const row: LedgerRow = {
        id: r.id,
        from: r.from,
        to: r.to,
        type: r.type,
        payload: r.payload ?? "",
        createdAt: r.createdAt,
        seq: r.seq as number,
        status: r.status as MessageStatus,
        priority: r.priority as MessagePriority,
      }
      if (r.replyTo != null) row.replyTo = r.replyTo
      const meta = parseMeta(r.meta)
      if (meta) row.meta = meta
      return row
    })
  }

  updateMessageStatus(msgId: string, status: MessageStatus): void {
    const deliveredAt = status === "delivered" ? now() : null
    this.db.prepare(`
      UPDATE messages SET status = ?, delivered_at = COALESCE(?, delivered_at) WHERE id = ?
    `).run(status, deliveredAt, msgId)
  }

  restampSeq(msgId: string): void {
    this.db.prepare(`UPDATE messages SET seq = ? WHERE id = ?`).run(this.nextSeq(), msgId)
  }

  // 游标式收件箱：WHERE seq>since（含广播 to='*'），ORDER BY seq ASC（单调升序补拉）。
  // since 缺省 0 → 返回全部；limit 缺省 1000（足够大，不再用 50 截断丢早消息）。
  // 向后兼容：旧 number 第二参不再支持，统一 opts 形态。
  getInbox(nodeId: string, opts: { since?: number; limit?: number } = {}): StoredMessage[] {
    const since = opts.since ?? 0
    const limit = opts.limit ?? 1000
    // priority 用 COALESCE 回退 'normal'（旧行 NULL 兼容——缺省语义 = normal）。
    // meta 一并返回：pull worker 靠它认派单信封（_task 的 title/project/pickReason），
    // 只有 inject 形态才看得到正文——pull 端点只有这一条路拿元数据。
    const rows = this.db.prepare(`
      SELECT id, "from", "to", type, payload, reply_to as replyTo, created_at as createdAt, seq,
             COALESCE(priority, 'normal') as priority, meta
      FROM messages
      WHERE ("to" = ? OR "to" = '*') AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(nodeId, since, limit) as any[]
    return rows.map((r) => {
      const meta = parseMeta(r.meta)
      if (r.replyTo == null) delete r.replyTo
      // 没 meta 就不带这个键（别给端点塞 meta:null 噪音）
      if (meta) return { ...r, meta } as StoredMessage
      delete r.meta
      return r as StoredMessage
    })
  }

  // ===== Ack 游标（per-node，单调推进） =====

  /**
   * messages 当前最大 seq —— ack 游标的**物理上界**（空库为 0）。只看 messages：上报行不进任何收件箱。
   *
   * 为什么它就是上界：seq 一律由本机两表 `MAX(seq)+1` 赋值（saveMessage 与下行
   * INSERT OR IGNORE 两条入库路径都是，见上文），消息必须先拿到 seq 才可能被投递。
   * 所以任何**真实**回执的 upToSeq 必然 ≤ 当时的 head。生产代码不删 messages 行
   * （启动迁移搬走 @ledger 行时也永不搬 head 行），head 单调不减。
   */
  headSeq(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM messages").get() as any).m as number
  }

  /**
   * 推进 node 的 ack 游标到 upToSeq（取 max，防倒退），并把 seq<=upToSeq 的消息标 acked。
   *
   * ⚠️ 上界钳制（2026-09-05/08 claude-main 失聪事故）：upToSeq 先钳到 headSeq()。
   * `last_ack_seq > MAX(seq)` 是**物理上不可能**的状态（理由见 headSeq 注释），
   * 只可能来自误用——事故实例：把门铃 state 文件里的 phase epoch（`since` 字段，
   * 与 /api/sync 的 seq 游标**重名但不同物**）当游标喂进了 `/api/sync?since=`，
   * 一个 17 亿的 epoch 就此写进 seq 空间。
   *
   * 为什么必须钳、不能放任：游标只升不降，天文数字一旦落库就**永久焊死**——
   * 该节点从此静默失聪（`mesh send` 照样返回 accepted、消息照常入库，
   * 但 `WHERE seq > 1788622349` 永远为空），真实 seq 追不上，没有任何自愈路径。
   *
   * 为什么钳制不破坏「防倒退」：ON CONFLICT 仍取 MAX(last_ack_seq, ...)，
   * 乱序/重复/重放送来的**偏小**值照样推不动游标。本闸只压**大到不可能**的值。
   * 两者管的是相反的两端，互不干涉；合法回执（upToSeq ≤ head）走到这里是 no-op。
   */
  ack(nodeId: string, upToSeq: number): void {
    const tx = this.db.transaction(() => {
      // 非有限值（NaN/Infinity）归零：0 经 MAX() 即「不推进」，绝不写坏游标。
      const requested = Number.isFinite(upToSeq) ? Math.floor(upToSeq) : 0
      const capped = Math.min(requested, this.headSeq())
      // 游标取 max：乱序/重复/倒退 ack 不把游标拉回
      this.db.prepare(`
        INSERT INTO ack_cursors (node_id, last_ack_seq) VALUES (?, ?)
        ON CONFLICT(node_id) DO UPDATE SET last_ack_seq = MAX(last_ack_seq, excluded.last_ack_seq)
      `).run(nodeId, capped)
      // 标记销账：该 node 直发 + 广播，seq<=capped 的置 acked=1
      this.db.prepare(`
        UPDATE messages SET acked = 1
        WHERE ("to" = ? OR "to" = '*') AND seq <= ? AND seq IS NOT NULL
      `).run(nodeId, capped)
    })
    tx()
  }

  /**
   * 游标之后还有多少条**直发**给该节点的消息（wake sweeper 的对账判据）。
   *
   * 与 getInbox 的关键差别：**不含广播**（`to = '*'`）。
   * 架构定稿 G3 定案「广播不触发 wake」——把全网睡眠席位一起摇醒就是唤醒风暴，
   * 而广播语义本就是尽力而为。若这里把广播算进积压，sweeper 会替广播补出 wake 来，
   * 等于从后门推翻 G3。收件箱语义（看得见广播）与积压语义（只数直发）故意不同。
   *
   * 走 idx_messages_to 索引。
   */
  countDirectBacklog(nodeId: string, sinceSeq: number): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM messages WHERE "to" = ? AND seq > ?
    `).get(nodeId, sinceSeq) as any
    return row ? (row.n as number) : 0
  }

  /**
   * 读 node 的当前 ack 游标（未 ack 过返回 0）。**故意不在读时钳上界。**
   *
   * 一版实现曾在这里 `Math.min(stored, headSeq())` 想让存量脏库「自愈」，被自己的
   * 测试打回：钳到 head 等于宣布「head 之前的都算已收」，被焊死期间积压的消息**当场
   * 静默丢光**——本次事故里就是 seq 6620/6621 那两条。用一个静默失败换掉另一个静默
   * 失败，不是修复。正确的存量修法是人工判断该从哪个 seq 续（事故里是 6619，
   * 恰好保住那两条），机器没有信息做这个判断。
   *
   * 所以存量脏值的出路是**被看见**，不是被偷偷改：见 findImpossibleCursors()
   * ——启动自检会把它们喊出来。写闸（ack 里的 Math.min）保证不再产生新的脏值。
   */
  getAckCursor(nodeId: string): number {
    const row = this.db.prepare("SELECT last_ack_seq FROM ack_cursors WHERE node_id = ?").get(nodeId) as any
    return row ? (row.last_ack_seq as number) : 0
  }

  /**
   * 找出**物理上不可能**的游标行（last_ack_seq > MAX(seq)）。
   *
   * 加了写闸之后 ack() 再也造不出这种行，所以命中的只可能是：
   * ①加闸之前遗留的脏行（本次事故的 claude-main / ops-probe）②有人手改了库。
   * 两种都该有人看一眼——这种节点正在**静默失聪**：`mesh send` 照样 accepted，
   * 但 `WHERE seq > <天文数字>` 永远为空，没有任何报错、没有任何日志。
   *
   * 只报不改：怎么续（从哪个 seq 起）要人判断，机器猜一个就是丢信。
   */
  findImpossibleCursors(): Array<{ nodeId: string; lastAckSeq: number; headSeq: number }> {
    const head = this.headSeq()
    const rows = this.db.prepare(
      "SELECT node_id, last_ack_seq FROM ack_cursors WHERE last_ack_seq > ? ORDER BY last_ack_seq DESC",
    ).all(head) as Array<{ node_id: string; last_ack_seq: number }>
    return rows.map((r) => ({ nodeId: r.node_id, lastAckSeq: r.last_ack_seq, headSeq: head }))
  }

  // ===== Nodes =====

  saveNode(node: LocalNode): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO nodes (node_id, device_id, short_id, session_id, pid, role, description, status, registered_at, last_seen, delivery_mode, identity_fp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      node.identity.nodeId,
      node.identity.deviceId,
      node.identity.shortId,
      node.sessionId,
      node.pid,
      node.identity.role,
      node.identity.description,
      node.status,
      now(),
      node.lastSeen,
      normalizeDeliveryMode(node.identity.deliveryMode),
      node.identityFp ?? null
    )
  }

  removeNode(nodeId: string): void {
    this.db.prepare("DELETE FROM nodes WHERE node_id = ?").run(nodeId)
  }

  updateHeartbeat(nodeId: string): void {
    this.db.prepare("UPDATE nodes SET last_seen = ? WHERE node_id = ?").run(now(), nodeId)
  }

  getAllNodes(): LocalNode[] {
    const rows = this.db.prepare("SELECT * FROM nodes").all() as any[]
    return rows.map(r => ({
      identity: {
        nodeId: r.node_id,
        deviceId: r.device_id,
        shortId: r.short_id,
        role: r.role,
        description: r.description ?? "",
        capabilities: [],
        deliveryMode: normalizeDeliveryMode(r.delivery_mode),
      },
      sessionId: r.session_id,
      pid: r.pid,
      lastSeen: r.last_seen,
      status: r.status,
      // 老行 identity_fp 为 NULL → undefined（那些节点只验活、不验身份）
      ...(r.identity_fp != null ? { identityFp: r.identity_fp as string } : {}),
    }))
  }

  getNode(nodeId: string): LocalNode | undefined {
    const r = this.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId) as any
    if (!r) return undefined
    return {
      identity: {
        nodeId: r.node_id,
        deviceId: r.device_id,
        shortId: r.short_id,
        role: r.role,
        description: r.description ?? "",
        capabilities: [],
        deliveryMode: normalizeDeliveryMode(r.delivery_mode),
      },
      sessionId: r.session_id,
      pid: r.pid,
      lastSeen: r.last_seen,
      status: r.status,
      ...(r.identity_fp != null ? { identityFp: r.identity_fp as string } : {}),
    }
  }

  // ===== Blackboard =====

  kvSet(key: string, value: string, updatedBy: string): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO blackboard (key, value, updated_by, updated_at) VALUES (?, ?, ?, datetime('now','localtime'))
    `).run(key, value, updatedBy)
  }

  kvGet(key: string): { value: string; updatedBy: string; updatedAt: string } | undefined {
    return this.db.prepare("SELECT value, updated_by as updatedBy, updated_at as updatedAt FROM blackboard WHERE key = ?").get(key) as any
  }

  kvList(): Array<{ key: string; value: string; updatedBy: string; updatedAt: string }> {
    return this.db.prepare("SELECT key, value, updated_by as updatedBy, updated_at as updatedAt FROM blackboard ORDER BY key").all() as any[]
  }

  kvDel(key: string): void {
    this.db.prepare("DELETE FROM blackboard WHERE key = ?").run(key)
  }

  close(): void {
    this.db.close()
  }
}
