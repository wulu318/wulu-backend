# Rust 公共套餐服务

## 配套原生会话

此分支的 Express 兼容服务对 POST /api/auth/login 增加可选 client=wulu-native-v1。校验沿用原限流与密码验证。返回 scope=native-chat-v1 和独立随机令牌，默认七天，数据库新表 native_sessions 仅保存摘要和用户、过期时间。仅放行 GET /api/models/available、POST /api/v1/chat/completions 和 POST /api/auth/logout。原生目录附带 accountId 以阻止跨账号历史串用。注销只撤销当前令牌。停用账号或修改密码时触发器清除该用户原生会话。已有 JWT 路径保持原协议。

先做在线备份及完整性检查。在临时库运行 node --test tests/native-session.test.js，覆盖模拟上游、范围限制、改密和多会话撤销。生产发布前需验证 HTTPS 网关、请求日志脱敏、真实账号与权限及撤销后的缓存行为。回滚至旧后台前先停新登录并撤销新增会话，以免未来再次升级时未过期的记录重新生效。旧版不识别该令牌，新增表可保留。未修改旧用户余额和旧会话令牌。

在后台根目录运行 `cargo build --locked --release --manifest-path rust/policy/Cargo.toml`，再运行 `rust/policy/target/release/wulu-policy <已初始化的数据库文件> 8191`。仅在本机 127.0.0.1 提供 GET /api/plans/policy。端口 0 自动分配，首行输出地址。依赖已有的 token_plan_policy 和 plans。数据库缺失或启动时无效会退出，运行中读取失败返回 503。每次请求重新开始读事务，无缓存。SQLite 本身可能使用 WAL 共享内存等辅助文件。

建议先使用 SQLite online backup 生成一致副本，校验 integrity_check 后执行旁路比对。此测试不需要生产数据。安装 Node 依赖后运行 `node rust/policy/check.cjs rust/policy/target/release/wulu-policy`，在 Windows 加 .exe。使用 Express 的实际初始化和管理逻辑切换策略。两边共用一个临时库。

不向公网直接监听。压测、连接限流和部署前审查仍待完成。若经网关试用，只转发上述公开 GET，剥离 Cookie、Authorization 和请求体，保留网关限流及超时。个人授权、模型可用性、扣量及管理写入仍由现有后台处理。公开摘要不能用作账号授权。未改线上路由或表结构，回滚时恢复原 Express 路由并停止此进程，无需还原个人余额。
