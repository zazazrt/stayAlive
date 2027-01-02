# stayAlive 远程 Docker 多容器测试服务器说明

服务器用途：stayAlive OpenCode 插件长期隔离测试、优化、压测、调试与回归验证。只在 Docker 容器中运行测试任务，不修改宿主机既有服务容器与物理环境。SSH/Sudo 凭据仅由管理员私下持有，不写入本文件。

## 服务器布局（缓存均在 `/vol1/1000/staytest`）

```text
/vol1/1000/staytest/
├── bin/opencode                              # 上传的编译版 OpenCode v2.7.0，只读挂载进容器 /opt/opencode
├── releases/v0.0.1/                          # GitHub Release v0.0.1 离线 artifacts 缓存
└── stayAlive/
    ├── repo/                                 # 同步后的源码 + 运行测试所需 node_modules（容器只读挂载）
    ├── scripts/
    │   ├── run_multicontainer_suite.sh       # Docker 多容器隔离测试总入口
    │   ├── multiagent_child.mjs              # store/send/receive agent worker
    │   ├── collab_setup_pair.mjs             # 加密协同链路初始化 + spam mailbox 注入
    │   ├── verify_store.mjs                  # SQLite 持久化/完整性/无重复 key 验证
    │   ├── verify_collab.mjs                 # seq/exactly-once/quarantine/密文验证
    │   ├── opencode_mock_smoke.mjs           # Node mock LLM + 真实 compiled OpenCode runtime smoke
    │   ├── run_large_system_simulation.sh    # Aurora 超大系统自主协作开发模拟入口
    │   ├── large_system_setup.mjs            # 根架构师→8域经理→24 worker 加密链路拓扑与巨型规范生成
    │   ├── large_system_agent.mjs            # root/manager/worker 自主规划、分工、执行、汇报、记忆闭环
    │   └── verify_large_system.mjs           # 全节点 DB/task/journal/collab/mailbox 验收
    ├── runs/<run_id>/data                    # 本次运行容器共享数据（SQLite/mailbox/runtime-smoke）
    ├── runs/<run_id>/results                 # JSON 指标与验证结果、stdout/stderr 日志
    ├── reports/                              # 汇总报告缓存
    ├── stayAlive_src_latest.tar.gz           # 最近同步源码缓存
    └── stayAlive_node_modules_full.tar.gz    # node_modules 缓存（避免远程访问 GitHub/npm）
```

## Docker 隔离约定

每个任务使用独立容器名称、独立进程与 mount：
- `--network none`：容器无外网，mock LLM 仅使用容器自身 loopback。
- `--cap-drop ALL --security-opt no-new-privileges`。
- `--user <host-admin-uid>:<host-admin-gid>`，结果目录运行后 chown 回管理员。
- `--memory` / `--cpus` / `--pids-limit` 限制资源。
- `/workspace/stayAlive` 只读挂载源码，`/scripts` 只读挂载测试脚本，`/data` `/results` 写入本 run 专属目录；不同 run/wave/task 数据隔离。
- 共享 SQLite 压力任务使用多个并发容器共同挂载同一测试 DB；协同任务使用独立 nodeA/nodeB DB 容器 + 共享加密 mailbox。
- base image：`node:22-bookworm-slim`。

## 运行入口

需 root/sudo 权限调用 docker（由管理员通过 SSH 输入 sudo 密码；以下 `<SUDO_PASS>` 为占位符）：

```sh
echo '<SUDO_PASS>' | sudo -S env MODE=full RUN_ID=$(date +%Y%m%d_%H%M%S) \
  bash /vol1/1000/staytest/stayAlive/scripts/run_multicontainer_suite.sh
```

支持的 `MODE`：
- `unit`：隔离容器中 TypeScript typecheck + 全部 Node tests。
- `store`：多容器共享 SQLite 多 agent 并发压测 + verify。
- `collab`：多容器并发加密发送 + live receiver auto relay + spam/quarantine + verify。
- `runtime`：隔离容器内运行真实 compiled OpenCode + Node mock LLM，加载当前插件执行 collab/memory 工具并验证 SQLite。
- `full`：以上全部（默认 STORE_WAVES=3 STORE_ROUNDS=45 STORE_AGENTS=8 COLLAB_WAVES=2 COLLAB_AGENTS=8 RUNTIME_CYCLES=2）。

可用环境变量覆盖：`STORE_WAVES` `STORE_ROUNDS` `STORE_AGENTS` `COLLAB_WAVES` `COLLAB_AGENTS` `RUNTIME_CYCLES` `IMAGE`。

