# Android 资料契约与 LAN 操作

Android 的 WebView 只读还原当前 SQLite 副本。独立本地库写入私有 SQLite。配对副本可将已经开放的写操作保存到私有 Outbox。知识与随记支持新增、编辑、删除及各自的标签管理。配对副本开放作品、作品笔记和作品与知识的关联写入。独立库作品只读。手机不编辑专题或时空标注。

## WebView 与原生入口

| 操作 | 请求 | 校验与结果 |
| --- | --- | --- |
| `noteWindow` | 布尔值 `journal` 与非负整数 `offset` | 合并同库 Outbox 后按默认顺序取 40 条元数据。第一页含总数、待处理数量及标签等上下文。 |
| `notePage` | 布尔值 `journal`、最多 40 个 `ids`，可选按 ID 组织的剩余搜索词 `terms` | 手机稿优先，返回 ID 到摘要或搜索命中布尔值的映射。 |
| `list`、`journalList` | 无 | 仅需全局筛选、关系选择或时间轴等场景读取全部元数据，不再返回全文。 |
| `noteAfterDelete`、`queueStatuses` | 前者传 `journal` 和 `id`，后者无参数 | 前者返回待删除稿、撤销后的副本或空对象，后者用于同步失败后的状态提示。 |
| 知识：`get`、`save`、`delete`、`outbox*` | 现有知识 ID 保持兼容；新 Outbox 条目及操作使用 UUID。独立库正文修订用 64 位十六进制，新键入草稿的修订为 null。 | 同步副本读取已导入内容，优先展示同 ID 的手机稿。保存和取消维持现有权限与同步互斥。 |
| 随记：`journalGet`、`journalBegin`、`journalSave`、`journalDelete` | `id` 是随记 UUID。保存需要 `title`、日期、`tagIds`、Tiptap JSON，以及 null / 快照修订 / Outbox 操作 UUID 中适用的一种。 | 只读快照与手机草稿分开。删除时核对条目当前修订；待同步删除可按原操作 ID 取消。 |
| 随记标签：`journalTag` | 类型为 create / update / delete。创建使用 null，兼容旧页面传来的空字符串；更新及删除必须提供已有 UUID。父级为空表示顶级。 | 预处理归一化后交给独立随记标签树或对应 Outbox。跨层共享测试向量见 `android/bridge-contract-vectors.json`。 |
| 随记冲突：`journalReview`、`journalSave.confirmedRevision` | 预览从同一已核验副本读取条目和原始标签树 `tags`，按 `tagIds` 顺序显示路径或「无标签」，排除手机待同步的标签变化。确认后，提交用户所见的准确 revision。若电脑副本中的条目已删除，无法用这个动作覆盖。 | 只有处于版本冲突拒绝状态的原稿可确认覆盖。确认的版本和本地副本不一致时，拒绝并保留原稿；若电脑之后又修改，权威端会再次拒绝已过期的提交。 |
| 附件：上传、丢弃和读取 | 真实 MIME、文件别名及 SHA-256。正文只保留授权的别名和内容哈希。 | 草稿、正式条目和冲突预览分别走对应所有者授权。相同 BLOB 可以复用，授权及引用关系继续按条目隔离。 |

成功回复仍为 `{ok:true,value}`；可反馈的拒绝返回 `{ok:false,error}`。Bridge 在解析提交后的字段、ID、附件名及修订值后再交给业务入口。Activity 负责 UI 生命周期、文件选择及资料操作互斥。随记草稿投影和本地/Outbox 分发由 `JournalBridge` 负责。

## LAN 与状态确认

| 层 | 职责 |
| --- | --- |
| Outbox 与 LanSync | 保存操作、附件和状态；提交前冻结原始序列；处理上传、重试、回执读取和新快照安装。 |
| 权威传输入口 | 鉴权、恢复暂停、验证载荷哈希，复用上传会话并校验 BLOB。在同一权威写队列和事务内处理业务与回执。 |
| 权威业务处理器 | 按实体和动作提供正文/附件检查、并发前提、授权复用集合和实际写入。新增处理器无需修改 TLS、分块传输、冻结和幂等回执代码。 |
| 快照确认 | 草稿留作 `draft`，提交结果不确定为 `unknown`，收到拒绝为 `rejected`，收到提交回执为 `uploaded`。随记及随记标签仅在一次成功校验的快照后清理；快照失败或只获得回执时继续保留。 |

