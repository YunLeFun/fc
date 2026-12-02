# FC 云存档、配额与会话迁移

生产来源为上海 CloudBase 环境 `yunlefun-8g7ybcxc7345c490`。导出完整的 `fc_saves`、`fc_save_quotas` 和 `ylf_app_sessions` 中 `appId = 'fc'` 的文档。会员、公共资料和其他应用的会话各自保留独立的迁移边界。PostgreSQL 的存档行使用 UUIDv7，原存档键、原会话键和用户 UID 按原字符串保存。旧客户端可以继续使用原存档键。

## 导入与核对

使用有权读取旧源的腾讯云 CLI，以及可通过 verify-full 连接目标 PostgreSQL 18 的服务配置。以普通数据库所有者安装，目标库应仅对指定角色开放 CONNECT 与 TEMPORARY。原文档包含私有存档和会话资料，导出到受限目录。以下命令在本目录的 Bash 环境执行，PGSERVICE 指向影子库，FC_CAPTURE 指向受限目录里的新文件。

```bash
set -euo pipefail
umask 077
: "${PGSERVICE:?}" "${FC_CAPTURE:?}"
python3 snapshot.py capture > "$FC_CAPTURE"
digest=$(python3 snapshot.py verify < "$FC_CAPTURE" | jq -er .sha256)
psql -X -v ON_ERROR_STOP=1 -f schema.sql
python3 snapshot.py load < "$FC_CAPTURE" | psql -Xq -v ON_ERROR_STOP=1
psql -XqAt -v ON_ERROR_STOP=1 -f readback.sql | python3 snapshot.py readback --expect "$digest"
```

导出按原键分页，每个集合读前读后核对数量，再独立扫描一次比对内容。导入锁住来源控制行，在一个事务内同步增删改、逐个用户核对配额和存档数量、双向比对全部原文档。事务失败保留前一版，较早的快照及接管后的导入会被拒绝。在线重复扫描用于影子核对。交接时需先暂停旧写入，再导出最终快照。

## 恢复

在隔离的 PostgreSQL 18 新实例中以管理员创建普通登录角色 `ylf_fc_owner` 和同名归属的数据库 `yunlefun_fc`，执行 `REVOKE CONNECT, TEMPORARY ON DATABASE yunlefun_fc FROM PUBLIC`。单库转储恢复到预建数据库时，数据库级授权需单独恢复。将 PGSERVICE 指向隔离库的所有者连接，FC_DUMP 指向恢复出的 custom 格式转储。

```bash
set -euo pipefail
: "${PGSERVICE:?}" "${FC_DUMP:?}" "${FC_CAPTURE:?}"
digest=$(python3 snapshot.py verify < "$FC_CAPTURE" | jq -er .sha256)
pg_restore --section=pre-data --no-owner -f - "$FC_DUMP" | python3 snapshot.py portable-schema | psql -Xq -1 -v ON_ERROR_STOP=1
pg_restore --section=data --no-owner --exit-on-error -d "service=$PGSERVICE" "$FC_DUMP"
pg_restore --section=post-data --no-owner --exit-on-error -d "service=$PGSERVICE" "$FC_DUMP"
psql -XqAt -v ON_ERROR_STOP=1 -f readback.sql | python3 snapshot.py readback --expect "$digest"
psql -XAt -c 'SELECT authority, source_sha256 FROM fc.source_control'
```

从托管 PostgreSQL 恢复到上游版本时，转换器仅识别四张 FC 表已知格式的 `pg_attver` 列属性，遇到其他格式会退出。用无关角色核对数据库 CONNECT、TEMP、fc schema USAGE、fc.saves SELECT 均未授予，同时检查活动会话数量和配额。每小时备份的核对须使用与该恢复点一致的来源清单。[生产恢复记录](https://github.com/YunLeFun/infra/blob/main/docs/recovery.md#广州-fc-云存档与会话)

## 生产交接与回退

2026-12-02 的两轮一致导出得到 0 条云存档、1 条计数为零的配额和 3 份 FC 会话文档（1 份过期、2 份用户索引）。真实源没有非空存档可供核对。运行 `python3 test_postgres.py` 可在隔离 PostgreSQL 上验证含旧 UID 的非空存档、重复导入、配额不一致、过时快照、来源切换及权限。该演练使用脚本中固定摘要的 PostgreSQL 镜像，需事先拉取。

生产接管需通过同源 BFF 验证旧 Cookie 的有效期、撤销和并发更新、两个域名的 SSO 回跳、本人读取、跨用户拒绝、会员资格与存档配额。先冻结旧入口的写操作，导入最终差量并核对摘要，通过受限运行角色逐项试读，然后只开放一个写入口。接管后的回退必须先停新写，保存并对账新增、修改、删除的存档和会话，再恢复旧入口；尤其要保留已经撤销的会话。存档与会话可以分批接管。存档服务安装、独立来源状态及冻结后双向核对见[存档服务](../../../services/fc-saves/README.md)。

存档已接管后，使用[FC 独立会话导入、服务与回退步骤](../../../services/fc-sessions/README.md)。独立会话快照只扫描共享集合中 appId 为 fc 的记录，核对每个活动摘要与其原 UID 的设备索引。
