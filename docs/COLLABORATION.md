# stayAlive 协同交互与分级管理设计（v1）

stayAlive 的协同功能默认**显式授权、绝不自发联网交互**：没有用户调用工具就没有握手包、邮件箱扫描、回复、任务执行或后台定时联系；收到的密文只有在用户显式调用 `collab_inbox_sync` / `collab_message_get` 时才解密入队；`task_assign` 等管理指令入队后仍保持 `pending`，必须显式调用 `collab_task_accept` 才会建立本地任务。

## 1. 安全目标与原则

1. **默认关闭交互路径**：无后台 server/listener、无自动轮询 mailbox、无自动回复、无自动批准邀请、无自动执行远端指令。
2. **双向显式授权**：发起方签名邀请（表达请求能力/层级）→ 接收方手工导入并由用户显式 `collab_pair_authorize approve=true/false` 签名回复 → 发起方验证签名回复后才激活本地链路。两端各自独立激活。
3. **最小权限**：能力清单方向化（`canCall` / `canBeCalled`），批准只能缩小不能扩大；每条消息按 type 校验必需 capability。
4. **端到端加密 + 身份认证**：Ed25519 签名身份与消息；X25519 临时 ECDH + HKDF-SHA256 + AES-256-GCM 加密载荷；header/ciphertext/tag 全部被签名覆盖。
5. **分级管理可证明约束**：management link 带本地角色 parent/child、单亲约束、祖先链防环、委派深度预算；被管理的 child 只有拿到 `delegationDepth >= 1` 才可继续管理下一级，并可授予的最大深度 ≤ 自身预算 − 1。
6. **可撤销与失败关闭**：本地 revoke 立即拒绝收发；签名/密钥/协议/大小/replay 校验任一失败即拒绝；mailbox 坏文件移入 quarantine，不自动信任；collab state JSON 损坏拒绝继续而非重置身份。
7. **持久化最小化**：节点私钥只保存在本地 SQLite `meta.collab.state.v1`，永不出现在状态输出/日志；文件权限 best-effort `0600`。

## 2. 协作模式与角色

| mode | managementRole | 本地角色 | 语义 |
| --- | --- | --- | --- |
| `collab` | 无 | `peer` | 平级协同；默认双向共享 `message.send/status.share/task.report/memory.share`，可按需增减 |
| `management` | `parent` | `parent`（发起方）/ `child`（接收方） | 发起方成为管理者，可下发任务/请求状态；接收方成为被管理者并向上报状态 |
| `management` | `child` | `child`（发起方）/ `parent`（接收方） | 发起方主动请求对端成为自己的上级管理者 |

management link 记录：
- `localRole`: `parent` = 本地管理对端；`child` = 本地被对端管理。
- `delegationDepth`: child 侧还可以向下委派的层数预算；root（无 parent link）额度为 `collabMaxDepth`。
- `localAncestorIds`: child 侧保存的单亲祖先链 `[parentNodeId, ...parentAncestors]`；用于邀请签名传播及防环。
- `canCall`: 本地可对 peer 调用的 capability。
- `canBeCalled`: peer 可对本地调用的 capability。

### 2.1 分层委派规则

- management root（没有 active `localRole=child` 的 management link）：可授予 child `0 ≤ depth ≤ collabMaxDepth`。
- 已被管理的节点（存在 parent link，预算 `B = parentLink.delegationDepth`）：只有 `B >= 1` 才可管理下一级，并且授予下一级的 depth `≤ B - 1`。
- 单亲：一个节点同时只能有一个 active parent manager；接受/完成第二个 parent link 会被拒绝。
- 防环：邀请携带签名的 `initiatorAncestorIds`；接收方若发现自己在 `[initiator.nodeId, ...ancestorIds]` 中立即拒绝；完成响应时同样检查 responder chain。
- 示例 `collabMaxDepth=2`：
  - Root → Child depth=2；Child → Grandchild depth≤1；Grandchild → Leaf depth≤0；Leaf 预算0 不能再管理下级。
