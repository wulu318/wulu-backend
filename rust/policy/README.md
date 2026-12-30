# Rust 公共套餐服务

## 配套原生会话

此分支的 Express 兼容服务对 POST /api/auth/login 增加可选 client=wulu-native-v1。校验沿用原限流与密码验证。返回 scope=native-chat-v1 和独立随机令牌，默认七天，数据库新表 native_sessions 仅保存摘要和用户、过期时间。仅放行 GET /api/models/available、POST /api/v1/chat/completions 和 POST /api/auth/logout。原生目录附带 accountId 以阻止跨账号历史串用。注销只撤销当前令牌。停用账号或修改密码时触发器清除该用户原生会话。已有 JWT 路径保持原协议。

先做在线备份及完整性检查。在临时库运行 node --test tests/native-session.test.js，覆盖模拟上游、范围限制、改密和多会话撤销。生产发布前需验证 HTTPS 网关、请求日志脱敏、真实账号与权限及撤销后的缓存行为。回滚至旧后台前先停新登录并撤销新增会话，以免未来再次升级时未过期的记录重新生效。旧版不识别该令牌，新增表可保留。未修改旧用户余额和旧会话令牌。

在后台根目录运行 `cargo build --locked --release --manifest-path rust/policy/Cargo.toml`，再运行 `rust/policy/target/release/wulu-policy <已初始化的数据库文件> 8191`。仅在本机 127.0.0.1 提供三个公开只读接口：

- `GET /api/plans`：按 `sort_order` 返回启用套餐的完整 `plans` 列，并在
  `features` / `modelAccess` 中返回与 Express 相同的 `JSON.parse` 结果。
  缺失或空字符串沿用 `{}` / `[]` 默认值；格式损坏返回 503 让 supervisor
  回退 Express 的真实错误响应。
- `GET /api/plans/policy`：从 `token_plan_policy` 和 `plans` 返回当前个人/固定/最高档策略。
- `GET /api/models/pricing-catalog`：只读 `system_config.MODEL_CATALOG`，按旧版规则重新校验和规范化；配置无效、含秘密字段、超限或为空时退回启用套餐的
  `model_access` 并标记 `degraded`。`wulu-server/*-YoudaoInner` 始终归因为
  “网易有道 · Youdao”，不接受管理员标签把它改成 WULU 官方来源。

端口 0 自动分配，首行输出地址。依赖已有的 `token_plan_policy`、`plans` 与
`system_config` 表中的 `MODEL_CATALOG` 项。数据库缺失或启动时无效
会退出，运行中读取失败返回 503。每次请求重新开始读事务。策略和目录响应带
`Cache-Control: no-store`；`GET /api/plans` 为保持 Express 兼容不额外添加该
缓存头。SQLite 本身可能使用 WAL 共享内存等辅助文件。

建议先使用 SQLite online backup 生成一致副本，校验 integrity_check 后执行旁路比对。此测试不需要生产数据。安装 Node 依赖后运行 `node rust/policy/check.cjs rust/policy/target/release/wulu-policy`，在 Windows 加 `.exe`。测试使用 Express 的实际初始化、策略切换与模型目录保存逻辑，并在公开套餐字段/排序/JSON 默认值、损坏套餐 JSON、配置目录、秘密字段拒绝、坏 JSON、缺失配置和套餐回退之间逐字段对照两边响应。两边共用一个临时库。

实测的 100 次顺序 loopback 配对请求（每轮同时请求套餐、策略与目录）在本机为
p50 0.80 ms、p95 1.17 ms；该数字只代表本机回环与临时合成库，不代表公网、
网关 TLS、并发或生产数据库性能。

不向公网直接监听。压测、连接限流和部署前审查仍待完成。若经网关试用，只转发上述公开 GET，剥离 Cookie、Authorization 和请求体，保留网关限流及超时。个人授权、模型可用性、扣量及管理写入仍由现有后台处理。公开摘要不能用作账号授权。未改线上路由或表结构，回滚时恢复原 Express 路由并停止此进程，无需还原个人余额。

## Express 受监督接入

Express 侧已有默认关闭的 supervisor 接入，代码位于
`src/services/rustPolicyRuntime.js`。未设置以下配置时行为与原 Express
完全相同：

```dotenv
WULU_RUST_POLICY_ENABLED=true
WULU_RUST_POLICY_BIN=./rust/policy/target/release/wulu-policy
WULU_RUST_POLICY_STARTUP_TIMEOUT_MS=5000
WULU_RUST_POLICY_REQUEST_TIMEOUT_MS=750
```

Windows 的二进制名称为 `wulu-policy.exe`。`WULU_RUST_POLICY_BIN` 在启动时
解析成文件路径并通过 `spawn(..., {shell:false})` 启动，不接受附加命令参数。
子进程只获得必要系统环境变量，不继承 JWT、数据库或第三方服务密钥。

- 仅将明确的 `GET /api/plans`、`GET /api/plans/policy` 与
  `GET /api/models/pricing-catalog` 转发给 Rust；不转发 Cookie、Authorization、
  查询参数或请求体。其他方法和路径始终由 Express 处理。
- Rust 启动时使用同一 SQLite 文件的只读连接并绑定随机 loopback 端口。
  supervisor 只接受首行严格的 `http://127.0.0.1:<port>` 地址。
- 启动失败、超时、进程退出、非法响应、连接错误或请求超时都会立即回退到
  下方未修改的 Express 路由。异常子进程会被销毁并按有界退避重启；503 仍
  先由 Express 再读一次同一数据库，不把一次数据库错误误判为进程崩溃。
- 响应必须同时满足 200、JSON、有效 JSON 且不超过 512 KiB；策略与目录还
  必须带 `Cache-Control: no-store`，公开套餐列表则保持 Express 一样不添加
  缓存头。只复制状态、固定内容类型、对应缓存策略与原始 JSON body，不透传
  Rust 或子进程的其他头。
- `SIGTERM`/`SIGINT` 会停止重启定时器并结束受监督子进程。日志只包含稳定
  失败代码，不打印子进程输出、路径、请求头或环境变量。

启用方式：先备份并构建 `wulu-policy`，设置环境变量后重启 Express。回滚只需
将 `WULU_RUST_POLICY_ENABLED=false` 并重启；不需要修改数据库、清理用户数据
或切换线上路由。`tests/rust-policy-runtime.test.js` 用合成进程覆盖禁用、固定
GET、写方法回退、超时、坏响应、崩溃重启和不泄漏输出；设置
`WULU_RUST_POLICY_TEST_BIN` 后还会启动真实 Rust 二进制和临时 SQLite 验证
公开套餐、策略实时切换与模型目录。该受监督入口尚不等于生产并发、进程
守护器或跨机高可用验收。
