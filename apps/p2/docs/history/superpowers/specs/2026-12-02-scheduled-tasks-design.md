# 定时任务（scheduled tasks）设计

Status: implemented (`b28da583f` series; `plugins/schedule`).
日期：2026-12-02 · 状态：已实现（设计已批准，用户确认“理解是对的，现在继续”）

## 意图与为什么

用户希望 p2 能**每天/每周/每隔一段时间让 agent 自动做事**，结果像普通的微信对话一样通过微信 Bot 转发到用户微信。核心诉求：

- 任务是给 agent 的**提示词**，不是命令行脚本；
- 任务按**项目经理 → 执行者**的层级运转：创建时指定一位**经理**成员，经理每次触发时调用它的执行者完成任务；
- 成员完成后的回答沿现有汇报链回流到该会话的**主对话**；微信 Bot 照旧监听主对话并转发到微信；
- 任务创建只能通过 agent（主对话工具），Web 端只提供**只读列表**。

## 目标 / 非目标 / 反目标

**目标**
- 支持四种重复：每天固定时刻、仅工作日、每周指定几天、固定间隔；
- 任务持久化：服务重启后保留，服务进程活着期间按计划触发；
- 锁死“成员完成 → 经理 settle → 主对话 → 微信 Bot → 微信”这条既有链路，不新建消息通道；
- Web 只读列表：任务名、执行经理、下次触发时间、上次运行状态；
- 只允许主对话里持有 `main` 作用域工具的主 agent 创建/修改/删除任务。

**非目标**
- 不做服务停机期间的补跑（missed runs 不追）。停机错过的触发直接跳到下一个未来时间。
- 不做独立调度进程/系统 cron；调度器是 server 主机上的一个常驻本地对象。
- 不做“每层汇报重点不同”的定制（用户明确说后续按使用再调，当前统一用现有汇报链）。

**反目标**
- 不能出现两台机器/两个进程同时跑同一个任务（调度器只挂在一个数据目录的一个 server 上）。
- 不能绕过现有汇报链直接给微信发消息（避免微信 Bot 之外的第二个出口）。

## 约束

- Chord 规则：插件不能 import 其他插件文件，只能 `@p2/app/v1*` 和自身文件；契约要完全匹配 name+version+schema 才能绑定。
- server 端“常驻”对象必须 `self.open`（native，随 host 生命周期关闭），因为 `onLive` 只在对象激活期间有效，而对象激活依赖页面持有（除非有 host-lifetime 机制，p2 的广泛用法是 `self.open`）。
- 成员会话本身是 Durable conversation；给成员派活是 `subagent`/`team` 工具内部通过 `submit` 完成的。调度器需要复用它，而不是自己写一套投递。
- 微信 Bot 的转发逻辑监听主对话；`peer.answer` 返回主对话最新一条 `stop` 结束的 assistant 消息。定时任务触发后主对话会产生新的 assistant 回答，微信 Bot 下一轮轮询会看到并转发。

> **更正（2026-12-03，Task 4 真机验证前发现）：** 上面这条事实核对有误。实际实现（`plugins/wechat/server.ts` 的 `forward()`）只在处理一条微信**入站**消息时才在本批 `peer.send` 之后轮询 `peer.answer` 并回发微信；Bot 轮询的是微信 `get_updates`，不是主对话。没有入站消息的调度器触发运行，其最终回答不会发到微信。因此新增 Task 5：`PeerConversation.answer` 返回 `entryId` 游标，Bot 增加监听循环，把主对话每条新的完成回答恰好转发一次到微信。

## 需要确认的事实（已查证）

- `Subagents` 文档 scope 是 `conversation`，作用于 `ROOT_CONVERSATION_ID`（会话内共享，跨分支）。成员注册表在会话维度。
- `Reporter` 任务：把消息 `submit` 到成员 conversation，等待答案，然后 commit `phase report`。
- `Settle` 任务：经理的“等待中” delegation 在其团队全部结束后，把经理回答 `submit` 回 `parent`（即发起会话，通常是主对话），主对话因此被唤醒。
- `PeerConversation.answer` 读取主对话最新 `stop` 完成的 assistant 文本。微信 Bot 用 `peer.send` 往主对话投递、用 `peer.answer` 取结果。
- 微信 Bot 有 `handle` 去重（按 messageId），但**没有**去重主对话的回答：它每次轮询到新消息就触发一次 forward。定时任务产生的回答会自然被转发。

## 方案（用户已选）

