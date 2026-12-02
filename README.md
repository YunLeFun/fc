# 红白机 FC

[![CI](https://github.com/YunLeFun/fc/actions/workflows/ci.yml/badge.svg)](https://github.com/YunLeFun/fc/actions/workflows/ci.yml)

> 线上地址: <https://fc.yunle.fun>
> 兼容域名: <https://fc.elpsy.cn>
> 开发版预览: <https://fc.yunyoujun.cn>

使用 Vue 3 + Vite + TypeScript 重构的在线 FC/NES 模拟器，重构自 [dafeiyu/jsnes](https://gitee.com/feiyu22/jsnes)。

ROM 基于 [JSNES](https://github.com/bfirsh/jsnes) 运行。

![FC 红白机预览](./public/preview.png)

## 技术栈

- Vue 3（`<script setup>` + 组合式 API）
- Vite + TypeScript
- Vitest + @vue/test-utils（单元 / 组件测试）
- ESLint（[@antfu/eslint-config](https://github.com/antfu/eslint-config)）

## Usage

```bash
# 安装依赖
pnpm i

# 启动开发服务器 http://localhost:5173
pnpm dev

# 构建生产产物
pnpm build

# 运行测试
pnpm test

# 代码检查 / 自动修复
pnpm lint
pnpm lint:fix
```

### 按键

默认使用标准预设：

| 游戏按键 | 玩家 1（键盘）                     | 玩家 2（键盘） |
| -------- | ---------------------------------- | ------------- |
| 上下左右 | 方向键或 <kbd>W</kbd>/<kbd>A</kbd>/<kbd>S</kbd>/<kbd>D</kbd> | I / K / J / L |
| A        | <kbd>X</kbd>                       | <kbd>H</kbd>  |
| B        | <kbd>Z</kbd>                       | <kbd>G</kbd>  |
| SELECT   | <kbd>Space</kbd>                   | <kbd>T</kbd>  |
| START    | <kbd>Enter</kbd>                   | <kbd>Y</kbd>  |

玩家 1 可在工具栏的“操作帮助”中切换为经典预设：方向键移动，<kbd>A</kbd>/<kbd>Q</kbd> 为 A，<kbd>S</kbd>/<kbd>O</kbd> 为 B。选择会保存在当前浏览器并立即生效；玩家 2 键位不受影响。

移动端可直接触摸手柄按键，并支持 TURBO 连发键。

## Features

- **拟真红白机外观**：黑色立体十字键、红色 A/B、橙色 TURBO 连发键、立体 SELECT/START、电源指示灯、机身螺丝、扬声器格栅
- **CRT 屏幕**：扫描线、玻璃高光、像素级（`pixelated`）渲染、开机点亮动画
- **AudioWorklet 音频**：在独立线程输出，避免占用主线程导致卡顿
- **实用功能**：全屏、静音、重置、游戏存档 / 读档（按 ROM 区分，存于本地）
- **双人对战**：支持玩家 1 / 玩家 2 键盘，玩家 1 可切换标准 / 经典键位预设
- 像素字体（Press Start 2P）、跟随系统的暗色模式（`prefers-color-scheme`）
- PC + 移动端响应式布局与触摸优化
- 无障碍：键盘焦点可见、`aria-label` 标签、尊重 `prefers-reduced-motion`
- **PWA**：可添加到主屏幕、离线可安装，缓存玩过的游戏离线重玩
- **云乐坊账号**：接入 [`@yunlefun/sso`](https://www.npmjs.com/package/@yunlefun/sso) 跨站登录，会员可云端同步游戏存档（跨设备）
- 全部组件采用 Vue 3 `<script setup>`

## 云乐坊账号接入

前端由 EdgeOne Makers（原 EdgeOne Pages）连接 Git 仓库构建并静态托管。登录使用 [`@yunlefun/sso`](https://www.npmjs.com/package/@yunlefun/sso) v3 顶层 Redirect + PKCE；CloudBase Auth 只在授权回跳时以 `persistence: 'none'` 临时加载，长期登录态由同源 `/api` 的 HttpOnly Cookie 管理。

同仓库的 EdgeOne Node.js Cloud Function 在游客没有 FC Cookie 和 Authorization 时直接回答同源 `GET /api/session`。其余 API 请求代理到 CloudBase HTTP Function。选用 Node.js 运行时是因为云存档请求体可达约 1.5 MB，超过 Edge Function 的 1 MB 上限。广州会话服务验证原 Cookie、续期并执行注销；BFF 核验会员资格和 CSRF，广州存档服务在 PostgreSQL 事务中校验归属和配额。普通访问不会加载 CloudBase 浏览器 SDK。

广州预发支持自托管登录。给前端构建设置 `VITE_FC_LOGIN_MODE=oidc`，给对应的 BFF 设置 `FC_LOGIN_MODE=oidc` 和精确的 HTTPS `FC_OIDC_ISSUER`（含 `/api/auth`）。两个域名各自使用一个公开客户端，回调路径均为 `/`。浏览器在本标签页保管 PKCE verifier 并校验 state。BFF 兑换一次性授权码，校验签名、受众、客户端、nonce 与旧 UID，再签发原有的 FC 会话 Cookie。自托管构建不包含旧浏览器认证 SDK。两端默认采用生产现行的旧 SSO；回切时同步恢复两端配置并重新发布前端。[签发器登记及切换条件](https://github.com/YunLeFun/api/blob/main/docs/auth.md#fc-游戏机登录)

前端可用环境变量：

| 环境变量 | 说明 | 默认 |
| --- | --- | --- |
| `VITE_CLOUDBASE_ENV` | CloudBase 环境 ID | `yunlefun-8g7ybcxc7345c490` |
| `VITE_CLOUDBASE_KEY` | publishable key（可选） | 空 |
| `VITE_YLF_SSO_CLIENT_ID` | SSO Client Registry 标识 | `fc-web` |
| `VITE_FC_LOGIN_MODE` | `oidc` 构建使用自托管签发器的登录页 | `legacy` |
| `VITE_FC_API_BASE` | 同源 BFF 路径 | `/api` |
| `VITE_FC_MAX_SAVES` | 云存档总数上限 | `20` |

CloudBase Function 运行时配置：

| 环境变量 | 说明 | 默认 |
| --- | --- | --- |
| `CLOUDBASE_ENV_ID` | 身份双证明校验使用的环境 ID | `yunlefun-8g7ybcxc7345c490` |
| `FC_ALLOWED_ORIGINS` | Cookie 接口允许的精确 Origin（逗号分隔） | `https://fc.yunle.fun,https://fc.elpsy.cn` |
| `FC_MAX_CLOUD_SAVES` | 服务端强制的每用户存档上限 | `20` |
| `FC_SAVE_BACKEND` | 生产使用 `postgres`，维护时使用 `paused` | 暂停存档 |
| `FC_SAVES_URL` / `FC_SAVES_TOKEN` | 广州存档服务的 HTTPS 地址与专用凭据 | 由运维配置 |
| `FC_SESSION_CSRF_SECRET` | session-bound CSRF 密钥，至少 32 字符 | 无，必须通过函数环境 Secret 注入 |

部署资源要求：

- SSO Client Registry 注册 `fc-web`，精确绑定 `https://fc.yunle.fun/` 与 `https://fc.elpsy.cn/`。
- `ylf_app_sessions` 是服务端专用的旧会话集合。广州会话服务和存档服务分别使用专用凭据，按原 UID 处理请求。旧库保留交接时的恢复基线。[FC 会话与定时清理](services/fc-sessions/README.md)
- `fc-api` 使用 CloudBase `Nodejs20.19` HTTP Function，`scf_bootstrap` 监听端口 `9000`。
- EdgeOne Makers 连接本 Git 仓库，按 `edgeone.json` 使用 Node.js 22、pnpm 10 构建 `dist`。
- 游客打开游戏时，同源 `GET /api/session` 直接返回未登录状态，响应设置 `Cache-Control: no-store`。请求带有 FC 会话 Cookie 或 Authorization 时交给会话服务验证、续期或清除。
- 同源入口 `cloud-functions/api/[[default]].js` 将登录、会员、存档和 `/api/health` 等其他请求转发到 `https://api.yunle.fun/fc-api`。可通过 EdgeOne 环境变量 `FC_API_UPSTREAM_URL` 指定上游。
- EdgeOne 预览域名只验证静态资源、Functions 构建和 `/api/health`；SSO 回跳与 unsafe API 强制精确生产 Origin，因此完整登录/云存档验证应在上游就绪后切换 `fc.yunle.fun` 与 `fc.elpsy.cn`，并保留 DNS 回滚方案。

本地构建 CloudBase Function 部署目录：

```bash
pnpm build:function
```

完整联调由 EdgeOne CLI 同时启动 Vite 与 Functions（CLI 会读取现有的 `pnpm dev`，不要把 `edgeone makers dev` 配置成项目的 `dev` 命令）：

```bash
PAGES_SOURCE=skills edgeone pages dev
```

新版 CLI 也可使用等价的 `edgeone makers dev` 命令。

## PWA 开关

PWA 默认开启。如需关闭，在构建环境中设置 `VITE_PWA_ENABLED=false`。关闭构建仍会发布一个自注销 Service Worker，用于解除旧版本的控制并清理已有缓存：

```bash
VITE_PWA_ENABLED=false pnpm build
```

## Todo

- [ ] 手柄按键自定义
- [ ] 更多游戏 ROM

FC 云存档、配额和会话的 PostgreSQL 影子导入、对账与切换条件见[迁移手册](scripts/migration/fc-data/README.md)。