## Aurora 超大系统自主协作模拟（large_system_r1）

```sh
echo '<SUDO_PASS>' | sudo -S env DOMAINS=8 WORKERS=3 DIRECTIVES=10 ITEMS=20 \
  AGENT_TIMEOUT_MS=240000 RUN_ID=large_system_r1 \
  bash /vol1/1000/staytest/stayAlive/scripts/run_large_system_simulation.sh
```

模拟规模：8 domains ×8 services=64 service架构、8个domain manager、24个autonomous worker、root架构师共33容器；80 encrypted work packages、1600 checklist items；root→manager→worker→report产权链路；所有容器 network none +任务专属DB/隔离体积。

演进回归矩阵（全部 failures=0 / verify violations=[]）：

| run | domains×workers×directives×items | containers | directives | items | memory records | task lists | item rows | encrypted mailbox files | wall time |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| large_system_r1 | 8×3×10×20 | 33 | 80 | 1600 | 754 | 160 | 3200 | 328 | 88.0s |
| large_system_r2 | 10×4×12×20 | 51 | 120 | 2400 | 1142 | 240 | 4800 | 490 | 142.7s |
| large_system_r3 | 12×3×9×25 | 49 | 108 | 2700 | 1082 | 216 | 5400 | 444 | 149.3s |
| large_system_r4 | 6×2×8×50 | 19 | 48 | 2400 | 446 | 96 | 4800 | 198 | 61.0s |

全部 run：root goals全部completed；worker reports=directives×2；manager/worker task项全部completed；SQLite integrity_check=ok；duplicate keys=0；mailbox quarantine=0。

### 高强度多轮压测基线（2027-01-01）

| run | profile | scale highlights | wall time | failures / violations |
|---|---|---|---:|---|
| intensity_r5_round1 | extreme horizontal | 12 domains×4 workers×12 directives×20 items；61 containers；144 directives；2880 items；588 encrypted mailbox files；1370 memory records | 180.1s | 0 / 0 |
| intensity_r6_round2 | extreme item density | 10×2×15×40；31 containers；150 directives；6000 items；12000 manager+worker item rows；610 encrypted mailbox files | 128.2s | 0 / 0 |
| intensity_full_round3 | enlarged mixed suite | unit106 tests；store12 agents×4 waves×35 rounds(48 containers,13284 actions)；collab3 waves×10 agents=1100 encrypted messages exactly-once +72 spam quarantine；runtime3 real OpenCode cycles | 230s(suite total) | 0 / 0 |
| intensity_concurrent_round4 | concurrent mixed pressure | simultaneously large simulation33 containers(80 directives/1600 items) + full suite store16 containers/collab2 waves/runtime2 cycles；both processes exit0 | 211s | 0 / 0 |

所有高强度轮次：SQLite integrity_check=ok、duplicate keys=0、mailbox quarantine只在注入spam测试中按预期出现、真实OpenCode runtime cycle零violation；`intensity_r6` worker累计完成6000 checklist items且root state保持约811KB有界。
运行脚本：`scripts/run_large_system_simulation.sh`、`scripts/run_multicontainer_suite.sh`、`scripts/run_intensity_concurrent.sh`。

### v0.0.3 task_items增量差量更新 + 集群矩阵验证（2027-01-01）

- SQLite `saveTaskItems` 改为按 position 差量 INSERT/UPDATE/DELETE，不再每次任务内容变更 DELETE全部再INSERT全部；每个checklist更新只触碰变更行，保留未变更 task_items row id 与 created_at，降低大型任务清单 O(items²) 写放大。
- `intensity_r6_optimized1`（10 domains×2 workers×15 directives×40 items；6000 items）：31 containers，failures=0/violations=[]，131.3s；稳定行身份与SQLite完整性通过。
- `cluster_matrix_r1`：3套独立加密集群同时运行，容器前缀/DB/mailbox完全隔离：
  - alpha 8 domains×3 workers×8 directives×15 items：33 containers /64 directives /960 items，177.7s；
  - beta 6×2×8×20：19 containers /48 directives /960 items，175.2s；
  - gamma 5×2×6×15：16 containers /30 directives /450 items，175.0s；
  - 合计 **68个容器并发**，142 directives，2370 items；three cluster exits全部0；总耗时约178s；0 failures /0 violations / all integrity ok。
- 集群矩阵脚本：`scripts/run_cluster_matrix.sh`。

### v0.0.4 超大规模复杂系统开发 + 拟人化存活生命周期验证（2027-01-01）

