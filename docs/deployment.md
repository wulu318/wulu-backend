# 部署后端

仓库已提供 GitHub Actions 部署入口。首次使用时，在 GitHub 仓库 `Settings → Secrets and variables → Actions` 添加：

- `WULU_DEPLOY_HOST`：服务器 IP 或域名
- `WULU_DEPLOY_SSH_KEY`：可登录服务器的私钥，服务器对应公钥放在目标用户的 `~/.ssh/authorized_keys`
- `WULU_DEPLOY_PORT`：可选，默认 `22`
- `WULU_DEPLOY_USER`：可选，默认 `root`
- `WULU_HEALTH_URL`：可选，默认 `https://ai.005656.xyz/api/health`

配置后，可在 `Actions → Deploy WULU backend → Run workflow` 手动发布；推送到 `main` 也会自动发布。服务器端部署脚本会保留 `.env`、数据库和运行时资源，并在重启后检查 `/api/health`。

## 可选 Rust policy 进程

默认使用现有 Express 路由。需要试用 Rust 只读策略/模型目录服务时，先按
`rust/policy/README.md` 构建并校验二进制，再在 `.env` 中显式设置
`WULU_RUST_POLICY_ENABLED=true` 与 `WULU_RUST_POLICY_BIN`。Express 会监督
loopback 子进程，只代理公开套餐列表、策略与模型目录三个固定 GET，任何启动
或请求故障都会安全回退到原 Express 实现。停用该项只需设回 `false` 并重启，不修改 SQLite 或线上
路由。该开关默认关闭，CI 矩阵配置不能替代部署机真实进程与并发验收。
