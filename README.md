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
- **云乐坊账号**：接入统一 OIDC（`https://auth.yunle.fun`）授权登录，会员可云端同步游戏存档（跨设备）
- 全部组件采用 Vue 3 `<script setup>`

## 云乐坊账号接入

前端由 EdgeOne Makers（原 EdgeOne Pages）连接 Git 仓库构建并静态托管。登录使用顶层 OIDC Redirect + PKCE（`https://auth.yunle.fun`），长期登录态由同源 `/api` 代理至广州自建 BFF（`https://api.yunle.fun/fc-api`）签发 HttpOnly Cookie 管理；广州存档与会话服务在 PostgreSQL 事务中校验归属、会员资格与配额。

前端可用环境变量：

| 环境变量 | 说明 | 默认 |
| --- | --- | --- |
| `VITE_FC_API_BASE` | 同源 BFF 路径 | `/api` |
| `VITE_FC_MAX_SAVES` | 云存档总数上限 | `20` |

自建 BFF 运行时配置（`services/fc-bff`）：

| 环境变量 | 说明 | 默认 |
| --- | --- | --- |
| `FC_BFF_ROUTES` | 路由模式（`all` 或 `logout-and-delete`） | `all` |
| `FC_OIDC_ISSUER` | OIDC 签发器地址 | `https://auth.yunle.fun/api/auth` |
| `FC_ALLOWED_ORIGINS` | Cookie 接口允许的精确 Origin（逗号分隔） | `https://fc.yunle.fun,https://fc.elpsy.cn` |
| `FC_MAX_CLOUD_SAVES` | 服务端强制的每用户存档上限 | `20` |
| `FC_SESSION_CSRF_SECRET` | session-bound CSRF 密钥，至少 32 字符 | 无，必须注入 |

部署架构说明：

- 统一 OIDC 在 `auth.yunle.fun` 注册 `fc-web` 客户端（支持 `https://fc.yunle.fun/` 与 `https://fc.elpsy.cn/`）。
- 自建 BFF 与 PostgreSQL（`services/fc-bff`、`services/fc-sessions`、`services/fc-saves`）部署在广州服务器并通过 `https://api.yunle.fun/fc-api` 提供服务。
- EdgeOne Makers 连接本 Git 仓库，按 `edgeone.json` 使用 Node.js 22、pnpm 10 构建 `dist`。
- 游客打开游戏时，同源 `GET /api/session` 直接返回未登录状态，响应设置 `Cache-Control: no-store`。请求带有 FC 会话 Cookie 或 Authorization 时交给后端服务验证、续期或清除。
- 同源入口 `cloud-functions/api/[[default]].js` 将登录、会员、存档和 `/api/health` 等请求转发到 `https://api.yunle.fun/fc-api`。可通过 EdgeOne 环境变量 `FC_API_UPSTREAM_URL` 指定上游。
- EdgeOne 预览域名只验证静态资源、Functions 构建和 `/api/health`；完整登录与云存档回调在 `fc.yunle.fun` 与 `fc.elpsy.cn` 上验证。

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
