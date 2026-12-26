# 自有 9470 主通道：五类入口与逐尝试账本的离线候选实现

主回答、搜索扩词、记忆提取、四大科研技能和反馈评估五类入口已接入主备路由与逐物理尝试计量，默认开关仍为 `off`。本产物只在本地完成离线验证，未部署、未读取真实 Key、未调用真实模型，也未完成隔离沙箱的实网验活。

## 默认关闭的独立配置

| 配置 | 约束 |
| --- | --- |
| `WORKBENCH_GENNOVA_9470_MODE` | 默认 `off`；唯一开启值 `primary`；其他值启动校验失败 |
| `WORKBENCH_GENNOVA_9470_API_KEY_FILE` | 开启时必填，部署预定 `/root/workbench/config/gennova-9470.key` |

off 模式不读取 Key 文件、不创建主客户端、不解析 9470 域名。开启时使用已有的锚定私密读取器，严格 `0600`、普通文件、单 hardlink、不跟随任何路径组件 symlink；密钥只接受有界 ASCII 可打印字符和可选的一行结尾，包装成不显示值的 `SecretValue`。本阶段测试只用测试临时目录创建的合成 Key。

不能用 OPENCODE_GO_API_KEY 或 WORKBENCH_ANSWER_LLM_API_KEY 补齐自有 Key。自有凭据带专用 provider 身份，客户端拒绝交叉的 URL/model/provider。逻辑 OpenCode 配置完全保留，Kimi、GLM 和 SystemOne 不替换。

固定 provider 为 `gennova-9470`，模型为 `DeepSeek-V4.1-Flash-1214-W8A8`，地址为 `https://coder-9470.sage.org.ai/gennova-token/v1`。隐私策略为 `owner_approved_self_hosted_store_false`，计价版本为 `gennova-9470-zero-cash-v1`；这不是第三方 ZDR 认证，也不是 Go 账单。

## 已接线范围与调用协议

`app.py` 为五类入口装配独立配置和计量依赖。`primary` 仅替换逻辑配置严格匹配 OpenCode Go + `deepseek-v4.1-flash` 的请求；Kimi、GLM 和 DecisionRAG/SystemOne 保持各自原路。`off` 返回原客户端，保留既有 factory 注入行为。

科研技能先恢复 `frozen_spec`，再按冻结的输出预算选路；大于 8192（包括默认 12288）直接发给 OpenCode，不创建 9470 主请求、不暗降上限。主备占用既有两次物理尝试上限，不与 verification 的旧 TCP 重试叠加。记忆提取两次尝试共用总计最多 6 秒的截止时间，取消、过期、来源删除或撤销后不再切备。反馈保留逻辑 `request_key` 幂等与逐尝试 `feedback-ai:<digest>:1/2` 钱包标识。

- `Gennova9470Settings.from_env()`：独立配置；不要覆盖逻辑 answer_llm。
- `choose_route(settings, base_url=..., model=..., max_output_tokens=..., input_tokens=...)`：严格匹配 OpenCode Flash；超过 8192 输出或 131072 总上下文时返回封闭 skip 原因，原预算不截断。科研技能要在恢复 frozen stage 后调用，不能只依据全局默认值。
- `route_client()`：关闭、不匹配或超输出预算时返回原客户端对象；开启分支由调用方 factory 构建**带计量的适配器**。它不是可以绕过 hooks 直接切换供应商的客户端包装。
- `Gennova9470Client.stream()`：单次 Responses 请求，必传 `store=false`，完整显式历史，无服务端历史 ID、Cookie、Go session header、采样/JSON 强制字段或隐式重试。JSON 模式仅补提示词，调用者仍须本地严格 Schema 校验。
- `metered_flash_stream()`：固定两次物理尝试上限、同一绝对 deadline；强制核对 `client.provider_identity` 的 provider/model/canonical_id/price_version 元组。现有 OpenCode 适配器继续使用原 Go 回执校验，不叠加重试。

`ProviderChunk` 含 `text`、`receipt`、`done`；文本不参与 repr。只有正常 `response.completed` 且使用量严格合法时给 `ProviderReceipt`，自有策略现金成本为 0。缺少用量、流中断、格式错误或超限均保留 unknown，不用默认 0 补齐缺失用量。

调用者必须实现所有异步 `MeteringHooks`，且在 durable prepare/send barrier 中保证逻辑 ID+物理序号的幂等性：

| 回调 | 必须完成的工作 |
| --- | --- |
| `prepare(attempt)` | 冻结真实 provider 身份并预留预算，返回自己的 durable handle；失败则不发送 |
| `send_barrier(attempt, handle)` | 每次重新检查权限、撤销、来源、绝对时限、预算与付费前持久化屏障 |
| `settle(attempt, handle, receipt)` | 按真实回执结算当前物理行；不要用自有零现金策略处理 Go |
| `record_provably_unsent(...)` | 仅处理可信前置未发送；不要释放别的物理行 |
| `record_confirmed_rejection(...)` | 记录“已发出但明确未开始生成”的机器拒绝证据，不冒充 TCP 未发送 |
| `record_unknown(...)` | 保留 sent_unknown 和原 held；CF 窄特例也必须走此回调 |

