# 删除团队成员(staff 的 delete action,连会话记录一起删)

Status: implemented (`b122b5e8b`, `0a70612b5`); this supersedes `状态:待批准`.
日期:2026-12-05 · 状态:已实现

## 意图与为什么

用户在线上让 HR 删除测试成员时发现:staff 工具只有 hire/configure/agents/assign/archive/restore/roster/models,没有 delete;archive 只是停止 + 从侧栏隐藏,成员会话的 transcript 仍留在 Durable 存储里。用户明确选择:

- **删除语义**:连会话条目一起从 Durable 存储物理删除(不只是注册表移除);
- **入口**:仅 HR 的 staff 工具(与现有“成员管理都经 HR”一致),主 agent 通过 `subagent hire` 让 HR 执行;
- **manager 规则**:与 archive 一致——manager 还有 executors 时拒绝,要求先移走或删除它们;开放中的 delegation 先走 Stop 流程通知发出者,再移除。

## 目标 / 非目标

**目标**
- `staff { action: "delete", name }`:停止成员工作、结束其开放 delegation(通知发出者)、从团队注册表移除、删除 `team/<name>/AGENTS.md`,并把该成员 conversation 在 Durable 存储中的记录物理删除。
- 删除后:roster/侧栏不再列出;名字可复用(重新 hire 同名成员);delegation 历史保留(delegations 是注册表里独立记录,不属于该会话)。
- 物理删除范围(该会话 ID 下的全部 Durable 记录):
  - `<owner>:conversations` 行、`<owner>:entries` 行及其 `entry_heads` 行、`<owner>:submissions` 行、`<owner>:tasks` 行(`conversation_id` 匹配);
  - 文档:`chord_documents` 中 `owner = 'p2.durable' AND namespace = 'conversation:<id>'` 的行及其 `chord_revisions`;
  - `record_ids` 里这些记录的 id(它们随行一并消失,id 不再被占用——不过 allocator 单调递增,不会复用旧 id)。
- 一个 `p2.team-delete` 后台任务(模式同 `Stop`),在 worker 的 Harness 关闭时它不可能运行(worker 已死,任务不再推进)。

**非目标**
- 不删 `team/` 以外的新文件(目前只有 AGENTS.md);不删 one-shot agent 的对话(它们不属于成员)。
- 不做浏览器入口(SubagentControl.archive 现被 forbidden,保持)。
- 不做批量删除、不做删除 HR manager。

**反目标**
- 不能绕过 Stop 流程:删除一个正在工作的成员必须先停,否则 reporter/abort 逻辑会在删除后访问不存在的会话。
- 不能留下半个成员:注册表删除与存储清理要么都做,要么都不做(用任务的分阶段 commit 保证最终一致;中途崩溃时注册表已删、存储残留——由同一任务重试完成)。
- 不能在 Host 运行中直接删 sqlite:删除通过 worker 的 Chord store 的 `maintain()` 执行,但**必须让 Harness 不再访问这些行**——因此顺序是:先停、先从注册表移除,再删存储行,最后删除后立即触发一次 ChildReporter push,避免侧栏残留。

## 约束

- Durable 没有删会话的 API(只有 abort/archive);物理删除只能通过 Chord store 的 `maintain((executor) => ...)` 在 worker 进程内执行(SQL 事务)。worker 持有 `store`(hosts/worker.ts 里 `openHostStore` 的结果),插件拿不到它——需要 p2 核心暴露一个受控入口。
- 存储表名:`<owner>:<table>`,owner 是 `p2.durable`(`DURABLE_OWNER`),表 conversations/entries/entry_heads/tasks/submissions;文档在 Chord 引擎表 `chord_documents`/`chord_revisions`,namespace `conversation:<id>`,`owner = 'p2.durable'`。
- 插件的协议:插件只 import `@p2/app/v1*` 和自身文件;因此入口要经 `@p2/app/v1/worker` 导出。
- `CachedStorage` 在 Session 里缓存 conversations/tasks/submissions 的读:删除后若还有人读这些 id,缓存里可能仍有值。已确认 Session 只在**该 worker 进程**内读,而删除只发生在同一进程;缓存会让“已删记录”在被再次读到前不可见——所以删除后不得再引用这些 id(注册表已移除,唯一引用来源消失)。
- 与 Chord 的 `compacting`/checkpoint 无关:文档 retire 走 Dart 引擎;这里直接 DELETE 行是绕开引擎的物理清除,不做 retire(物理删除 = 不留 retired_at 痕迹)。
- 测试:`apps/p2` 用 `node --import ./src/source.ts --test --test-concurrency=1 <files>`;fake provider 的 fixture(helpers.ts)可查会话视图,也可用 `openSessionStorage` 离线打开 store 验证行已消失。

## 方案

### 1. p2 核心:暴露一个受控的存储清理入口(`@p2/app/v1/worker`)

在 `src/runtime/session-purge.ts`(新文件,从 `runtime/worker.ts` 导出):