仿真器增强：
- `SERVICES_PER_DOMAIN` 可配置服务数量；root下发工作包含 architecture-design / interface-contracts / state-durability / security-threat-model / fault-isolation / horizontal-scaling / observability / performance-benchmark / migration-plan / disaster-recovery / release-readiness / acceptance-testing / capacity-model / operability-runbook / cost-governance 等复杂阶段，携带 services_involved 与 acceptance_gate。
- `MAX_MESSAGES`、`AGENT_MEMORY`、`AGENT_CPUS`、`LIFECYCLE_MEMORY`、`LIFECYCLE_CPUS` 可调。
- `LIFECYCLE_CYCLES` 启用拟人化容器重启存活周期：每个节点容器销毁后重新启动，召回SQLite持久化 memories/journal/tasks/goals，写入 wake diary(key_memory)+reflection+handoff journal，heartbeat_count+1、cycle_count+1、phase=reflect/status=active，再休眠交接，多次循环验证上下文连续性。
- `scripts/large_system_lifecycle.mjs` 为每个节点做 before/after SQLite integrity、heartbeat/journal/memory delta、task/item不变性、wake diary存在性、duplicate keys校验。

结果：
| run | topology | initial containers | lifecycle cycles / containers | encrypted directives | checklist deliverables | duration | failures/violations |
|---|---|---:|---:|---:|---:|---:|---|
| hyper_system_r1 | 16 domains×5 workers×12 directives×30 items；12 services/domain；3 lifecycle cycles |97 |3 /291 |192 |5760 |825.9s(13m46s)；initial301.4s |0 /0 |
| hyper_system_r2 |24 domains×6 workers×8 directives×20 items；16 services/domain；3 lifecycle cycles |169 |3 /507 |192 |3840 |1435.0s(23m55s)；initial412.0s |0 /0 |

hyper_system_r1：
- 总容器执行388（97 initial +291 lifecycle cycle containers）；初始784 encrypted mailbox files；encrypted collab links192 active；
- root stateChars1,381,986；manager states ~216KB；worker states22–32KB bounded；
- aggregate SQLite integrity97/97 ok；memory records2309（含291 wake diaries；初始2018）；journal7672（含582 lifecycle entries；初始7090）；task lists384；task_items11520；duplicateKeyGroups0；DB total40.4MB；
- lifecycle291次 wake全部violations=0；heartbeat delta=+1、memory delta=+1、journal delta=+2全部精确一致；累计recalled1359 memories、1455 recent journal entries；97 nodes consecutive3周期后phase reflect/status active；manager/worker persisted tasks/items unchanged across wake cycles。

hyper_system_r2：
- 总容器执行676（169 initial +507 lifecycle）；初始792 encrypted mailbox files；root stateChars1,004,962 bounded；
- SQLite integrity169/169 ok；memory records3437（含507 wake diaries；初始2930）；journal6200（含1014 lifecycle entries；初始5186）；task lists384；task_items7680；duplicateKeyGroups0；DB total50.5MB；
- lifecycle507次wake全部violations=0；heartbeat delta=+1、memory delta=+1、journal delta=+2全部精确一致；累计recalled2367 memories、2535 journal；169 nodes连续3次容器重启后phase reflect/status active；所有持久任务清单/检查项保持不变。

拟人化存活证据：每个节点跨独立容器销毁/重建保留身份、记忆索引、journal、任务清单、目标完成状态与worker_state；重启后先召回再写wake diary与sleep handoff；验证无数据丢失、无重复key、无heartbeat漂移。

### v0.0.5 深度结构优化与安全强化验证（2027-01-01）

安全控制：collab身份私钥与消息payload SQLite字段级AES-256-GCM静态加密（独立0600 `.stayalive-key`或STAYALIVE_SECRET_KEY/STAYALIVE_SECRET_KEY_FILE）；DB及WAL/SHM权限0600并拒绝symlink；mailbox O_NOFOLLOW/O_NONBLOCK fd读取、lstat拒绝symlink/非普通文件、超大恶意文件直接删除不入quarantine、目录0700、扫描上限5000/批；envelope v2 transcript绑定HKDF+派生nonce+零DH拒绝+legacy兼容；auto.receive默认绝不隐式授予；失败事务清缓存+过期状态先提交；工具schema资源边界；prepared statement LRU256与search单次评分优化。

