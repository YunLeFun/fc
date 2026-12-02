# FC 会话服务

FC 的同源接口在服务端验证 SSO 证明、Origin 和 CSRF。登录、校验、轮换和退出通过专属令牌调用广州的 `POST /internal/fc/sessions`。只向 BFF 返回它需要的 UID、轮换标记或新发的 Cookie。PostgreSQL 保存原 UID 和 Cookie 的 SHA-256 摘要。两个站点继续各用自己的 Host Cookie。会员和公开资料沿用现有读取路径。

服务保留旧 BFF 使用的 SDK 版本与会话策略，即 30 天绝对期限、7 天空闲期限、15 分钟活动更新间隔、24 小时轮换间隔和每个账号 5 台设备。所有写入按原 UID 串行，轮换在同一事务撤销旧摘要、保存新摘要并更新设备索引。每次读写持有来源控制行的共享锁。来源未接管或连接失败时，BFF 返回 503，浏览器保留原 Cookie。每个整点周期处理至多 250 条到期和 250 条已终止记录，保留期 90 天。

## 预置与核对

以 FC 数据库所有者在已安装存档服务的库执行 `scripts/migration/fc-data/session-control.sql`、`services/fc-sessions/storage.sql`。为独立普通角色授权。在生产库中同时核对其默认 PUBLIC 权限和成员资格。

```sql
GRANT CONNECT ON DATABASE yunlefun_fc TO ylf_fc_sessions;
GRANT USAGE ON SCHEMA fc TO ylf_fc_sessions;
GRANT SELECT, INSERT, UPDATE, DELETE ON fc.sessions TO ylf_fc_sessions;
GRANT EXECUTE ON FUNCTION fc.require_session_source(), fc.integer_value(jsonb) TO ylf_fc_sessions;
```

从仓库根目录以 `services/fc-sessions/Dockerfile` 构建 linux/amd64 镜像，设置不可变的 FC_SESSIONS_IMAGE。主机安装本目录的 compose.yaml 和仅服务进程可读的 sessions.pgpass、sessions.env。FC_SESSIONS_TOKEN 单独生成。BFF 设 FC_SESSIONS_URL 为 `https://auth.yunle.fun/internal/fc/sessions`。宿主和服务均须校验数据库 TLS 证书。[部署配置](compose.yaml)

从迁移脚本目录运行下面的命令。SOURCE 文件包含敏感会话元数据，目录限操作员访问。程序两次完整分页扫描 FC 的文档，核对会话所有者、设备索引和记录状态。受限快照另存于加密备份。独立导入仅刷新 FC 会话，保留存档和配额，拒绝更旧、同水位冲突或已接管的导入。第一次成功后，旧整库导入也会被数据库拒绝。

```bash
set -euo pipefail
umask 077
python3 session_snapshot.py capture > "$SOURCE"
digest=$(python3 session_snapshot.py verify < "$SOURCE" | jq -er .sha256)
python3 session_snapshot.py load < "$SOURCE" | psql -XqAt -v ON_ERROR_STOP=1
psql -XqAt -f readback-sessions.sql | python3 session_snapshot.py readback --expect "$digest"
```

## 写入交接与回退

1. 首次切换使用 PR #13（主分支提交 14f09a9）的过渡 BFF。备份旧函数代码与环境、PG 转储和独立会话快照，验证能读回。先在旧 BFF 环境显式设置 FC_SESSION_BACKEND=cloudbase，再部署支持该选择的 BFF 和支持 FC_SESSION_SWEEP_SOURCE 的老清理函数。缺少 BFF 选择时暂停会话；新服务在数据库来源为 cloudbase 时拒绝读写。
2. 将旧清理函数设置为 `FC_SESSION_SWEEP_SOURCE=external`。核实它的正常调用继续处理其他应用。将 BFF 设置为 `FC_SESSION_BACKEND=paused`，等待两个函数的在途调用都排空，再捕获并核对最终来源。确认其他写入方已经移交。存档单独保存其写入权。
3. 校验最终空库恢复和设备索引。按最终摘要在事务内将 fc.source_control.session_authority 由 cloudbase 改为 postgres；必须匹配 session_sha256 并核对恰好更新一行。验证专属服务，再令 FC_SESSION_BACKEND=postgres。核对两个站点与原网关的 Cookie、登录、续期、注销、会员与跨用户拒绝。独立回读旧源监测意外写入。
4. 回退时先令 BFF 暂停会话，等待排空，然后将 session_authority 由 postgres 改为 frozen。广州清理任务也受此状态约束。旧清理任务继续排除 FC。通过 `psql -XqAt -f frozen-sessions.sql` 把目标写入受限文件 TARGET，先计划、再按同一摘要回放。工具逐文档比较切换基线、当前旧源和冻结目标，拒绝复活已终止的会话。已完成的回放可以重试。出现三方差异时保留冻结状态。
5. 将旧源两次逐文档核对通过后，恢复已归档的过渡 BFF 与对应环境，再恢复旧入口和定时清理的 cloudbase 选择，数据库来源回到 cloudbase。任何一端已有新写入时均须先对账。保留新的加密恢复点。接管后的 BFF 仅接受 postgres 配置；其他选择均暂停会话。

```bash
plan=$(python3 rollback_sessions.py plan --baseline "$SOURCE" --target "$TARGET" | jq -er .plan)
python3 rollback_sessions.py apply --baseline "$SOURCE" --target "$TARGET" --expect "$plan"
```

从仓库根目录运行 `node scripts/migration/fc-data/test-saves.mjs`，使用一次性 PostgreSQL 同时验证存档与会话。测试包含存量 Cookie、大小写不同的 UID、并发设备限制、服务冻结时保留 Cookie、回退后的撤销状态和定期清理。