```ts
/** 删掉会话 `ids`(含其任务拥有的子会话,递归)在会话 store 里的全部 Durable 记录。 */
export async function purgeConversations(
  store: Store,
  ids: readonly number[],
  context: Context,
): Promise<void>
```

- 用 `store.maintain(async (executor) => { ... })` 在一个事务里:
  - BFS 收集会话集合:`owner_conversation_id` 指向集合中会话的 conversation 行(这是 forks 的语义),以及 `owner_task_id` 指向集合中会话里的 task 的 conversation 行(one-shot agent 会话)。一轮不够就循环到不动点(one-shot 里再开 code mode agent 会嵌套)。
  - 收集 task id:`SELECT id FROM "<owner>:tasks" WHERE conversation_id IN (...)`;task-scoped 文档(如 `p2.agent-run`、code mode 的文档)的 namespace 是 `task:<taskId>`,必须一并删。
  - 对每个会话的 id 集合:`DELETE FROM "<owner>:entries"`(先 `entry_heads`)、`submissions`、`tasks`、`conversations`;
  - 文档:`SELECT id FROM chord_documents WHERE owner='p2.durable' AND (namespace IN ('conversation:<id>', ...) OR namespace IN ('task:<taskId>', ...))`,按 id `DELETE FROM chord_revisions`、`DELETE FROM chord_documents`;`record_ids` 同样按 id 删。
  - 注意 Chord 引擎的 revision 表主键 `(document_id, seq)`,不删会有孤儿;`chord_documents` 的 live 唯一索引不影响 DELETE。
  - **不要**更新 `chord_meta.last_seq`/`next_id`(allocator 不回退;留下空号无害)。
- owner 名经 `DURABLE_OWNER` 常量(`session-store.ts` 已导出);表名用 chord 的 `tableSqlName(owner, table)`(已确认从 `@earendil-works/chord` 导出)。
- `WorkerParts` 新增 `purgeConversations(conversationId: number, context: Context): Promise<void>`(内部收集其子树并调上面函数);`workerCore` 填充。插件经 `workerOf(self).purgeConversations(...)` 使用,store 不出核心。

### 1b. 搜索索引清理(物理删除的一部分)

`plugins/search` 的 FTS 索引里存着成员会话的每条消息(`messages`/`cursors`,server 端 SQLite)。注册表移除后 catch-up 不再扫该会话,已索引的行会永远留下——用户在搜索里仍能搜到“已删除成员”的原文,与“物理删除”矛盾。因此:

- `MemberRecordsRemoved = keyedRegistry<(conversation: number, ctx: Ctx) => Promise<void>>("p2.member-records-removed")`,声明在 `subagents/contract.worker.ts`(与 `DelegationStopped` 并列),在 `subagents/worker.ts` 里 `serveKeyed`;删除任务像 `bindStoppedHandlers` 一样经绑定函数读它(Durable 任务阶段没有 Chord 注册表访问权)。
- search worker 面 `self.contribute(MemberRecordsRemoved, { search: (conversation, ctx) => feed.forget({ conversation }, ctx) })`;search 未安装时无人贡献,删除照常。
- `SearchFeed` 加 `forget: method(obj({ conversation: num() }))`(worker 变体,经 `evolve` 升 v2);server 端 `db.forget(session, conversation)`:`DELETE FROM messages WHERE session=? AND conversationId=?`(FTS 由既有 `messages_delete` 触发器同步)+ `DELETE FROM cursors WHERE session=? AND conversationId=?`。

### 2. worker 端:成员删除任务 `p2.team-delete`

新任务(在 `tools.ts` 中,与 `Stop` 并列):

```
input: { name: string }
state:
  { phase: "stop" } → 启动 Stop(name, by: "hr") 并等待;完成后
  { phase: "remove"; stopped: boolean } → 一个 commit:
      - 注册表里删除 state.agents[name](已由 Stop 结束开放 delegation 并通知)
      - 顺便清理该成员作为 manager 的残留(不应有:staff 先检查)
  然后 phase: "purge" → 调用 worker 的 purgeConversation(agent.conversationId)
  然后 phase: "files" → 删除 team/<name>/ 目录
  terminal { result: { name, conversationId } }
```

- 顺序正确性:Stop 结束后成员的 run/inbox 为空、开放 delegation 已结束;紧跟的 commit 从注册表移除(此后不再有任何路径会 `submit` 到它);随后 purge 删除存储行——此时唯一可能残留的读取是 ChildReporter 的下一次 push,它读取注册表而非会话,安全。
- 搜索索引:purge 之前/之后调用 `MemberRecordsRemoved` 的各个 handler(search 的 `forget`),失败记日志不回滚(索引是派生数据,残留只影响搜索,可后续重建该会话的旧条目——重建走 `db.reset(session)` 也行,记入任务结果)。
- 崩溃恢复:任务状态机是 Durable 的,重试从上次 checkpoint 继续;若在 remove 后崩溃,purge 重跑是幂等 DELETE。
- 删除后 ChildReporter push:在 delete action 返回前显式 `ChildReports.push`(现有模式:methods push their own changes before they answer)。
- AGENTS.md 删除:给 `TeamFiles` 加 `remove(name)`(`rm -rf team/<name>`),在 purge 之后执行;失败只记日志,不回滚(文件与注册表解耦)。