- Root/Child/Grandchild/Leaf 的 `collab_status.managementPosition` 展示 parent、剩余预算、祖先链和 `canManageNextLevel`。

## 3. 密码学设计

### 3.1 节点身份

首次调用 collab 工具生成并持久化：
- Ed25519 signing keypair：签名授权 token/invite/envelope；公钥 SPKI DER base64url。
- X25519 encryption keypair：接收临时 ECDH 共享密钥；公钥 SPKI DER base64url。
- `nodeId = "node_" + base64url(SHA256("stayAlive-node-id-v1:" + signingPublicDER)).slice(0,22)`；`validateNodeInfo` 强制 nodeId 与 signingPublic 一致，且密钥曲线类型正确。
- 名称仅展示，不作为信任依据；首次授权时应通过带外核对 `nodeId`（fingerprint）。

### 3.2 授权 token

格式 `sac1.<base64url(payload)>.<base64url(signature)>`，签名为 Ed25519 over `TOKEN_DOMAIN + "\n" + stableStringify(payload)`；payload 包含协议版本、类型(`invite`/`response`)、邀请 id、双方公钥信息、能力列表、management role/depth、祖先链、时间戳/过期时间、随机 nonce。

校验：大小 ≤64KB、base64url canonical、JSON/schema、协议版本、curve/key/nodeId 绑定、签名、有效期≤7天、时间未来容差5min、capability catalog、depth范围。

- **invite**：`inviteId/nonce/tokenHash` 本地保存；`targetNodeId` 可选绑定；tokenHash=SHA256(token)。
- **response**：绑定 `inviteId + inviteTokenHash`，签名响应方必须 nodeId/pubkey 一致；capability 必须为 invite requested/offered 的子集；grantedDepth ≤ requestedDepth ≤ maxDepth；expiry ≤ invite expiry。
- Link id 两端由 `SHA256("stayAlive-link-v1:" + inviteId + ":" + inviteTokenHash)` 确定性推导，避免两侧不一致。

### 3.3 加密消息 envelope

格式 `sae1.<base64url(stableStringify(envelope))>`；envelope header 字段：
`v, id(msg_*), sender, recipient, linkId, seq, sentAt, ephemeralPublic, nonce(12B), ciphertext, tag(16B), signature`。

发送：
1. 仅 active link；校验方向 capability；payload JSON object 大小受 `maxEnvelopeChars * 0.55` 限制。
2. 生成临时 X25519 keypair；`shared = ECDH(ephemeralPriv, recipientStaticPub)`。
3. `key = HKDF-SHA256(shared, salt=linkId+":"+messageId, info=LIB|sender|recipient|linkId|messageId|seq, len=32)`。
4. AES-256-GCM，AAD=`stableStringify(v,id,sender,recipient,linkId,seq,sentAt,ephemeralPublic,nonce)`。
5. Ed25519 signature over `ENVELOPE_DOMAIN + "\n" + stableStringify(全部字段除signature)`。
6. seq=link.outboundSeq+1；持久化 outbound message；写邮箱文件（原子 rename，0600）或返回 token 供人工带外传递。

接收：
1. token/文件大小、前缀、base64url、字段正则/数字范围、公钥合法性。
2. 按 recipient=local、linkId+sender=active authorized link 查找；用 pinned peer Ed25519 pubkey 验签。
3. message id 全局去重；link sliding window：seq 重复拒绝；`seq <= inboundHighestSeq - 1024` 拒绝；窗口内允许乱序、记录 seq 集合；窗口外清理。
4. X25519 临时共享 + HKDF + AES-GCM 解密验 tag/AAD；解析 `{type,payload}`；type 必须 catalog；`link.canBeCalled` 必须包含该 type 所需 capability。
5. inbound message 存为 `pending`；不自动回复、不自动执行。
6. mailbox sync：`.sac` 文件按名字排序批量处理（默认100，最大500）；成功后移到 `processed/<nodeId>`（保留最近500），失败移 `quarantine/<nodeId>` 并在结果返回原因；`.tmp` 忽略。