### 1. 任务模型

任务存储在一个新的 server 本地对象（或 Chord 文档）里，字段：

```ts
type Schedule = { kind: "daily"; at: string }          // "08:00"
             | { kind: "weekdays"; at: string }         // Mon-Fri "08:00"
             | { kind: "weekly"; days: number[]; at: string } // 0=Sun..6=Sat
             | { kind: "interval"; everyMinutes: number };
type ScheduledTask = {
  id: string;                // uuid
  name: string;              // 任务名，也是首次创建的目标会话标题
  prompt: string;            // 给经理的提示词
  session: string;           // 归属会话 ID（创建时的会话）
  manager: string;           // 经理成员名
  schedule: Schedule;
  enabled: boolean;
  createdAt: number;
  lastRunAt?: number;
  lastStatus?: "ok" | "failed" | "running";
  lastError?: string;
  nextRunAt: number;         // 计算并持久化，便于 UI 显示
};
```

存储：`<data>/scheduled-tasks.json`（0600 原子写，与 wechat 存储同风格；不引入数据库，任务量小）。

### 2. 调度器

server 插件 `plugins/schedule` 里定义一个 `local` 对象 `p2.scheduler`（空 params，host-lifetime），在其 `self.open` 里：

- 加载任务文件；
- 计算每个任务的 `nextRunAt`；
- 一个 `setTimeout` 指向最近的 `nextRunAt`；
- 触发时：读取任务 → 找到所属会话和经理 → 调用同一个 `Reporter` 机制（通过 session worker 的 root 上下文 `submit` 一个 input 给经理的 conversation，`whenBusy: "followUp"`），然后更新 `lastRunAt`、重算 `nextRunAt`、写回文件。

复用 `Reporter` 的关键点：调度器可以在 scheduler 插件的 server 端直接 `ctx.get(Subagents, ...)` 拿到成员会话 ID，再用 `holdPeer`-like 方式把消息 submit 到目标 conversation。**但** `Reporter` 是 worker 端任务，server 端没有 Durable 的 submit 权限。需要新加一个 worker 端入口（如 `p2.schedule-deliver`），由 server 的 scheduler 通过 `PeerConversation` 或新的 remote 调用，让 worker 的 Durable 完成 `submit`。

简化：**调度器本身放在 session worker 里**（每个会话一个），而不是 server 级。这样它直接有 Durable 的 `submit` 能力。缺点是同一任务只能由该会话的 worker 调度，worker 不运行时任务不触发（与“定时任务只在服务进程活着时触发”一致——但 worker 是懒启动的，没人打开会话时 worker 可能被回收）。需要确认 worker 的保活策略：`P2_IDLE_MS` 默认 5 分钟，无页面持有则 worker 停止。

因此：**scheduler 放在 server 端**，server 端通过一个新的 `ScheduleService` remote（owner 变体）把“触发任务”转发给 worker，worker 端收到后走 `submit` 给经理。server 端只负责计时和持久化。

### 3. 创建入口

主对话 agent 通过新工具 `schedule`（`scope: "main"`）创建/修改/删除任务。工具由 schedule 插件的 worker 扩展提供（worker 端能读 `Subagents` 文档、知道经理和会话）。创建时校验：

- 指定 `manager` 必须是本会话 `roleOf === "manager"` 且未归档的成员；
- `session` 必须是当前会话；
- `schedule` 合法。

工具调用 server 端的 `ScheduleService.create` 落库。

### 4. 触发与汇报

触发时 server 端调度器：

1. 计算 `nextRunAt`，写回；
2. 通过 `ScheduleTrigger` remote 调 session worker 的 `schedule-trigger` 入口；
3. worker 的入口用与 `delegateTool` 相同的方式提交：创建 `Reporter` 任务（或等价输入），`to: manager`，`message: task.prompt`；
4. 经理回复 → `Settle` → `parent`（主对话）→ 主对话产生新 assistant 回答 → 微信 Bot 转发到微信。

失败处理：若经理在任务执行时被删除/归档，触发标记 `lastStatus: "failed"`，不阻塞其他任务。

### 5. Web 只读列表

设置面板 `sidebar-foot:scheduled` 插槽渲染只读列表：

- 任务名、经理、下次触发、上次状态（ok/failed/running）；
- 空态提示“通过你的 agent 创建定时任务”。

### 6. 微信