回归：
- 本地与隔离容器 typecheck +112 tests pass；安全专测覆盖at-rest密文/fail-closed缺key/权限过宽key、symlink与oversize mailbox、auto.receive隐式拒绝、expired持久化/cache rollback、SQLite symlink拒绝。
- `security_full_r1`：首次运行发现旧verify脚本仍预期4个oversize恶意spam进入quarantine，而新安全策略按设计直接删除防磁盘放大；collab verify报quarantine count20/24（其余store/runtime正常）。已更新verify_collab断言：20 corrupt quarantine +4 oversize removed，保留失败记录作为策略变更证据。
- `security_full_r2`：isolated unit tests+store8 agents×2 waves×25 rounds+collab2 waves240/320加密消息（wave0 corrupted quarantine20/oversize removed4）+runtime2 cycles；failures=0 resultFiles89。
- `security_large_r1`：8 domains×3 workers×8 directives×15 items，33 initial containers +66 lifecycle containers（2 cycles）；64加密指令/960交付项/264加密mailbox文件；failures=0 verifyExitCode=0 violations=[]；66 lifecycle wakes全部heartbeat/memory/journal delta精确(+1,+1,+2)且encrypted identity跨新容器解锁正常；root stateChars337785 bounded；173.6s。
- **最终代码复核**：`security_unit_final`隔离容器 typecheck+118 tests（117 pass/1 skip=NAS ACL无法模拟EACCES）；`security_full_r5` failures=0 resultFiles89；`security_large_r3`16 initial containers+32 lifecycle containers（2 cycles），30 directives/300 items/125 mailbox files；failures=0 verifyExitCode=0 violations=[]；32 wakes全部violations=[]及delta精确；root DB与`.stayalive-key`实测均mode `600`。

### v0.0.6 深度存储/运行时优化验证（2027-01-01）

优化：
- Collaboration at-rest加密字段改为增量密文复用：仅新增/变化的identity/message字段加密；未变化历史消息复用原AES-GCM密文；semantic-context缓存随live state剪枝；HKDF派生field-key缓存上限1024。
- >=256字节且压缩有效的字段使用DEFLATE后AES-GCM存为`enc:v2`（解密maxOutputLength4MB）；小字段保持`enc:v1`；兼容旧格式。
- 本地benchmark `scripts/docker-test/collab_crypto_perf.mjs`（120 messages ×800-byte payloads）：

| metric | before | after | improvement |
|---|---:|---:|---|
| send |1428.5ms|693.5ms|2.06x faster|
| encrypted mailbox sync |1396.4ms|566.4ms|2.47x faster|
| explicit read after sync |10.9ms|1.7ms|6.41x faster|
| total |2835.8ms|1261.6ms|2.25x faster|
| sender state JSON |173500 chars|55900 chars|-67.8%|
| receiver state JSON |175217 chars|57617 chars|-67.1%|
| sender/receiver SQLite files |483328/491520 bytes|303104/303104 bytes|-37.3%/-38.3%|

远程回归：
- `opt_full_r1`：最终隔离容器unit119 tests（118 pass/1 skip）+SQLite8 agents×2 waves×25 rounds+collab waves240/320 encrypted messages+runtime2 cycles；failures=0 resultFiles89。
- `opt_large_r1`：5 domains×2 workers×6 directives×10 items；16 initial containers+32 lifecycle executions（2 cycles）；failures=0/violations=[]；32 wakes全部delta精确；root `.db`/`.stayalive-key` mode600；root collab stateChars **41441**，相比同配置旧版`security_large_r3`的120970字符下降65.7%。

## 已验证基线（remote_full_r3 / runtime_r2）

- `remote_full_r3`: unit container pass 106 tests；24 store 容器任务（8 agents ×3 waves×45 rounds）11,376 actions，0 errors，505 records，0 duplicate key，SQLite integrity ok；collab 2 waves共560条加密消息 exactly-once delivered，每wave24恶意spam全部 quarantine；failures=0。
- `runtime_r2`: 2个并行隔离容器真实 compiled OpenCode v2.7.0 runtime smoke全部 pass（collab + memory tools SQLite persisted，0 warnings）。
- `/vol1/1000/staytest/stayAlive/runs/<run_id>/results` 保留原始 JSON/log。

## 远程压测发现并修复的问题

1. **Node22 standalone audit timeout timer unref 导致 Promise pending / cancelledByParent**：timeout timer 在 await 期间不应 unref；已在 `src/index.ts` 修复，Node22 unit container全部106测试通过。
2. **多容器共享 SQLite 打开连接时 PRAGMA cache_size/journal_mode 等锁竞争**：connection setup PRAGMA 全部纳入 busy/lock jitter retry；连接初始化与事务 acquisition 不再因并发容器瞬时锁失败。
3. 修复后 `remote_store_dbg3`、`remote_full_r3`、`runtime_r2` 均 failures=0。