本次保持 SQLite schema 4、LAN protocol 2、Outbox schema 2，保留 `/v2/create-operations/`、`knowledgeId` 线字段和历史回执。知识新增载荷 1 和知识变更、标签、随记及作品载荷 2 都在边界映射为内部实体、动作、实体 ID、操作 ID、库 ID、预期修订和附件清单。历史序列和哈希直接重试，不改写冻结操作。更旧的客户端仍由现有协议校验拒绝。

## 知识修改与标签

沿用协议 2 和原表。能力响应增加可选 `knowledgeCrud: true`。旧电脑缺少此标记时，Android 在冻结新类型操作前停止并提示升级，旧版新增仍使用原格式。每次提交均在 prepare 和权威事务 commit 复核业务前提。旧操作的载荷、哈希和回执不改写。

| Bridge 与 v2 载荷 | 保存前提与权威写入 |
| --- | --- |
| `outboxUpdate` → `knowledge-update` | 本地 revision 是快照正文修订或上次手机 opId。线上的 revision 始终是所见正文修订，metadataVersion 与桌面一致，涵盖标题、有序标签、排序后的关联键及标注。保留完整手机稿和附件清单，按 changes 中的 title、tagIds、document 逐字段写入。仅改标题或标签不换正文 revision。 |
| `outboxReview` | 仅读取冲突条目在已核验副本中的内容、图片和标签树。重新保存要求 confirmedRevision 与 confirmedMetadata 都匹配预览。旧确认不能覆盖更新后的条目。 |
| `outboxDelete` → `knowledge-delete` | 已有待提交操作时只按原 opId 撤销。删除已同步条目要求双版本及 impact 匹配。impact 是按专题、文章、块 ID 排序的引用三元组数组的 SHA-256。外键将有效知识引用置空，保留原始 ID、提示和位置。 |
| `knowledgeTag` → `knowledge-tag` | 知识、随记使用独立键和表。按离线操作顺序核对 before/after、上级、循环与同级重名。删除另核对直接子标签 ID/名称和直接归类知识 ID 的摘要，按桌面规则提升、去重。拒绝后可通过 outboxClearKnowledgeTags 清除失败的标签操作。 |

只有匹配库、操作、实体和冻结哈希的成功回执才能进入 uploaded。原新增按已核验副本中的实体存在确认，修改与标签要求回执后的快照安装或相同摘要确认，删除还要求记录已不存在。下载失败保留队列。权威端的修改入口不调用桌面全量 writeKnowledge，不重写作品关联、标注和专题。

## 作品与笔记

- `outboxWorkGet`、`outboxWorkBegin` 读取已核验快照和同作品待提交稿。编辑、删除或放弃时校验本地 revision（新建为 null，已有记录为快照摘要，待提交稿为 opId）。`outboxWorkUpload`、`outboxWorkDiscard` 按作品隔离草稿附件，核对电脑图片走独立的 work-review 路径。
- `outboxWorkSave` 生成 `work-save`。同一作品未发送的修改合为一项。patch 只包含可写的改动字段。noteAction 为 keep、save 或 delete。targets 省略时保留原关系，给出数组时只差量修改 work 与 knowledge 之间的关系。work-note 关系独立。笔记保存仅复用该文档授权的文件名与哈希，其余附件须上传。不能关联尚未同步的知识。
- `outboxWorkDelete` 生成 `work-delete`，有未决操作时先处理原稿。`outboxWorkDrop` 放弃可编辑的待提交稿或撤销删除。删除笔记保留作品。删除作品级联清理笔记和关联，topic_works 保留 original_work_id、提示和位置。
- 线上 revision 对元数据原文哈希、笔记修订、排序关系对及专题 ID 列表组成的 JSON 数组取 SHA-256。权威端准备上传和事务提交均重新核对。修改冲突保留原稿，用户核对后传 confirmedRevision，必须与当前副本匹配。电脑删除后不能强制覆盖。回执后需确认快照，作品新增还需实体存在，删除需实体消失。

## 回执兼容

操作路径沿用 `/v2/create-operations/`。能力响应的 knowledgeCrud 与 workCrud 分别控制知识变更及作品写入，旧电脑未声明时不冻结相应新稿。回执的 knowledgeId 是历史线字段，作品携带 entity=work，旧知识及标签回执可以没有 entity。目录实体标识允许 1–100 个 ASCII 字母、数字、下划线或连字符。操作与库身份仍使用 UUID，载荷哈希为 64 位小写十六进制。备份校验保留旧回执原文。手机继续按原 opId、库、实体和冻结哈希核对，不能为未知结果另建操作。
