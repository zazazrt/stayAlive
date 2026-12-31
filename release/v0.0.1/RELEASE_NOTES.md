# stayAlive v0.0.1

首个可离线安装版本。stayAlive 是 OpenCode v2 插件：SQLite 持久记忆/任务/目标/技能、长期自主 worker（heartbeat/planning/reflection/work journal）以及显式授权的加密 OpenCode-to-OpenCode 协同与分级管理。

## 离线安装

```sh
tar -xzf stayAlive-v0.0.1-offline.tar.gz
cd stayAlive-v0.0.1-offline
./install-offline.sh "$HOME/.local/share/opencode/stayAlive-v0.0.1"
```

随后在 `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/ABS/PATH/.local/share/opencode/stayAlive-v0.0.1",
      "options": {}
    }
  ]
}
```

无需联网、无需 npm install；OpenCode/Bun 直接加载离线目录中的 `src/index.ts`。Windows/macOS/Linux 也可使用 zip；npm tarball `stayAlive-0.0.1.tgz` 可用于离线 npm 流程。详见 `docs/OFFLINE_INSTALL.md`。

## Release assets

- `stayAlive-v0.0.1-offline.tar.gz` — Linux/macOS POSIX tar.gz 离线包（含 tests/docs/MANIFEST.sha256）
- `stayAlive-v0.0.1-offline.zip` — Windows/macOS/Linux zip 离线包
- `stayAlive-0.0.1.tgz` — npm pack tarball（17 files）
- `SHA256SUMS.txt` — 三个 release artifacts SHA-256

若仅能获取仓库 tag/source，也可从 tag `v0.0.1` 下载；离线 artifacts 同时提交于 `release/v0.0.1/`。

## 核心功能

- **授权加密协同**：Ed25519 签名身份 + X25519 加密身份，nodeId=签名公钥指纹；签名邀请→显式 authorize→签名响应→complete；collab / management(parent-child) 模式；能力方向化、分级深度预算、单亲/防环、撤销；X25519 ECDH+HKDF-SHA256+AES-256-GCM+Ed25519 envelope；replay sliding window；密文 mailbox/quarantine/manual token。
- **类人授权对话与管理**：thread_id/reply_to 线程回复；`collab_message_reply` / `collab_messages_list`；显式 capability `auto.receive` 才启用受限 idle relay（batch/hour rate limit、pause/subagent抑制、untrusted prompt、confirm/restore exactly-once、绝不自动回复/执行）；`collab_task_assign` → 显式 `collab_task_accept` → autonomous worker执行 → `collab_task_report` 派生进度/结果并防虚报完成。
- **SQLite 多 agent 并发加固**：WAL/synchronous=NORMAL/busy_timeout=10000ms/cache_size=-8192/temp_store=MEMORY；schema-ready fast path 避免每次打开进程写锁；MemoryStore upsert/update/markRead/addJournal/updateWorkerState re-entrant BEGIN IMMEDIATE；Collab state mutations transaction + raw metadata cache invalidation；crypto/mailbox I/O移出短写锁；消息count+字符预算存储上限。
- **验证**：106 tests pass；typecheck通过；多进程8 agents×3 waves 11,376 actions/SQLite零错误无重复key；并发加密协同2 waves累计560 messages live receiver/spam exactly-once；离线 release artifacts 3 formats×7 cycles真实 OpenCode runtime smoke全部成功0 violations。

## SHA256

```
9a3e9a09cf16b1c932046e5fd3c25b31289fb91c720baa091300170b954b12f1  stayAlive-v0.0.1-offline.tar.gz
9f357863968c086bb02042fbb09a03043cdeb154ccca589763421e45baadcd6e  stayAlive-v0.0.1-offline.zip
ec927ce8a6337945365f2dac40cb5b6a893d61e51d9509ecf5edb1436ee71a01  stayAlive-0.0.1.tgz
```
