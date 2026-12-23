# 伍陆 Token Plan 在线控制

功能分支使用现有 Express 路由作为客户端兼容层。后台登录 /admin.html，打开 Token Plan。
/ 是公开主页，/portal/#/pricing 展示在线权益。暂不接收付款，原付费订阅接口仍返回 503。
示例 nginx.conf 原来只转发 API，其余路径 404。部署前须确认实际静态站点和访问控制，尤其要保留管理入口限制。此变更不自动修改线上反向代理或部署。

| 模式 | 规则 |
|---|---|
| highest | 首次升级默认。有效套餐按 sort_order、quota_monthly 降序，然后按 id 升序。种子库为 Max |
| fixed | 所有有效账号使用选定套餐。目标停用时不授予模型或余额，管理员仍可重新启用 |
| personal | 关闭覆盖，恢复原个人订阅和余额路径 |

GET /api/plans/policy 无需登录，仅返回开放模式、版本、当前公共方案摘要和 paymentConfigured=false。
管理员用 GET /api/admin/token-plan 读取版本，PUT 同一路径提交 mode、revision 和 fixed 所需的 planId。
版本冲突返回 409。管理员列表 /api/admin/plans 包括已停用方案。
每次登录、读取个人信息、模型目录、模型代理请求、未来消息限额与媒体额度检查都从 SQLite 解析权益。
客户端必须登录并请求 /api/models/available。公开目录和前端状态不能授权模型请求。
全员模式 model_access 的空数组拒绝所有模型，显式星号表示开放所有模型。个人模式沿用历史空列表规则。
模型清单只代表后台配置，实际上游服务、凭据和账号可用性还需单独验证。

覆盖额度按用户、UTC 自然月单独累积。切换套餐只换上限，不重置本月用量。正在执行中的请求按开始时的额度来源结算。
这是使用量上限而非货币扣款。并发预检可能同时放行，最终扣减会封顶，不能用作严格的上游费用上限。
旧订阅依旧可能自然到期。赠送积分活动保持原有个人账户入账规则，覆盖期间不叠加。启用高档前请核对上游成本及限流。

升级前停写或用 SQLite 在线备份复制整个数据库，验证 integrity_check、foreign_key_check、原用户和订阅余额。
启动时增建 token_plan_policy、token_plan_usage、token_plan_changes 三表，保留个人 plan_id 和余额。
在备份副本运行 node --test tests/*.test.js，并抽样核对旧账号和新账号。测试只用临时库。
回退优先切到 personal，再停止新流量、等待在途请求结算并切回旧服务和静态文件。旧版本可忽略新增表。
不要删除用量和审计表或把旧快照直接覆盖新写入。线上未执行升级。