不需要改动微信 Bot：它已经在监听主对话。但要注意：定时任务的回答可能是“嗯，完成了”这种，微信 Bot 会照常转发。用户接受这一点（“每一层都有汇报重点，后续按使用再改”）。

> **更正（2026-12-03）：** 见上文事实核对下的更正——Bot 原本只在入站消息后回发，需按 Task 5 增加对主对话新回答的监听转发；转发语义不变（主对话每条完成回答恰好一次），只是触发来源不再限定为微信消息。

## 待定（需要用户在实现中确认，或我做出决定）

1. ~~任务会话模型~~ → 已由用户澄清：任务发给经理，经理调用执行者。任务本身不新建会话，但**经理的会话**已有的会话结构不变。任务归属创建会话。
2. ~~重复方式~~ → 全部四种。
3. **worker 保活**：scheduler 在 server 端，触发时若目标会话的 worker 未运行需要唤醒。实现用 `SessionWorkers` 的 `hold`（持有会话会启动 worker）。
4. **时区**：服务器本地时区（`Intl.DateTimeFormat().resolvedOptions().timeZone`）。
5. **错过的触发**：不补跑。

## 实现拆分（供后续写计划）

1. 契约：`ScheduledTask` schema、`ScheduleService` remote（owner）、`ScheduleTrigger` remote（server→worker）、 weave 到 `Schedule` 插件。
2. server 端：`p2.scheduler` local 对象、文件存储、计时循环、触发。
3. worker 端：`schedule` 工具（main scope）、`schedule-trigger` 入口（复用 Reporter/P2 submit）。
4. Web：`sidebar-foot:scheduled` 只读列表。
5. 测试：契约、调度计算（四种重复、跨天/跨周）、存储、触发路径（用 fake 会话）。

---

以上是设计摘要。请确认或指出要改的地方；确认后我写正式设计文档并进入计划。

## 更正（2026-12-03，终审后）

- **§4 的"经理消失 → lastStatus failed"没有实现**：最终架构（Task 2 的 ruling）把触发改为向主对话投递 PeerConversation 消息，调度器无法观察委派结果；`lastStatus: "ok"` 的实际含义是"触发已送达主对话"。若经理在触发时已被归档，subagent 的 send 会解除归档并照常执行（subagent 的既有语义，有测试钉住）。运行结果经 settle 链回到主对话；worker 侧的运行回报（ScheduleRun）已从最终实现中移除。
- **微信转发的范围**：只有固定微信 Bot 会话（`e7c1a9b2-…`）的完成回答会被转发；在其它会话创建的定时任务，其回答留在该会话——schedule 工具文本已改为如实表述（"在微信 Bot 会话中，bot 会把最终回答转发给主人"）。让 Bot 转发任意会话的回答需要 watcher 跟随每个任务的会话，留作后续。
- **间隔任务积压**：间隔短于一轮工作的耗时时，每个到期点都会作为一条 follow-up 输入排队（真机 everyMinutes=1 观察到约 30 条堆叠）。是否合并欠账/跳过欠账是待定决策。
- **触发的 origin**：触发消息不带 owner origin，`origin: "owner"` 门控的工具（MCP 等）在触发轮中会被拒绝——待定决策。
- **重启窗口**：watcher 以"重启时取最新完成回答为基线"工作；进程重启瞬间已完成但未转发的回答会被跳过（at-most-once）。
- **context_token**：从旧版本升级后、主人下次发微信之前没有可用的 context_token；无 token 的发送 iLink 返回 ret 0。**已确认（2026-12-03，主人在微信侧看到全链路消息）**：无 token 的发送同样会送达，此前的升级窗口风险关闭。

## 决策落实（2026-12-03）

- **间隔任务欠账 → 跳过**:间隔任务在每个到期点触发前读取目标会话的运行状态;上一轮工作仍未结束时跳过该槽位(`lastStatus: "skipped"`、`nextRunAt` 前进、不发消息)。日/工作日/周任务不受影响(槽位相隔至少一天,忙是真信号)。替代方案"合并欠账为一条"在"上一轮还在跑"与"上一轮已结束但队列未清"之间无法可靠区分,跳过更简单且不会放大工作。
- **触发 origin**:任务在创建轮为 owner 发起时记录 `ownerOrigin: true`;触发消息带 `origin: "owner"`,`origin: "owner"` 门控的工具(MCP、ports、locations、conversations、dev-tools)因此在触发轮可用。schedule 工具注册为 `origin: "owner"`(与 conversations 工具一致):非 owner 轮不能创建/修改任务。
