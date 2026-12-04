# 离线培训课件签收审计

社区和乡村服务站可以通过离线文件领取课件。县级资料管理员在同一本台账核对编者报审、独立复核、站点实测清单和停用后的现场处理。实行站点和渠道隔离，某处补报或出现差异时可以继续核验其他站点。课件目录只保留在现场，本工具读文件长度和摘要，不归档课件正文或个人资料。

## 运行

需要 Node.js 22.23.4。项目使用 Node 内置 SQLite、Ed25519 和 SHA-256，可以全程离线运行。课件、名册和归档数据应由本地操作人员保管。

```sh
npm test
npm run build
npm run acceptance
npm run handoff
node bin/lesson-receipts.mjs --help
```

验收程序生成临时签名资格和本地合成材料，经命令行走完报审、乱序补报、差异立案、恢复和停用。测试和验收会清理临时台账。`npm run handoff` 另走一次两站停用通知交接：看板同时区分已收悉待现场移除、现场有证待收悉、证据齐备待办结与已办结，并保留收悉与移除两份独立证据摘要。

## 操作约定

- 用 `init` 登记机构、渠道、站点和签名名册。名册为受信本地配置，包含 `authority`、`channels`、`sites` 和 `keys`。渠道有 `id` 与 `label`，站点另有 `channels`。资格有 `id`、`person`、`role`、`key`、`channels`、`sites`、`starts` 和 `ends`。公钥使用 DER SPKI 标准 Base64，私钥由签署人独立保存。角色为 `editor`、`reviewer`、`station`、`custodian` 和 `supervisor`。站点资格仅覆盖指定一个站点，其余资格可用空站点名单覆盖获准渠道的全部站点。
- 使用 `measure` 从已整理的稳定目录获得 `files` 清单。只收普通文件，路径使用小写字母、数字、点、下划线和连字符，路径中的目录层次以斜线分开。单件上限 16 MiB，整包上限 64 MiB，最多 200 件。
- 用 `submit` 接收签署材料。外层包括 `kind`、`authority`、`key`、`at`、`body` 和 `signature`。签署前去掉签名字段，按 Unicode 码位顺序递归排序对象键（契约中的键都是 ASCII），保留数组顺序，以紧凑 JSON 编码。签名字节使用 UTF-8 前缀 `lesson-receipts:v1` 后接一个换行，再接该 JSON。用 Ed25519 签名并填入标准 Base64。可参看合成样本中的 `signed` 函数。时间输入统一为 UTC 毫秒 ISO 格式，查询结果中的数字时刻为 Unix 毫秒。CLI 提交另有操作人员提供的收录时间，须按已有记录单调前进。重复请求编号只有在原材料完全相同时才可重试。
- 送审件 `proposal` 包含 `release`、`channel`、`version`、`title`、`sites`、`files`、`expires`。以返回的课件 `digest` 审签 `approval`，包含 `release`、`digest`、`starts`。批准人与编者分别签署，覆盖目标范围。渠道版本递增，仅对目标站点生效。已生效的新版本停用或到期时，保持明确的不可用状态。
- 回执 `receipt` 包含 `site`、`channel`、`sequence`、`release`、`state`。安装状态 `installed` 另含实测 `files`，移除状态 `removed` 对应同一现场已观测的安装。单个站点和渠道内从 1 开始计号。跨度在 128 内的后件可以等待原件，回执到达距观察最多 14 天。可以提交一次性 `receipt-file`，由 `items` 携带各自签名的回执，整批原子入库。
- 保管人可办理 `suspension`（`release`、`reason`）或撤回签名资格 `revocation`（`key`、`reason`）。即时限制现行业务，保留此前可核验事实。站点状态需查看现场证据才能判断。
- 停用决定生效后，保管人办理停用通知 `notice`（`notice`、`release`、`sites`、可选 `note`）。通知只在明确点名的站点与该停用决定范围内有效，`sites` 必须是课件目标站点的子集；同一停用决定可发起多轮通知，每轮以独立通知编号隔离。
- 站点用 `notice-ack`（`notice`、`site`）确认收悉，须由覆盖本站的 `station` 资格签署，且签署不得早于通知交付。收悉只绑定本通知本站：同频道其他停用的签收、上一轮通知的收悉都不能抵用本次通知；重复收悉同一通知会被拒绝。
- 通知的现场办结 `notice-close`（`notice`、`site`、`note`）由保管人逐站办理，须同时具备两项独立证据：站点收悉证明，以及本通知交付之后、针对原课件稿的 `removed` 回执。停用前因教学安排的移除回执、已被另一轮通知办结引用的移除回执都不能替代本次处置。收悉证明与现场证据可分开到达、分别补齐，任一方动作都不代表整站收口。
- 负责人用 `case-open`（`case`、`site`、`channel`、`sequence`、`note`）登记已确认的差异。用 `case-close`（`case`、`sequence`、`note`）引用其处理后采得的同站最新、现行合格回执。

## 查询与恢复

`query` 接受当前时刻和查询对象，`as-known` 还要求固定已知日志位置。历史报告只使用该位置之前收录的材料。所有 JSON 输入路径都可以用 `-` 从标准输入读取。

| 视图 | 主要输入 | 查询内容 |
| --- | --- | --- |
| `station`、`fleet` | `site` 与 `channel`、或单独的 `channel` | 应收版本、等待、差异及当前可用状态 |
| `coverage`、`delivery-history` | 站点和渠道，覆盖查询另需 `start`、`end` | 缺号范围、待用回执、可分页的实际签收与原结论 |
| `release`、`rollout` | `release`，预查另需 `starts` | 审批状态、目标站点、计划切换影响 |
| `trust` | `key` | 资格状态、涉及站点和近期回执 |
| `withdrawal` | `release` | 各站已确认移除或接续、仍待确认或停用后又安装 |
| `notices`、`notice` | 看板按 `release`（可加 `site` 筛选），单份按 `notice` | 停用通知逐站状态、下一步待办及办结依据 |
| `case`、`cases` | 单案需 `case`，待办清单可按站点或渠道筛选 | 已登记偏差及恢复证据 |

`journal` 分页提供操作位置和日志摘要，`audit` 从原始签署证据重放并核对当前状态。物化状态异常时，`rebuild` 基于完整有效的原始日志重建。使用 `export` 保存小型日志前缀（至多 1000 项、8 MiB）。归档核验和导入需另外持有可信位置与链头的 `{position,head}` 检查点，`restore` 只允许向空资料库恢复。校验结果的可信范围取决于初始名册、独立检查点、签名密钥与本地操作授权。
