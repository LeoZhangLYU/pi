---
name: p2-plugin-development
description: Use when a P2 external plugin needs a new tool, team event subscription, settings entry, isolated smoke test, or snapshot diagnosis.
---

# P2 外部插件开发

外部包只依赖 `@p2/app/v1` 的对应宿主接口和允许的共享包。开发工具从仓库根目录运行，命令前缀为 `node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts`。

| 操作 | 参数 | 边界 |
| --- | --- | --- |
| 新建 | `create <新目录>` | 目录名即插件名，拒绝覆盖 |
| 静态校验 | `validate <目录>` | 临时构建，不执行插件，不替代类型检查 |
| 隔离试运行 | `smoke <目录> --trust` | 仅对已审核的可信代码，使用临时实例与假模型，会启动 Worker 并构建网页 |
| 快照诊断 | `doctor` | 按 `P2_DATA_DIR` 检查已安装版本，不更改清单 |

以 [task-notices](../../apps/p2/examples/task-notices/worker.ts) 为例，Worker 从 `self.get(TeamEvents, {}).recent` 订阅最近 256 条终态。通过 `pluginDocument` 定义会话文档，在同一次 `durable.commit` 里用 `await consumeTeamEvents(...)` 更新业务数据和 `through` 游标。`resume === false` 时不订阅。切换过滤条件前用 `TeamEventReader` 在事务内按旧条件处理积压。使用完成序号 `seq` 去重，`missed` 记录历史缺口。回调同步修改草稿，失败让事务回滚。委派编号和时间戳不能代替序号。

Web 通过 `Slots` 注册 `team-actions:<插件名>`、`settings:<插件名>` 和 `owner-pages:<插件名>`。远程对象在服务端校验 Owner。只用临时目录、假模型和测试会话验证手机及桌面，不使用真实会话或凭据。

常见误区包括把数据隔离当作系统沙箱、把构建通过当作页面可用、把安装等同于启用。原生代码拥有宿主权限，安装、启用与重启需要另外授权。操作流程见[开发指南](../../apps/p2/docs/external-plugins.md)。
