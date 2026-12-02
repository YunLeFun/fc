# FC 存档服务

FC BFF 使用现有会话取得原 UID，执行 Origin、CSRF、会员和存档参数校验后，把四项存档操作发到广州的 `POST /internal/fc/saves`。私有服务令牌只配置在 BFF 与存档服务。删除自己的旧档延续原规则，过期会员也可以删除。客户端继续使用两个站点的同源 API。

在仓库根目录运行 `docker build --platform linux/amd64 -f services/fc-saves/Dockerfile -t yunlefun/fc-saves:<版本> .`。数据库位置、TLS 校验、回环端口及 Traefik 的精确路径见 [compose.yaml](compose.yaml)。发布端使用 `FC_SAVES_IMAGE` 选择不可变版本。主机受限目录中，saves.env 提供独立的 FC_SAVES_TOKEN 和与 BFF 一致的 FC_MAX_CLOUD_SAVES。saves.pgpass 仅对容器运行 UID 可读。请求和备份中可能包含私有存档，操作工具只输出数量和摘要。

## 安装及验收

普通数据库所有者先安装[基础结构](../../scripts/migration/fc-data/schema.sql)，再安装 [storage.sql](storage.sql)。为普通运行身份仅授予所需访问权限。

```sql
GRANT CONNECT ON DATABASE yunlefun_fc TO ylf_fc_saves;
GRANT USAGE ON SCHEMA fc TO ylf_fc_saves;
GRANT EXECUTE ON FUNCTION fc.list_saves(text,integer), fc.get_save(text,text),
  fc.create_save(text,text,text,text,integer,boolean), fc.remove_save(text,text) TO ylf_fc_saves;
```

每次操作在事务中持有来源行的共享锁。创建和删除再锁定该 UID 的配额行，存档和计数一起提交。旧 UID 和存档键原样匹配，新存档的公开键与内部 UUIDv7 相同。服务保留客户端传入的零字节字符串，使用单独的标记区分必须编码的行。服务端收发遵循 UTF-8。

`node scripts/migration/fc-data/test-saves.mjs` 运行实际 HTTP BFF、存档服务与临时 PostgreSQL，验证来源冻结、凭据、两名用户的隔离、并发配额、重复删除和 150 万字节存档。预先拉取脚本中固定摘要的 PostgreSQL 镜像。生产验收可用不带凭据的内部 POST 验证 401，两个公开站点仍应拒绝未登录的存档请求。BFF 选用 PostgreSQL 后，`GET /health` 会通过广州读接口核对可用性，成功结果在进程内最多复用 15 秒。

## 存档交接

1. 将旧函数的代码包、原环境和 PostgreSQL 转储保存进加密备份，从独立备份恢复核对。2026-12-02 首次交接使用过渡版 BFF（Git 合并提交 `5bec303`），由它显式选择旧库。当前生产包缺少有效的 PostgreSQL 配置时会暂停存档。确认唯一使用这两个集合的写入口、网关所指函数版本、现有会员和会话行为。
2. 配置 `FC_SAVES_URL=https://auth.yunle.fun/internal/fc/saves` 和服务端令牌，令 `FC_SAVE_BACKEND=paused`。等待旧函数实例排空（至少一个函数超时周期），确认公开健康探测返回 503。会员与登录接口继续使用原通道。
3. 按[导入手册](../../scripts/migration/fc-data/README.md)导出、导入并回读冻结快照。将它作为本次交接的 baseline 保存进独立加密备份。
4. 以所有者身份在事务内将 `fc.source_control.authority` 从 cloudbase 更新为 saves-postgres，并核对更新条件中的 source_sha256 等于 baseline 摘要。通过广州服务按原 UID 逐项核对存档与配额，再把 BFF 切到 postgres。验证两个域名、云函数直接入口和广州服务。监视旧存档集合的数量与内容。状态 saves-postgres 仅交接存档与配额；会话仍由旧 BFF 管理，旧的整库导入会被拒绝。

## 有新写入时的回退

1. 获取当前和交接时的加密备份。将 BFF 改为 paused，等待排空。数据库所有者在事务内将来源从 saves-postgres 改为 saves-frozen。排空中的数据库操作结束后，该事务才能提交。保持两个入口都禁止存档读写。
2. 通过 `psql -XqAt -v ON_ERROR_STOP=1 -f scripts/migration/fc-data/frozen-saves.sql` 把冻结目标保存到受限文件。使用下面的命令核对并回放。BASELINE 是接管时完整的原始 FC 快照，TARGET 是此次冻结导出。

```bash
set -euo pipefail
cd scripts/migration/fc-data
digest=$(python3 rollback_saves.py plan --baseline "$BASELINE" --target "$TARGET" | jq -er .sha256)
python3 rollback_saves.py apply --baseline "$BASELINE" --target "$TARGET" --expect "$digest"
```

工具只操作 FC 存档和配额，逐原键比对接管快照、旧库现值与冻结目标，保留已完成的回放，遇到第三种状态停止。它按记录插入、条件替换及删除；失败时两个服务应继续冻结，排错后可重试。两次从旧库读取完整文档并与目标比对通过后，才将来源改回 cloudbase，然后恢复已校验的旧 BFF 代码和配套环境。当前生产包已移除旧库的存档读写代码。回放全程不修改共享会话集合。

接管后的生产函数包和配套环境已备份到 Restic 的 `/fc-saves/function.tar`。使用 `restic snapshots --tag fc-saves --path /fc-saves/function.tar` 定位恢复点。包内 function.zip 只访问广州存档服务；bridge.zip 是上一次可在两端切换的过渡包。恢复现行服务时选 function.zip 并保留 postgres 模式。最初旧版函数及原始环境保存在切换前归档。[生产恢复记录](https://github.com/YunLeFun/infra/blob/main/docs/recovery.md#fc-存档生产接管)
