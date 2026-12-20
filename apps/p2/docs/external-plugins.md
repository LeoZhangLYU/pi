# P2 外部插件开发与管理

外部插件可以在独立仓库开发，安装到 P2 数据目录。新增工具、设置按钮和独立页面都不需要改 P2 源码。只接入远程工具时也可以直接使用 MCP。

## 用示例跑通

[Word count](../examples/word-count/package.json) 包含工具、服务、跨进程契约和页面。它没有内置注册，只有安装并启用才会加载。下面的命令从项目根目录运行，要求 Node.js 22.19 或更新版本及已准备好的 P2 环境。用和服务相同的账号及 `P2_DATA_DIR`，未设置时默认为 `~/.pi/p2`。试用请指向全新的临时目录，不要使用真实会话。

**原生插件具有宿主权限，网页代码具有当前页面权限。** 先审核整个目录，包括导入的代码和资源。`--trust` 表示管理员已信任该版本，并非沙箱。不要安装来自不可信工作区的代码，不要在插件包里放密钥、私有数据或 `.env`。

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts install ./apps/p2/examples/word-count --trust
```

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts enable word-count
```

在任务已结束时重启该 P2 实例。登录 Owner 后，打开「设置 → Word count」，可看到服务状态。用工具 `word_count` 传入 `{"text":"one two three"}`，应返回 `Words: 3`。示例按空白分词，不做中文分词。

## 版本和故障恢复

「设置 → 插件管理」可以查看内置列表、外部插件本次启动版本、下次启动版本，启用、禁用或切换已安装版本。多端同时修改时，旧页面的保存会被拒绝，刷新后重试。变更作用于整个 P2 实例，普通网页刷新或开发模式 Reload 不切换已保存的版本。

安装和移除只通过本机命令行操作。沿用上面的命令前缀，把 `install ...` 换成以下参数。

| 参数 | 效果 |
| --- | --- |
| `list` | 列出保存的启用状态、选定版本、所有可选版本 |
| `install <本地目录> --trust` | 首次安装默认禁用。新版本加入可选列表，已有版本不会被覆盖或自动切换 |
| `use word-count 1.0.0` | 选择已安装版本，保持启用状态。选回旧版本即可回退代码 |
| `disable word-count` | 下次启动停用，保留版本 |
| `remove word-count` | 从清单移除全部版本，保留磁盘快照和业务数据 |

插件按内容存储在 `plugins/<摘要>/package/`，`plugins.json` 保存选择和快照摘要。备份应覆盖整个数据目录。不要改快照，更新应修改源目录的版本号并重新安装。插件自有数据升级由插件维护，切回旧版本不会自动回退数据。不要在仍有依赖该插件的持久化任务时移除或切换到不兼容版本，否则任务可能等待原任务定义恢复。命令本身不重启服务。

启动时会校验快照和入口。发生加载故障时先检查服务日志。若插件使实例无法正常使用，可用环境变量 `P2_EXTERNAL_PLUGINS=off` 启动同一实例，禁用问题版本后去掉该变量再重启。不要对同一数据目录启动第二个实例。错误的原生代码仍可能影响宿主，管理页的启动版本不代表每个 Worker 的运行健康状态。

## 开发命令与隔离验证

命令从仓库根目录运行。创建目录时取末级目录名作为插件名，不会覆盖已有目录。生成的 Worker 工具按 Unicode 码点统计长度。

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts create ./sample-counter
```

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts validate ./sample-counter
```