### 3.4 Capability catalog 与消息类型

| capability | 默认授予场景（parent↔child） | message type |
| --- | --- | --- |
| `message.send` | 双向 | `message` |
| `status.read` | parent→child | `status_request` |
| `status.share` | child→parent | `status_report` |
| `task.assign` | parent→child | `task_assign` |
| `task.report` | child→parent | `task_report` |
| `memory.read` | parent→child | `memory_request` |
| `memory.share` | child→parent | `memory_share` |

collab peer 默认共享 `message.send/status.share/task.report/memory.share`；用户可在 invite/authorize 显式传入 catalog 子集；授权方只能缩小请求集合，不能扩大。

## 4. 授权握手流程

```text
Node A (inviter)                         out-of-band channel                   Node B (target)
collab_invite_create(mode, role, caps)
  └─ persist outgoing invite awaiting_response
  └─ signed sac1 invite token ───────────► user copies token ─────────────► collab_invite_accept(token)
                                                                              └─ verify sig/nodeId/binding/expiry/cycle
                                                                              └─ persist incoming awaiting_local_authorization
                                                                              └─ NO LINK ACTIVE YET
                                                                           user runs collab_pair_authorize(invite_id, approve=false)
                                                                              └─ rejected; no token/link
                                                                           or approve=true + approved caps/depth
                                                                              └─ validate subset/budget/single-parent/cycle
                                                                              └─ persist local active link + signed response token sac1
collab_pair_complete(response_token) ◄──────── user copies response token ◄──┘
  └─ verify sig/inviteTokenHash/target binding/caps/depth/cycle
  └─ persist local active link (same deterministic linkId)
  └─ NOW both sides independently authorized & pinned keys
```

- 任一 token 被篡改、过期、target 不匹配、invite hash 不匹配、capability 越权、depth 越权、层级成环都会抛错且不会激活 link。
- invite accept 幂等但不会自动授权；reject 后同一 invite token 不能重新 accept；completed invite 不能重放。
- Link revoke 是本地立即生效；另一端需自行 revoke；由于不自动联网，这是显式安全模型的一部分。

## 5. 管理与协同实用流程

### 5.1 协作模式
`collab_invite_create({mode:"collab"})` → peer authorize → inviter complete → `collab_message_send({type:"message", payload})` / `collab_status_report`；接收方显式 `collab_inbox_sync` → `collab_message_get`。

### 5.2 分级管理 + 下一级管理
1. Root `collab_invite_create({mode:"management", management_role:"parent", delegation_depth:2})`
2. Child authorize approve granted_depth=2 → Root complete。
3. Child 状态预算2，canManageNextLevel=true；Child 可创建自己的 child invite，但 depth ≤1。
4. Root `collab_task_assign({link_id, title, items})` → Child `collab_inbox_sync` → `collab_message_get` → `collab_task_accept`（显式）创建本地 project-scope task checklist；读取不会自动创建任务。
5. Child `collab_status_report({link_id})` → Root sync/get 查看 `status_report` payload。
6. Child→Leaf depth1 → Leaf depth0；Leaf 再创建 child invite 会被拒绝。
7. `collab_link_revoke` 本地撤销；`collab_status({include_revoked:true})` 查看审计。

## 6. 工具清单

| tool | 作用 |
| --- | --- |
| `collab_status` | 身份公钥/nodeId、mailbox配置、limits、层级位置预算祖先、active/revoked links、pending invites、message counts |
| `collab_invite_create` | 创建签名 invite token（collab/management parent/child，capabilities/depth/expiry/target binding） |
| `collab_invite_accept` | 验签并排队 incoming request（需显式 authorize） |
| `collab_pair_authorize` | 显式批准/拒绝；缩小 capability、批准/收紧 depth；返回 response token |
| `collab_pair_complete` | 验证 response token 后完成发起方 link |
| `collab_link_revoke` | 本地立即撤销 link |
| `collab_message_send` | active link + capability 检查后加密签名发送（mailbox 或 token） |
| `collab_inbox_sync` | 显式扫描 mailbox 或导入 envelope token；解密验签入队 pending；quarantine bad files |
| `collab_message_get` | 读取 payload；可标记 read/processed/rejected |
| `collab_task_assign` | management parent 下发加密 task_assign |
| `collab_task_accept` | management child 显式接受 task_assign 生成本地任务 |
| `collab_status_report` | child 向 parent 加密上报 worker/task/goal 摘要 |

