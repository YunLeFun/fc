# 广州 FC BFF

两个 FC 网站通过同源 API 接入。公开入口先交接 `POST /api/session/logout` 和 `DELETE /api/saves/:id`。这两项操作只依赖会话、CSRF 和存档归属。完整 BFF 另在广州隔离预发运行。前端旧登录、会员写入与支付回调仍按各业务的交接窗口发布。

## 构建与生产路由

在仓库根目录用 `docker build --platform linux/amd64 -f services/fc-bff/Dockerfile -t yunlefun/fc-bff:<版本> .` 构建。镜像以 node 用户运行，生产依赖为 pg、jose 和原 FC 会话库。把镜像加载到广州后核对 OCI ID。安装 [Compose](compose.yaml)，设置 `FC_BFF_IMAGE` 并在 root 专用的 `runtime.env` 中提供现行 BFF 的 CSRF 密钥及两个独立内部服务的 URL、令牌、postgres 后端选择和存档配额。运行时须使用当前有效的服务凭据。

`FC_BFF_ROUTES=logout-and-delete` 只接受经登记来源的退出或删除，并在回环健康检查中验证会话和存档服务。网关的两条路由只允许对应 HTTP 方法。保持相同 CSRF 密钥可沿用已发 Cookie。回退可将 EdgeOne 的 `FC_MAINTENANCE_UPSTREAM_URL` 设为旧入口 `https://api.yunle.fun/fc-api` 并发布，或恢复上一版代理。两端都使用同一 PostgreSQL 会话和存档写方。代理切换无需重放已成功的注销或删除。

## 完整预发

把完整 BFF、签发器、数据库凭据和入口隔离于生产。安装 FC 的 [基础表](../../scripts/migration/fc-data/schema.sql)、[存档函数](../fc-saves/storage.sql)、[会话来源](../../scripts/migration/fc-data/session-control.sql)、[会话函数](../fc-sessions/storage.sql) 及[账号读取表](accounts.sql)。给预发使用独立 CSRF 密钥和会话库。运行角色仅需 schema USAGE、会话表的读写，以及两个服务原有业务函数和 `fc.read_account(text,text)` 的 EXECUTE。资料及会员原表由所有者管理。

使用 `account_snapshot.py capture` 两次扫描并核对来源投影。将输出存入受限文件，用 `account_snapshot.py load-sql --snapshot <文件>` 生成给所有者执行的 psql 输入。相同快照可重试。导入在单一事务中处理新增、变更和删除，回读一致后推进水位。旧 UID 和旧键保留原值，新内部行键由 PostgreSQL 18 生成 UUIDv7。存在多条同 UID 的非规范会员记录且缺少规范记录时，导入会报告来源歧义。

完整服务使用 `FC_BFF_ROUTES=all`、`FC_LEGACY_SSO_ENABLED=0`、精确的 `FC_OIDC_ISSUER`、独立 `FC_SESSION_CSRF_SECRET` 和受限 PostgreSQL 连接。网络数据库使用 `PGSSLROOTCERT` 校验主机身份。生产环境推荐使用 `FC_ACCOUNT_BACKEND=http`（配合 `FC_ACCOUNT_PROFILE_URL`、`FC_ACCOUNT_MEMBERSHIP_URL` 及 `FC_ACCOUNT_MEMBERSHIP_TOKEN`）直接实时查询主服务资料与会员权限，不再依赖宿主机同步表。若回退使用本地同步表（`FC_ACCOUNT_BACKEND=postgres`），隔离预发可将 `FC_ACCOUNT_SNAPSHOT_SHA256` 固定为已核对的摘要，live 模式则移除快照 pin。会话定时清理继续由既有单一调度方负责。
