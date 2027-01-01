# Channel Gateway Architecture

Channel gateway 负责把平台消息转换成 Local AI Core 的统一 channel contract，并把 ACP bridge event 渲染回平台。当前内置平台为 Lark 和微信。

## 职责边界

| 模块 | 关键文件 | 职责 |
| --- | --- | --- |
| Lark gateway | `apps/daemon/src/channel/lark/local-core-lark-gateway.ts` | Lark 绑定、扫码注册、事件入口、卡片回传、文件发送。 |
| Weixin gateway | `apps/daemon/src/channel/weixin/local-core-weixin-gateway.ts` | 微信登录状态、长轮询入口、消息去重、分段回传、文件发送。 |
| Shared content | `apps/daemon/src/channel/shared/content.ts` | 将平台 inbound parts 封装成 thread message input。 |
| Shared file utils | `apps/daemon/src/channel/shared/file-utils.ts` | 统一准备 outbound 文件发送。 |
| Inbound attachment store | `apps/daemon/src/channel/shared/inbound-attachment-store.ts` | 接收平台 Source 提供的可读流，统一完成限额、安全命名、临时文件清理和原子落盘。 |
| Channel contracts | `packages/contracts/src/index.ts` | `ChannelInboundMessageContent`、`ChannelOutboundMessageInput`、`ChannelRoute` 等共享契约。 |

## Inbound 消息流程

Lark/Feishu 与微信分别负责平台 API、鉴权参数和解密流，公共 `InboundAttachmentStore` 只负责持久化。Lark/Feishu 普通文件默认落到工作区 `.agentdock/channel-uploads/lark/<instanceId>/`，再通过 `ChannelInboundContentPart.path` 交给 ACP。平台配置的 `downloads_dir` 可覆盖该目录；相对路径以工作区根目录为基准。图片通过 `data` 保留多模态 Base64 数据；当落盘位置对 Agent 可见时，还通过 `uri` 暴露本地或沙箱内路径。

```mermaid
flowchart TD
  Platform["Lark / 微信平台事件"] --> Gateway["ChannelRuntime.handleInboundMessage"]
  Gateway --> Normalize["归一化 displayText 和 contentParts"]
  Normalize --> Binding["查找或创建 platform_thread_bindings"]
  Binding --> Thread["复用或创建 Local Core thread"]
  Thread --> Routing["记录 sessionKey 到 channel route"]
  Routing --> Input["createChannelThreadMessageInput"]
  Input --> Router["WorkspaceRouter.sendThreadMessage"]
  Router --> Policy["Core agent-message policy + knowledge context"]
  Policy --> ACP["LocalCoreAcpBackend"]
```

## Outbound 回传流程

ACP runtime 的流式状态先转成 `DesktopBridgeEvent`，再由 channel gateway 按平台能力渲染。

```mermaid
flowchart TD
  ACP["ACP runtime update"] --> Bridge["DesktopBridgeEvent"]
  Bridge --> Bus["LocalCoreEventBus platform.bridge.updated"]
  Bus --> Gateway["Lark / 微信 gateway"]
  Gateway --> Route["通过 sessionKey 查 threadRouting"]
  Route --> State["合并 turn state"]
  State --> Render["渲染文本、卡片、权限按钮或文件"]
  Render --> Send["平台 API send / patch / upload"]
  Send --> Platform["Lark / 微信会话"]
```

## Outbound 文件与定时投递

```mermaid
flowchart LR
  Caller["Scheduler / CLI / ACP 工具 / UI"] --> Input["ChannelOutboundMessageInput"]
  Input --> Gateway["ChannelRuntime.sendOutboundMessage"]
  Gateway --> Prepare["prepareChannelFile"]
  Prepare --> Upload["平台上传 API"]
  Upload --> Send["发送文本或文件消息"]
  Send --> Result["ChannelOutboundMessageResult"]
```

定时任务有两种 channel 相关路径：

- Lark/微信定时任务执行期使用 `ChannelRuntime.registerScheduledThreadBridge`，把 scheduler 解析出的 delivery route 临时绑定到 ACP `sessionKey`。后续过程消息、工具进度、权限卡片和最终回答都复用 gateway 的 bridge 渲染、节流、patch 和发送逻辑。
- bridge 注册完成后，scheduler 会先通过 `status` bridge event 发送 `⏰ <任务描述>`，再启动 ACP 执行；gateway 应把这条消息当作普通过程状态处理。
- 文件、图片或显式 channel send 仍走 `ChannelOutboundMessageInput` / `sendOutboundMessage`。scheduler 不应绕过 gateway 直接调用平台 API。

side-thread 定时任务的按钮上下文必须使用本次执行 thread id，而不是原 `platform_thread_bindings` 里的默认 thread id。这样权限按钮和后续操作才会回到定时任务的执行线程。

## 平台差异

| 差异点 | Lark | 微信 |
| --- | --- | --- |
| 入口 | OpenAPI event 和 card action | 长轮询 updates |
| 权限交互 | 独立权限卡片，支持按钮回调时可更新卡片 | 文本分段回传，权限降级为可读文本上下文 |
| 回传形态 | 卡片 patch 和最终卡片 | 文本消息分段和发送预算控制 |
| 去重 | 依赖平台 message/context 与 thread routing | `processedInboundMessages` TTL 去重 |

## 变更规则

- 平台 payload 只在 gateway 内解析，core workflow 消费共享 channel contract。
- 发送文件、图片和显式 outbound 文本应走 `ChannelOutboundMessageInput`；定时任务过程回传应走 scheduled bridge session。不要让 scheduler 或 ACP 工具直接调用平台 API。
- `platform_thread_bindings` 是 channel thread 和 Local Core thread 的桥；新入口必须维护该绑定。
- 多实例平台必须保留 `route.instanceId`，避免 Lark/微信多 bot 或多账号串投。

### 飞书回复展示

每个 Lark/Feishu 实例的 `platforms[].options` 可独立设置 `show_thinking`（思考、计划）和 `show_tool_calls`（工具调用消息）。两个选项默认开启，兼容旧配置。可在工作区 Channels 的 Lark/Feishu 配置界面取消勾选，保存后无需重连机器人即可生效。关闭仅过滤发送给飞书的过程消息；正文、最终回复、授权确认及状态通知继续送达，Agent 的工具执行、会话历史和其他渠道不受影响。