## 7. 配置项

| option | default | desc |
| --- | --- | --- |
| `collab` | `true` | false 时不注册协作工具 |
| `collabNodeName` | hostname | 展示名称，clip80 |
| `collabMailboxDir` | `<db dir>/collab-mailbox`（`:memory:` 时为 null） | 共享邮箱根；无 mailbox 时使用手工 envelope token |
| `collabMaxDepth` | `5` | root 最大委派 depth（0–20） |
| `collabInviteTtlMs` | `86400000` | invite 默认有效期（60s–7d） |
| `collabMaxMessages` | `200` | 本地持久化消息记录上限（20–2000） |
| `collabMaxLinks` | `100` | active link 上限 |
| `collabMaxEnvelopeChars` | `131072` | envelope token 最大字符数（4KB–1MB） |

## 8. 威胁模型与限制

已覆盖：
- 网络/共享盘窃听：payload AES-GCM 加密，token 仅密文+公钥，token/nonce/key/index 不高敏暴露；私钥本地 DB权限保护。
- Token/envelope 篡改、伪造签名、nodeId 冒充（nodeId 绑定签名公钥）、invite hash 替换、target mismatch。
- Capability escalation、depth escalation、mult-parent、management cycle、message type 越权。
- Replay/duplicate message within sliding window；old sequence outside window；sev token random id/key provides uniqueness.
- Mailbox poisoned oversized/truncated/envelope unknown link/tampered -> quarantine；archive retention bounded.
- Prompt injection from remote payload? Payload only returned by explicit `collab_message_get` as JSON data; never auto injected into memory/prompt/system; `task_accept` validates/clips items/title and creates normal task requiring explicit call. Remote contents should still be treated as untrusted data by the model.
- Local state corrupt -> fail closed.

非目标 / 运维注意：
- 无私钥硬件保护/口令派生；依赖本地文件权限/normal user account安全。`chmod0600` best-effort。
- 共享邮箱目录权限需运维保证（建议可信挂载/ACL）；信封均密文，但文件名/time metadata may leak。
- Node DNS/IP 网络传输不在本次实现；mailbox/token 可由现有同步盘或人工传输承载；无自动重试发送队列（用户显式 send）。
- Revocation 是本地不自动通知 peer；跨节点撤销需双方操作或切断传输。
- Ancestor cycle chain是签名的 self-declared chain from honest nodes；单亲+depth预算加签名限制；Byzantine root malicious can lie about ancestry but cannot forge signatures or alter existing pinned key links.

## 9. 测试验证

- `test/collab.test.ts`：identity持久化/nodeId绑定/无私钥泄漏；token/envelope tamper；capability增权拒绝；invite accept≠link；authorize subset；link ID一致；mailbox加密文件无明文；token replay/duplicate；out-of-order sliding window；quarantine；reject/target binding/expiry/revoke；management预算层级 Root→Child→Grandchild→Leaf；单亲/cycle/task assign capability/child不可向上分配；maxDepth/cap escalation。
- `test/plugin.test.ts`：真实工具双/三 node端到端授权握手 + mailbox密文扫描无明文 + child sync/get不自动建任务 + explicit task accept + child管理leaf + parent status request/child status report + upward deny + token不进work journal + collab=false工具关闭；real compiled OpenCode runtime smoke验证 Bun/Node Ed25519/X25519/HKDF/AES工具加载与身份生成。
