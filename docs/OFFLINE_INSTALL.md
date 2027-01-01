# 离线安装与验证（v0.0.5）

stayAlive 运行时只依赖 OpenCode/Bun 自带能力与 Node/Bun SQLite，无需联网安装 npm 依赖。

## Linux / macOS — tar.gz

```sh
tar -xzf stayAlive-v0.0.5-offline.tar.gz
cd stayAlive-v0.0.5-offline
./install-offline.sh "$HOME/.local/share/opencode/stayAlive-v0.0.5"
```

## Windows / macOS / Linux — zip

解压 `stayAlive-v0.0.5-offline.zip` 后，在 POSIX shell（Linux/macOS/Git Bash）运行：

```sh
cd stayAlive-v0.0.5-offline
sh install-offline.sh "$HOME/.local/share/opencode/stayAlive-v0.0.5"
```

## 配置 opencode.jsonc

脚本会打印对应配置；将 `<ABS_TARGET>` 替换为绝对路径：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "<ABS_TARGET>",
      "options": {
        // 可选配置，例如：
        // "dbPath": "~/.local/share/opencode/stayalive/memory.db",
        // "collab": true,
        // "collabMailboxDir": "/shared/stayAlive/collab-mailbox"
      }
    }
  ]
}
```

`package` 使用解压或安装后的绝对目录路径即可离线加载；OpenCode/Bun 直接执行其中的 `src/index.ts`，无需 `npm install`。

## npm tarball — stayAlive-0.0.5.tgz

如果使用的 OpenCode 插件流程支持本地 npm tarball：

```sh
tar -xzf stayAlive-0.0.5.tgz
# 解压得到 package/；将 opencode.jsonc plugins package 指向该 package/ 绝对目录，
# 或离线执行 npm install --offline ./stayAlive-0.0.5.tgz（取决于宿主插件安装方式）
```

## 验证清单

1. 重启 OpenCode。
2. 新会话中询问模型调用 `memory_stats`、`collab_status`、`collab_messages_list`。
3. 检查数据库文件已创建且权限为 owner-only（0600），collab_status 返回 nodeId/signingPublic/encryptionPublic（私钥不出现在输出）；使用协同功能时会创建0600 `<db>.stayalive-key`，请与DB一起备份或改用环境变量注入密钥。
4. 离线安装包不包含 node_modules/.git；校验 `SHA256SUMS.txt`。

说明：协同自动投递 `auto.receive` 默认不授予；需要显式在邀请 requested/offered capability 中协商并由对方 authorize 明确批准。未批准时 mailbox 消息保持 pending，仅可通过显式 sync/get 查看。

安全说明（v0.0.5）：协同身份私钥与消息payload在SQLite中有字段级AES-256-GCM静态加密，主密钥保存在数据库旁 `.stayalive-key`（0600，目录由运行时保护）或通过 `STAYALIVE_SECRET_KEY` / `STAYALIVE_SECRET_KEY_FILE` 注入。备份/迁移SQLite时必须同时保留对应密钥（或注入相同外部密钥）；只复制DB而丢失密钥会按设计fail-closed拒绝解锁。详见 `docs/SECURITY.md`。
