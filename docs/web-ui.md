# WULU 网页界面系统

后台网页由三块静态前端组成，均可由现有 Express 服务直接托管，不依赖前端
构建步骤、远程字体或第三方图标 CDN。

| 区域 | 入口 | 视觉语言 | 主要职责 |
| --- | --- | --- | --- |
| 官网首页 | `/`、`public/index.html`、`wulu.css`、`home.js` | 石墨黑、深钴蓝与少量暖色状态，编辑式大标题 | 产品说明、四类任务示例、控制边界、实时 Token Plan、客户端下载 |
| 账号门户 | `/portal/`、`portal/index.html`、`portal/plan.js` | 统一深钴蓝账号与工作界面 | 登录、注册、个人额度、改密、可用模型、套餐查看 |
| 管理后台 | `/admin.html`、`console.css` | 深钴蓝应用壳、分组导航、高密度数据表、状态胶囊 | 总览、用户、Token Plan、模型来源、订阅、插件、套件、版本、系统设置 |

三个区域最后都加载 `public/web-ui.css`，统一表面、边框、焦点与响应式规则。

## 设计令牌

账号中心和管理后台使用 `console.css` 中的语义变量：

- 背景 `#080B11`，卡片表面 `#101723` / `#151F30`，边框使用低透明度冷灰。
- 强调色 `#4F8CFF`；带白色文字的主按钮使用 `#2B64E8` → `#2152BD`
  深钴蓝渐变（两段对白色均超过 5:1），焦点环 `#9BC0FF`。
- 正文 `#F3F6FC`，次级文字 `#9AA9BF`；正文与背景保持 4.5:1 以上对比。
- 成功、警示、危险、信息分别使用绿、琥珀、玫红、蓝，并始终配合文字或
  形状，不只靠颜色传递状态。

共享主题使用 `#070B12` 背景、`#111A2A` 表面、`#79ADFF` 强调色、
`#F4F7FC` 主文字与 `#C8D3E4` 正文。账号门户与后台使用更深的主按钮
`#2F6DF0`，公开首页保留更强的信号轨道视觉，但不再保留旧的荧绿/金色混搭。

## 交互与可访问性

- 首页、门户、后台均提供跳到主要内容的链接。
- 门户使用 `main` 作为应用挂载点；后台使用 `nav`、`main` 和带 `href`
  的侧栏链接，保证键盘可达。
- 所有可交互控件保留 `:focus-visible` 高对比轮廓，表单使用可见 `label`。
- 后台弹窗声明 `role="dialog"` 与 `aria-modal="true"`：打开时聚焦第一个
  控件，Tab/Shift+Tab 在弹窗内循环，Esc 关闭，关闭后把焦点还给触发按钮。
- Toast 使用 `role="status"`；错误 Toast 使用 `role="alert"`。
- 移动端管理导航变为可横向滚动的粘性标签条；320、390、768、1024、1440 px
  均验证无页面级横向溢出。
- `prefers-reduced-motion` 下关闭装饰动画和过渡；`forced-colors` 下保留
  系统控件边框。
- 主按钮和主要表单控件最小高度 44–46 px；移动端数据表操作按钮提升到
  42 px，并与 8 px 间距节奏对齐。

## 功能约束

- 首页与门户从 `/api/plans/policy` 实时读取在线策略，不把当前套餐写死在
  页面。后台管理员修改全员最高档、固定套餐或个人套餐后，下一次请求生效。
- “伍陆 Token Plan”只表示访问权益；模型来源单独展示。以 `-YoudaoInner`
  结尾的服务端别名固定显示“网易有道 · Youdao”，不能被后台来源标签改写。
- 后台目录不能保存密钥、令牌或请求地址，页面只返回非敏感目录字段。
- 订阅收费尚未启用。公开页展示当前权益，不展示虚假的付款按钮或外部收银台。

## 验证

后端自动化：

```powershell
cd work/wulu-backend
npm test
```

此前真实浏览器基线使用隔离临时 SQLite 和无头 Edge，覆盖首页例子切换与复制、
Token Plan 展开、管理员登录、模型来源纠偏、策略热更新、弹窗与移动视口。
当前实际截图位于工作区 `outputs/`：

- `WULU-backend-home-desktop.png`
- `WULU-backend-home-mobile.png`
- `WULU-backend-portal-desktop.png`
- `WULU-backend-portal-mobile.png`
- `WULU-backend-portal-login-desktop.png`
- `WULU-backend-portal-login-mobile.png`
- `WULU-backend-admin-desktop.png`
- `WULU-backend-admin-mobile.png`
- `WULU-backend-admin-login-desktop.png`

这些截图和自动化不等同于完整 WCAG 审计、读屏实测或真实付费流程验收。
统一钴蓝主题完成后，已再次用真实 Edge 无头浏览器验证并覆盖上述截图：
首页任务切换/复制、Token Plan 展开、管理员登录、最高档切换、Youdao 来源
显示、320/390/768/1024/1440 px 无页面级横向溢出，浏览器错误与控制台错误
均为 0。机器可读结果位于 `outputs/WULU-backend-visuals.json`。
