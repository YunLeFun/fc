# fc-api

FC 静态站点的最小同源 BFF。它验证云乐坊 SSO 双证明，通过广州会话服务签发和校验可撤销的 Cookie，并在服务端执行会员与云存档策略。

## Runtime

- CloudBase HTTP Function
- Runtime: `Nodejs20.19`
- Bootstrap: `/var/lang/node20/bin/node index.cjs`
- Port: `9000`
- Gateway path: `/fc-api`
- Public function rule: 允许网关调用；业务层仍强制 exact Origin、HttpOnly session 与 session-bound CSRF

## Environment

- `CLOUDBASE_ENV_ID=yunlefun-8g7ybcxc7345c490`
- `FC_ALLOWED_ORIGINS=https://fc.yunle.fun,https://fc.elpsy.cn`
- `FC_MAX_CLOUD_SAVES=20`
- `FC_SESSION_CSRF_SECRET`：至少 32 字符，只能通过函数环境 Secret 注入

- `FC_SESSION_BACKEND=postgres`、`FC_SESSIONS_URL=https://auth.yunle.fun/internal/fc/sessions`、独立的 `FC_SESSIONS_TOKEN`
- `FC_SAVE_BACKEND=postgres`、`FC_SAVES_URL=https://auth.yunle.fun/internal/fc/saves`、独立的 `FC_SAVES_TOKEN`

## 数据与恢复

广州 PostgreSQL 保存 FC 会话、设备索引、存档和配额。会话与存档各用单独的服务凭据、数据库角色和写入开关。来源暂停或配置缺失时，相应的请求返回 503，浏览器保留已有的会话 Cookie。[会话接管与回退](../../services/fc-sessions/README.md) · [存档接管与回退](../../services/fc-saves/README.md)

BFF 从旧集合 `user_memberships` 和 `user_profiles` 读取会员与资料，两者保留 `ADMINONLY`。回退存档或会话时，先冻结并回放增量，再恢复对应旧函数包。

## Deployment order

1. 发布包含 `fc-web` 的 SSO Client Registry 和 `sso-ticket`。
2. 安装两个广州服务并验证各自的数据库角色、来源与恢复点。
3. 执行 `pnpm build:function`，生成约 1 MiB 的单文件依赖包并部署 `.cloudbase/functions/fc-api`；产物不依赖云端安装 npm 包。
4. 注入环境变量和 CSRF Secret，开放函数网关权限并绑定 `/fc-api`。
5. 在 EdgeOne Makers 连接 Git 仓库并部署预览环境；仓库内 `cloud-functions/api/[[default]].js` 接管 `/api/*`。预览环境只验证静态资源、Functions 构建和 `/api/health`，因为 SSO/unsafe API 必须匹配精确生产 Origin。
6. 确认上游 Registry、数据库、Function 与网关均已就绪后，将 `fc.yunle.fun` 与兼容域名 `fc.elpsy.cn` 切换到 EdgeOne，再验证生产域名的登录、Cookie 和云存档；保留 DNS 回滚方案。
