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