## 同步代码/数据（从开发机上传，避免远程 GitHub）

```sh
# 源码缓存（示例）
git archive --format=tar.gz HEAD -o stayAlive_src_latest.tar.gz
scp stayAlive_src_latest.tar.gz admin@<HOST>:/vol1/1000/staytest/stayAlive/
ssh admin@<HOST> 'tar xzf /vol1/1000/staytest/stayAlive/stayAlive_src_latest.tar.gz -C /vol1/1000/staytest/stayAlive/repo'

# 脚本单文件同步示例
scp scripts/*.sh scripts/*.mjs admin@<HOST>:/vol1/1000/staytest/stayAlive/scripts/
```

更新后先跑 `MODE=unit`，再 `MODE=store` / `MODE=collab` / `MODE=runtime`，需要完整回归时 `MODE=full`。结果下载后可将新性能指标与本基线对比。

### v0.0.7 协作消息SQLite规范化存储优化验证（2027-01-01）

优化：
- 新增`schema_version=3`与`collab_messages`规范化表；message行独立存储，`collab.state.v1`只保留identity/links/invites/acceptedTasks等小状态。
- 每次send/receive/status更新仅UPSERT/DELETE变化message行；直接字段比较替代每次state保存重建签名字符串；monotonic `messageRevision`保证跨进程reload；prune同步删除表行；legacy blob首次写入事务化迁移，row payload继续使用semantic-context AES-GCM认证压缩密文。

Local benchmark（`scripts/docker-test/collab_crypto_perf.mjs`,120 messages×800-byte payload, closed SQLite sizes）：

| metric | v0.0.6 | v0.0.7 normalized | improvement |
|---|---:|---:|---|
| sendMs |675.6|313.6|2.15x faster|
| syncMs |570.7|296.9|1.92x faster|
| readMs |1.4|1.0|1.40x faster|
| totalMs |1247.7|611.6|2.04x faster|
| sender stateChars |55900|2241|-96.0%|
| receiver stateChars |57617|2613|-95.5%|
| sender DB bytes |311296|253952|-18.4%|
| receiver DB bytes |319488|253952|-20.5%|

Remote validation：
- `norm_full_r1`：isolated unit121 tests（120 pass/1 skip）+SQLite wave+collab waves240/320加密消息+runtime2 cycles；failures=0 resultFiles89。
- `norm_large_r1`：5 domains×2 workers×6 directives×10 items；16 initial containers+32 lifecycle executions；failures=0/violations=[]；32 wakes全部delta精确；rootStateChars **10668**（相比`opt_large_r1`41441下降74.3%；messagesInMeta=0）；root table35 rows/manager25 rows/worker9 rows；root DB/key mode600；102.6s。
- `norm_unit_final`（最终无secondary-index schema）：remote isolated121 tests（120 pass/1 skip）/failures=0；`norm_large_r2`：4 domains×2 workers×4 directives×5 items，13 initial containers+13 lifecycle executions；failures=0/violations=[]；13 wakes全部delta精确；rootStateChars8666；root table20 rows且仅有UNIQUE id autoindex、无多余secondary indexes；71.1s。

### v0.0.8 结构模块化 + 人类式协作线程摘要（2027-01-01）

新增功能/结构：
- 独立纯模块`src/collab-summary.ts`：`summarizeCollabThreads()`按显式thread或reply_to链根聚合线程，安全处理missing-parent/reply-cycle；不做I/O副作用。
- `CollabService.threadDigests()`薄封装；新只读工具`collab_thread_summary`支持link_id/thread_id/limit过滤，返回每线程message/inbound/outbound/reply/task_assign/task_report/pending计数、statusCounts/typeCounts、first/last时间、最新message方向/type/status/preview、peerNodeId、`needsReply`；metadata含totalThreads/matchedMessages/returned/latestThreadId。
- 不读取mailbox、不触发发送/envelope ingestion/自动交互；便于人类式对话回顾和管理层监督。

验证：
- 本地typecheck+124 tests pass；新增pure module/service/plugin tool调用测试覆盖thread分组、reply-chain根解析、cycle防护、link隔离、limit/sort、计数/needsReply、service对话摘要。
- `summary_full_r1`：remote isolated container124 tests（123 pass/1 skip）+SQLite multi-container+collab waves240/320 encrypted messages+runtime2 cycles；failures=0 resultFiles89；18.9s unit duration。