`validate` 在临时目录检查清单，逐个构建入口，并在有网页入口时与内置插件一起打包。它不执行入口代码，不修改安装清单，也不检查 TypeScript 类型或运行时行为。

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts smoke ./sample-counter --trust
```

`smoke` 会执行可信代码。它在临时 HOME、工作区和数据目录中以假模型启动 P2，创建会话、加载 Worker 并请求网页构建清单。子进程超时时限为 45 秒。临时数据目录只能隔离本次试运行的 P2 数据，无法限制原生插件访问系统资源。网页交互和具体工具输出仍需独立测试。

```bash
node --import ./apps/p2/src/source.ts apps/p2/scripts/plugins.ts doctor
```

`doctor` 逐个检查 `P2_DATA_DIR` 下已登记的所有版本，包括已禁用和可回退版本。`integrity` 表示快照缺失、不可读或内容变化，`build` 表示清单或构建不兼容，`identity` 表示名称或版本不匹配。出现异常时退出码为 1。命令不修改清单，不检测正在运行的 Worker 或多插件组合。

## 任务通知与事件订阅

[任务通知插件](../examples/task-notices/worker.ts) 通过 `@p2/app/v1/worker` 的公开接口订阅会话内的团队委派。安装时将 Word count 示例的路径替换为 `./apps/p2/examples/task-notices`，启用名为 `task-notices`。重启实例并打开会话后，Owner 可从「团队 → 任务通知」或「设置 → 任务通知」进入。通知只在站内显示，无额外模型请求和微信推送。

- `self.get(TeamEvents, {}).recent` 返回按完成顺序排列的最近 256 条事件。事件来自委派首次结束的同一次提交，只含序号 `seq`、委派编号 `id`、成员名 `member`、状态 `status` 和毫秒时间 `at`。状态可为 `done`、`failed`、`stopped`。旧版本已经结束的任务不会补录。
- 用 `pluginDocument` 声明版本化会话文档。插件名和文档名共同确定地址，升级时保留两个名称。仅重建归档索引的 Worker（`resume === false`）不启动订阅。在正常会话中通过 `self.on` 订阅事件，在 `durable.commit` 内执行 `await consumeTeamEvents(...)`。它会按顺序等待所有回调成功，再更新游标。回调只修改事务内的草稿，失败时抛出异常让事务回滚，不发网络请求或嵌套提交。
- `through` 是最后处理的完成序号。`missed` 记录因超过 256 条回放窗口而未处理的数量。首次启用会消费仍可回放的事件。插件停用后再启用时从持久游标继续，已有数据不会因重启而重复写入。
- 收件箱只展示最新 100 条符合偏好的通知。未读数按这些记录计算，标为已读只确认页面已看到的序号。偏好按会话保存，可选全部、仅失败或关闭。切换时通过 `nativeOf(self, TeamEventReader, "TeamEvents")` 获取事务读取器，在更改偏好的同一事务中按原偏好处理已经提交的事件。关闭期间仍推进游标，重新打开不会补发已过滤的通知。
- 团队入口使用 `team-actions:<插件名>`，设置入口使用 `settings:<插件名>`，弹层由 `owner-pages:<插件名>` 渲染。组件示例见 [web.tsx](../examples/task-notices/web.tsx)，端到端测试见 [task-notices.test.ts](../test/p2/task-notices.test.ts)。

## 编写插件

复制示例目录到独立仓库，改掉 `package.json` 中的 `name`、显示名和所有注册标识。标识以小写字母开头，可含小写字母、数字和连字符，最长 64 字符。`version` 使用三段数字，可附预发布后缀。`p2.apiVersion` 固定为字符串 `"1"`，`p2.displayName` 可选。使用常规文件，大小上限 32 MiB、2048 个目录项。安装跳过 `.git` 和 `node_modules`，拒绝链接和特殊文件。当前仅支持自包含单包，无需安装脚本，不声明运行时依赖或 `chord` 字段。

- [worker.ts](../examples/word-count/worker.ts) 注册会话工具。只开发工具时保留它和清单即可。通过 `@p2/app/v1/worker` 的 `Extensions` 提供 tools、sections、hooks 或 tasks。使用 `defineP2Tool` 声明访问范围。仅幂等操作才使用 `replay: "safe"`。成员权限及会话锁仍须遵守现有规则。
- [server.ts](../examples/word-count/server.ts) 提供实例级服务。用 [contract.ts](../examples/word-count/contract.ts) 声明版本化 Remote，在服务端核验调用者。会话存储仍归对应 Worker 所有。详见[插件实践](plugin-practices.md)。
- [web.tsx](../examples/word-count/web.tsx) 向 `Slots` 注册 `settings:<插件名>` 和 `owner-pages:<插件名>`。前者渲染设置按钮，后者在 Owner 界面常驻，只在 `useSheet` 命中时订阅数据并显示页面。使用 `openLayer`、`Sheet` 和导航栈处理返回。工具结果可另行注册 [ToolActivities](tool-ui.md)。

只引用 `@p2/app/v1` 及对应宿主子模块、宿主提供的包和插件自己的文件。不要相对引用 P2 源码或其他插件。插件名、工具名、远程契约名、插槽键和扩展名都要避免冲突。先在隔离环境中检查构建、运行时异常、权限、重启和禁用。示例与自动化验收见 [external-plugins.test.ts](../test/p2/external-plugins.test.ts)。
