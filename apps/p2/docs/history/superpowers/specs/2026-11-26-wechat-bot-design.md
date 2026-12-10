# p2 微信 Bot 接入设计

日期：2026-11-26
Status: implemented (`06c1764e3` series; `plugins/wechat`).
状态：已实现

## 意图

p2 是个人助手。微信是每天随身打开的入口，所以要在微信里直接和这个助手说话：发一条消息，它回一条，
背后就是 p2 主会话里那个一直在的 agent——同一个上下文，同一段历史，不是另一个 bot。

## 为什么可行

腾讯官方开放了微信个人号 Bot 通道（[Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)，
MIT，1055 stars）。它本身是 OpenClaw 的 channel 插件，但仓库里公开了完整的
[HTTP 协议文档](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)，
明确面向"实现或对接兼容微信后端的开发者"，并给出接入建议。已有第三方实现
（[SiverKing/weixin-ClawBot-API](https://github.com/SiverKing/weixin-ClawBot-API)）证明可以脱离 OpenClaw
直接调用。

所以方案是不部署 OpenClaw，在 p2 里按官方协议自己实现。

## 目标

- 扫码登录一个个人微信号，登录态持久化，重启复用。
- 微信收到消息 → 进 p2 主会话 → agent 回复 → 回到微信。
- 只有 owner（扫码的那个微信号）能用，别人的消息一律忽略。
- 设置面板里能看状态、扫码、退出登录。

## 已定的取舍

**这是一个人自己的助手，不是给别人的服务。** 以下决定都从这一条推出来：

| 问题 | 决定 |
|---|---|
| 微信消息在 p2 里是谁说的 | **就是 owner，不做来源区分。** 不加"微信"标记、不加独立作者：同一个上下文，同一个人 |
| agent 回什么到微信 | **只发最终文本。** 思考、工具调用、中间过程不发；长任务先回"收到"留到 P4 |
| 微信能不能触发有副作用的操作 | **完全放开。** 不加危险操作确认，不设目录或会话限制 |
| 会话 | **p2 主会话**（`mainConversation`），与网页端共用同一段历史 |
| 部署 | 先用临时进程验证 P0–P3，协议跑通后再切 systemd 常驻 |

## 微信作为团队成员

微信不是一条旁路，而是**团队里的一个成员**：它持有微信 Bot 通道，把收到的消息整理后转发给主会话。

**它是一个通道成员，不是一个有 agent 的成员。** 这一点决定了整个实现：

| 维度 | 有 agent 的团队成员（现有） | 微信 Bot 成员 |
|---|---|---|
| 有 `conversationId` | 有，能点开对话 | **没有**：不占对话，不跑模型 |
| 谁来"整理" | 它的 agent 判断 | **确定性代码**，规则固定、可单测 |
| 成本 | 每条消息一次模型调用 | **零 token** |
| 在 `Subagents` 注册表里 | 是 `Child` | **不是**：它不进注册表，侧栏靠 slot 渲染 |

**为什么规则化而不是让 AI 整理**：整理只是去噪、合并、截断这类机械动作，让模型做既慢又不可预测，
而且每收一条微信就烧一次 token。

### 消息流

```
微信 ──getUpdates──▶ 微信 Bot 成员
                        │
                        ├─ AI 整理（最便宜的模型，8s 超时，失败退原文）
                        │
                        └─ Chat.send ──▶ 主会话（main agent 处理）
                                          │
                        最终 assistant 文本 ◀┘
                        │
                        └─ sendMessage ──▶ 微信
```

### 长什么样

团队侧栏里多一行，位于现有成员之后：

```
    hr
    人事经理                                    空闲
    ops-manager
    经理 / 运维经理                             空闲
    …
    微信Bot
```

**不显示状态、不可点开**：它是通道，不是会"工作/空闲"的成员——显示状态只会误导。
它没有角色标签，点击没有任何效果。

### 实现落点

`TeamMembersPanel` 需要一个新的贡献点，微信插件往里放这一行：

```tsx
// plugins/subagents/TeamMembersPanel.tsx，在活跃成员列表之后
<Slot name="team-members-extra" />
```

```tsx
// plugins/wechat/web.tsx
self.contribute(Slots, { "team-members-extra": WechatBotRow });
```

这样 subagents 插件完全不需要知道微信的存在——用 p2 现有的 slot 机制，符合 "工具的 UI 归它的插件"。

## 非目标

- 群聊、图片/语音/文件等多媒体消息（先只做文本，媒体留 P5）。
- 多账号（官方支持多账号，这里只用一个）。
- 不接企业微信，不用非官方协议。
- 不做"微信发的消息单独开会话"（已确认走主会话）。

## 约束

- **p2 服务进程必须常驻**：`getUpdates` 是长轮询，进程一停就收不到消息。
- **只监听 127.0.0.1:8788**：登录是出站请求，不需要公网入口。
- **出网**：WSL 走系统代理 `127.0.0.1:7897`，Node 需 `NODE_USE_ENV_PROXY=1`。
- **协议是 beta**：官方注明客户端行为不等于服务端契约，字段可能变。
- **登录必须真机扫码**：自动化做不了，这是唯一需要人工的环节。

## 方案比较

| 方案 | 说明 | 取舍 |
|---|---|---|
| **A. p2 内置 `plugins/wechat`**（选中） | 按官方协议自己实现 | 自己实现登录/poll/发送，约 800–1200 行；不引入外部网关，架构最干净 |
| B. 跑 OpenClaw + 官方插件 | 官方维护，最省事 | 多一个常驻网关进程，p2 还要与它通信；两套会话模型要打通 |
| C. 用第三方 Python 客户端 | 起步最快 | 别人的代码不可控，和 p2 会话是两套，要单独跑进程 |

选 A：p2 的插件模型本来就是这么用的，协议公开且稳定，不需要再维护一个 OpenClaw 实例。

## 设计

### 插件结构

```
plugins/wechat/
├── contract.ts      Weixin 对象（serverHost，owner 变体）：登录态、账号、方法
├── protocol.ts      HTTP 协议客户端（纯函数，不碰 Chord，可单测）
├── server.ts        登录流程、getUpdates 长轮询、消息桥接
├── web.tsx          设置面板入口：扫码、状态、退出
└── messages.ts      中英文案
```

### 契约

```ts
export const Weixin = remote("p2.weixin", {
  hostAddress: serverHost,
  variants: {
    owner: {
      state: {
        status: oneOf(["signed-out", "waiting-scan", "scaned", "need-pin", "connected", "error"]),
        qr: opt(obj({ qrcode: str(), image: str() })),   // waiting-scan / need-pin
        account: opt(obj({ botId: str(), userId: str() })),
        error: opt(str()),
        lastMessageAt: opt(num()),
      },
      methods: {
        startLogin: method(undefined),
        submitPin: method(obj({ pin: str({ minLength: 4, maxLength: 8 }) })),
        logout: method(undefined),
      },
    },
  },
});
```

凭据存 `~/.pi/p2/wechat-account.json`（权限 0600，与 `owner-key`、`auth.json` 同级）。
内容是 `{ botToken, botId, userId, baseUrl }`，不写进 Chord 的 state，避免凭据在对象树里流转。
路径从 `Server.info.value.dataDir` 取，**不硬编码**——这套程序后面要整包迁到线上服务器。

### 整理规则

收到微信文本后，由**一个最便宜的模型**整理，再把结果转发给主会话。

| 项 | 决定 |
|---|---|
| 用哪个模型 | **本期默认"最便宜"**（`pickCheapest`，按 input/output 单价）；选型是 `CurateModelChoice`（`{provider, modelId}` 或 `"cheapest"`），**后期由人事经理配置**，本期不锁死 |
| 调用方式 | `resources.models.streamSimple(model, context)`（`plugins/models/resources.ts` 的 `Resources.models`） |
| 选不到模型时 | 跳过整理，原文直发 |
| 超时 | 8 秒；超时或调用失败就**退回原文直发**，绝不因整理失败而丢消息 |
| 输出 | 只取模型回复的文本，不解释、不追问 |

**整理做什么**（写进系统提示词）：

- 合并同一发送者连发的几条为一段连贯的话
- 去掉重复、语气词、错别字
- 保留所有信息、数字、专有名词
- 不改变意图，不补充没说的内容

**明确不做**：不解析命令、不加时间戳、不加"来自微信"标记——这是自己的助手，
消息就是自己说的，任何附加标记都会污染上下文。

**为什么用模型而不是固定规则**：中文微信消息经常是碎句连发、夹着错别字和语音转写噪音，
规则化处理要么丢信息、要么留下噪音；而整理任务很短（输入通常几十字），最便宜的模型每次成本可以忽略。

**兜底**：模型不可用（未登录 provider、超时、报错）时一律发原文。宁可少整理，不能丢消息。

### 登录流程

```
POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3
  body: { local_token_list: [] }
  → { qrcode, qrcode_img_content }

GET /ilink/bot/get_qrcode_status?qrcode=<urlencoded>
  长轮询 35s，按 status 分支：
    wait                              → 继续
    need_verifycode /
      confirmed_but_need_verifycode   → 转 need-pin，等 submitPin
    （拿到 pin 后）下一轮带 &verify_code=<pin>
    scaned                            → 转 scaned，丢弃暂存 pin
    scaned_but_redirect               → 换 redirect_host 继续
    confirmed                         → 存凭据，转 connected
    expired / verify_code_blocked     → 重新取码（计数 >3 停止）
```

`confirmed` 后调用 `notifyStart`。

**实现取舍**：官方允许 `bot_spam_business_data` 提前触发 PIN 校验，我们不带——只在服务端真的要求时进入
need-pin。这样正常路径少一步交互。

### 消息桥接

```
getUpdates(botToken, get_updates_buf) — 长轮询，不断循环
  ↓ 收到 WeixinMessage
  ↓ message_type === 1（用户）且 from_user_id === 自己（ilink_user_id）
  ↓ 取 item_list 里第一个 type === 1 的 text_item.text
  ↓ Chat.send({ text, requestId: `wx-${message_id}`, whenBusy: "followUp" })
  ↓ 等这一轮的 assistant 回复
  ↓ sendMessage({ to_user_id, context_token, item_list: [{ type: 1, text_item: { text } }] })
```

关键决定：

- **`whenBusy: "followUp"`**：agent 忙时微信消息排队，不打断正在跑的工作。
- **`requestId` 用微信 `message_id` 派生**：Chord 按 requestId 去重，网络重试不会重复触发。
- **主会话定位**：`mainConversation(durable, ctx)`（`src/runtime/main-conversation.ts`），
  这是 p2 自己定义"主对话"的方式，`/tree` 切分支后也指向当前主分支。
- **回复收集**：从发送时刻起监听 `Chat.view`，收集 `pi.assistant` 条目的文本，
  一轮结束（`busy` 转 false，或 `queued` 清空且无新条目）后合并成一条发出。
- **`context_token` 必须回传**：官方文档明确的回复要求。

### UI

设置面板（`SessionSheet` 的 `settings-list`）加一行 "微信"：
- 未登录：显示"连接微信"按钮 → 触发 `startLogin()` → 显示二维码
- 等待扫码：二维码 + "已扫码"提示 + PIN 输入框（需要时）
- 已连接：显示账号、最后消息时间、"退出登录"

二维码来源：`qrcode_img_content` 可能是 URL 也可能是内容。先按 URL 当图片渲染；
若它是 `data:` 以外的裸内容，用前端库渲染成二维码。

### 失败与恢复

| 情况 | 处理 |
|---|---|
| `getUpdates` 返回 `ret/errcode === -14` | 登录失效：暂停 1 小时，状态转 error 并提示重新扫码 |
| 网络错误 | 指数退避重试，上限 60s |
| p2 服务重启 | 从磁盘读凭据，直接 `getUpdates`，不重新扫码 |
| 发送失败 | 记录 error，不影响后续消息处理 |
| 上一次运行没结束又来新消息 | `whenBusy: followUp` 排队，不叠加运行 |

## 分阶段

| 阶段 | 内容 | 可验证的结果 |
|---|---|---|
| P0 | `protocol.ts` + 单测 | 请求构造与响应解析（不打真实网络） |
| P1 | 登录：二维码、轮询、PIN、存凭据 | UI 里能扫码登录成功，`wechat-account.json` 生成 |
| P2 | `getUpdates` loop，只记日志 | 手机发消息，服务端日志能看到 |
| P3 | 桥接：发进主会话、回复回微信 | 手机发"你好"，微信收到 agent 的回复 |
| P4 | 断线重连、`-14` 处理、notifyStart/Stop、错误提示 | 拔网线再插回能自己恢复 |

## 留给实现者决定

- 二维码渲染方式（浏览器库 vs 服务端 PNG）。
- 回复的合并粒度（一条 vs 分段流式回发）。
- 是否需要"微信里发 `/new` 开新会话"之类的命令（本期不做）。
- 消息去重的持久化位置（内存够，重启会重放最近的 `getUpdates`？需要实测）。

## 附录：协议要点

```
Base:      https://ilinkai.weixin.qq.com
Headers:   AuthorizationType: ilink_bot_token
           Authorization: Bearer <bot_token>
           iLink-App-Id: bot
           iLink-App-ClientVersion: <0x00MMNNPP>
           X-WECHAT-UIN: base64(random uint32)
Body:      { base_info: { channel_version, bot_agent }, ... }

getUpdates   POST /ilink/bot/getupdates     { get_updates_buf }
sendMessage  POST /ilink/bot/sendmessage    { msg: { to_user_id, context_token, item_list, message_type:2, message_state:2 } }
getConfig    POST /ilink/bot/getconfig      → typing ticket
sendTyping   POST /ilink/bot/sendtyping
notifyStart  POST /ilink/bot/msg/notifystart
notifyStop   POST /ilink/bot/msg/notifystop
```