主流关闭后才记录结果或切备；确定回执结算与异常收尾不因为原网络 deadline 或首次取消被遗弃。现有账本和站点钱包已逐次连接上述 hooks；消费过的逻辑 ID 不能仅通过重新构建生成器再发请求，每次发送前仍须重新准入。9470 completed 使用真实 token 和独立零现金策略；OpenCode 继续按原钱包预留和 Go 回执结算。

以下仅能启动一次备选：确证的前置未发送、严格机器拒绝，以及受限 CF 错误页特例。通用 ProxyError 字符串、任意 429/5xx、未显示字符、缺 usage、ReadTimeout、已进入 SSE 均不是切备许可。

机器拒绝首版仅接受精确 `{"error":{"code":"..."}}` 结构：429 concurrency_limit、401 invalid_api_key、403 access_denied、404 model_not_found。附带任意正文/usage/未知字段的包不接受；没有经只读/合成 fixture 冻结的新生产格式时保持 unknown，不能为了切备放宽匹配。

CF 首版仅接受明确状态集合、精确 server/content-type、有界完整 HTML、固定结构与已审核英文文本子集，并在有限 HTML/percent/JSON 字符反转义后检查混入。每个属性值都须符合按标签/用途封闭的模板，meta 和静态样式链接校验完整属性组合。带脚本、注释、未知属性、未知/本地化模板或任何疑义均 unknown。

严格 CF 特例仅允许本次同一逻辑调用立即切备一次；9470 主物理行仍为 `sent_unknown`，原钱包 held 不变，即使 OpenCode 备选成功也不能释放主预留，`settle_turn_if_reconciled()` 继续返回 `pending`，须另行对账。一般 unknown、首个 SSE、缺 usage 和流中断均零补发。

进程内所有客户端共享两个线程安全许可；网关再对跨进程工作台调用限制为两条目的隧道。许可在响应/隧道关闭后才释放，取消等待响应头和取消关闭过程均覆盖测试。

## 候选网关补丁（没有应用生产）

基线 `/root/workbench/scripts/workbench_egress_gateway.py` SHA-256：

`9e281cedc8605abc778949cb7a7bdc49b9a3a6f0ff2f5af55bb43f4002c605ad`

`test_egress_contract.py` 内嵌该非秘密只读脚本副本，先校验原字节 SHA，再在临时目录 `git apply --check`、应用补丁、逆向校验，执行后的对象只接本地假连接。无需 SSH、凭据或依赖安装。

- `egress-gateway.patch` 只新增默认关闭的 `--enable-gennova-9470-egress`。
- 开启仅额外允许 `coder-9470.sage.org.ai:443`，经过原 `pinned_authority()` 的公网/混合 DNS 校验，按 IPv4/IPv6 数字 IP 直连，显式 `AI_NUMERICHOST`，不再解析一次域名。
- 该分支两条隧道上限；第三条至多等待 250ms，随后返回无正文 429。关闭收尾通过 `asyncio.shield` 保护首次取消。正常关闭超时/异常后强制 transport abort 并再次等待 `wait_closed()` 确认；目的端和客户端均确认关闭后才归还许可。abort 不可用、失败或仍无法确认关闭时保持名额被占用，不能将超时视为关闭完成。
- GitHub/OpenCode 原路继续经宿主 18080；原 `--allow` 基础列表校验不放宽。没有 nftables、rootfs、bridge、NO_PROXY 或全局代理改动。
- `supervisord.patch` 是仅追加新 gateway flag 的候选配置差异。实际应用前须单独部署授权并核对现场上下文；本提交不执行应用。

应用侧仍显式使用 `http://127.0.0.1:18081`，目标“直连”发生在宿主受限网关；不是授予隔离 API 公网能力。未来 Key 文件只放既有只读挂载的 config 目录，600/workbenchapi 所有，不增加宿主目录挂载，不输出值。

## 离线验收

使用既有 venv，不安装依赖；pytest 关闭 cacheprovider，ruff 使用 --no-cache：

```sh
# 仓库根目录；所有模型请求均为 MockTransport，目的连接均为本地测试替身。
PYTHONDONTWRITEBYTECODE=1 /tmp/personal-agent-ux-fix-oA26pf/venv/bin/python -B -m pytest \
  -c server/pyproject.toml -p no:cacheprovider \
  server/tests/test_gennova_9470_transport.py server/tests/test_gennova_9470_routes.py \
  server/tests/test_gennova_9470_accounting.py deploy/gennova9470/test_egress_contract.py
```

本地冻结后须独立增量审计，再由后续阶段执行 Ubuntu CI、组合集成和单独授权的受控部署。现有 CI 不自动包含 deploy 下的离线网关测试，须显式执行；macOS 离线通过也不代表 Linux inotify 集成或真实授权/撤销已验收。生产脚本指纹、文件所有权、沙箱只读挂载、单域名出口和最小实网调用仍待部署棒核验。此处不应用任何候选补丁，不推送或提 PR。