### 3. staff 工具:delete action

`member-tools.ts`:

- 参数:action 加 `literal("delete")`。
- 拒绝条件:
  - 目标是 HR manager → 拒绝(同现有 `role: "hr"` 拒绝);
  - manager 还有 executors(比 archive 更严:**含已归档的**)→ 拒绝并列出他们。archive 忽略已归档 executor 是安全的(它还“在”);delete 会物理删掉 manager 会话,而 executor 的 `parent` 指向该会话 id,悬空的 `team send to: "parent"` 会变成 “has no conversation”。HR 可先 `assign`(把 executor 移回 main,`assign` 对已归档成员有效)或先 delete 这些 executor;
  - 成员正在被 stop(`stopping !== undefined`)→ 拒绝,建议稍后重试。
- 执行:启动 `Delete` 任务(`tx.createTask(Delete, { name }, ANCHORED)`),`api.waitForTask`,回 `Deleted <name>. Stopped work: #…`。
- 工具描述更新:在 archive 条目后加 `- delete (name): stop it, remove it from the team and erase its conversation's records; its name can be hired again. A manager with executors cannot be deleted.`
- `TEAM_LEAD_PROMPT` 里补充 delete 的存在(HR 能力列表)。

### 4. 契约/细节

- `SubagentDetails.refused` 复用 `{ team: true }`;删除成功返回 `{ name, conversationId }`。
- **契约版本**:`SearchFeed` 经 `evolve` 升 v2(新增 `forget`;worker 与 server 同 release 重启,方法只增,无需 `accepts`)。staff 工具参数是 `{ open: true }` schema,加 action 值不需要版本号。`p2.team-delete` 是 worker 内部任务,不对外。
- `contract.worker.ts` 的 `SubagentState` 不变(agents 少一个条目)。

### 5. 测试

- `test/p2/team.test.ts` 或新 `test/p2/team-delete.test.ts`(fake provider,新 session fixture):
  1. 删除 executor:hire exec → delete → roster/children 不再列出;用 `openSessionStorage(dataDir, session)` 读 store,断言 `conversations`/`entries`/`submissions`/`tasks` 中该会话 id 的行数为 0、`chord_documents` 无 `conversation:<id>` 文档;`team/<name>/AGENTS.md` 不存在;search 索引(`search.sqlite`)中该会话的 `messages` 行数为 0(或该会话的 `history` 查询无结果)。
  2. 同名重新 hire 成功且 conversationId 不同。
  3. 删除有 executor 的 manager → 拒绝,文本列出 executors;把 executor 移到 main(null)后再删 manager 成功。
  4. 删除正在工作的成员 → Stop 先跑(通知 manager/发出者),随后删除;无残留 open delegation。
  5. 删除 HR → 拒绝。
- 回归:`team.test.ts`、`subagents.test.ts` 全跑。

### 6. 变更日志

`packages/durable` 不改(核心只加 p2 自己的 helper)。p2 无 CHANGELOG 规则(AGENTS.md 只要求 packages/*),跳过。

## 待定(我的判断,写进实现)

- **purge 的入口形态**:`WorkerParts.purgeConversations`(核心注入)而不是让插件拿 store——插件协议不允许 store 泄漏,且 SQL 细节集中在核心一处。
- **显式拒绝“正在运行”的成员**:`live.run !== undefined` 或 inbox 有排队项时拒绝,提示先等它完成或先 `stop`。理由:purge 只删存储行,不动 `CachedStorage` 里该会话的 live task 记录与调度器索引;正在跑的 run 在删除后继续写 entry,会以已删会话 id 重新落行(还可能是已被删的 task 行上的状态更新)。Stop 任务的 verify 阶段已保证 run/inbox 为空——delete 复用同一保证即可,不需要额外检查(Stop 完成即安全)。
- **删除 team 目录**:`rm -rf`(Node 的 `rm(path, { recursive: true, force: true })`),失败仅日志。
- **不删 oneShots**:若成员的 conversation 恰好也被记录为 one-shot(不可能,one-shot 由 agent 工具创建),忽略。

## 验证

1. `cd apps/p2 && npm run check`。
2. `node --import ./src/source.ts --test --test-concurrency=1 test/p2/team-delete.test.ts test/p2/team.test.ts test/p2/subagents.test.ts`。
3. 部署后用真实 HR 删除线上三个 test 成员(test-manager、test-worker、test-manager-busy),再验证 `subagent status`、`staff roster`、侧栏、`team/` 目录与 sqlite 行数。
