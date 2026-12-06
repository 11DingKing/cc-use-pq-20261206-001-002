# 协作资料外发核验台

跨部门交接资料前，值班人需要知道什么配置获准、合成采集是否显示传给正确端点、有哪些字段不该出现，以及修订后是否补齐了真实复核。这个工具把签名观察当作独立证据，结合冻结的授权目录与发版配置生成审查。它只读本机 JSON 文件，样本使用保留的 `.test` 域名。业务工作区为一个本地 SQLite 文件。

在路线级字段配置之上，本台还实现**按经过核定的办理用途决定字段**：同一个行政接收点可以同时受理完整移送（需要案号等必需字段）与整改通知（只应看到整改类别和期限）。用途字段集由独立用途核定机关签名的「用途依据」给出；传输记录上的用途标签只是网络事实，接收端或采集端写下的用途声明本身不能扩大授权。缺独立依据时，已见网络事实原样保留，但该传输不得计为合规样本。普通例行验证角色通过 `routine` 视图只看例行核验事实，看不到其他用途依据的内部说明与字段明细。

## 运行与验收

使用 Node.js 22.23.4 和 npm 10.9.9。没有第三方依赖。

- `npm test` 检查输入合同、签名和传输证据、复核及发版、恢复和 CLI（含用途依据与角色投影测试）。
- `npm run build` 检查源文件语法。
- `npm run acceptance` 用合成授权、两条路线和签名观察运行拟发布、发现违规、补测、收到迟到证据、重新审查、正式批准及历史复核。
- `npm run purpose-demo` 运行用途治理合成实办：同一接收点的整改通知与完整移送记录交错到达，整改通知依据晚到，另有一条路线持开局即有效的独立依据；产物（数据库、输入签名包、各次查询结果与 `run-summary.json`）落在 `runs/purpose-demo/`，并在结尾打印三个审查摘要。
- `node operator/main.js --help` 显示 CLI 操作。

## 授权目录与观察资料

授权目录 JSON 包含 `version: 1`、`workspace`、`fields`、`routes` 和 `collectors`。字段字典的成员为 `name` 和 `class`，类别为 `public`、`case` 或 `restricted`。路线包含 `id`、`sender`、`recipient`、`target`、`pin`、`classes`、`mandatory` 和 `scenarios`。端点形如 `{"origin":"https://review.test","path":"/intake"}`，指纹为 64 个十六进制字符。场景采用 `routine`、`retry`、`large`。每个采集方带 `id`、Ed25519 公钥 `key`（SPKI DER 的 base64url）、有权报告的 `routes` 和毫秒时间区间 `from`、`until`。

策略文件包含 `version: 1`、`id` 和 `rules`。每条规则包含 `route`、`target`、`pin`、`method`、`minTls`、`mutual`、`fields` 和 `enabled`。授权要求 TLS 1.3、确认服务端认定身份及客户端认证，并且只允许向所登记的实际接收端披露获准的字段。路线需要以各场景的明确、合规接收证明通过。没有跟随跳转的单次请求可以作为成功样本。已阻断或超时的合成尝试只表明发生过什么。

采集工具可调用 `evidence/signed.js` 的 `signBatch(document, privateKey)` 生成包。资料形状可查看 `operator/example.js` 的合成例子。证据仅记录字段名称、已观测协议标志与合成端点，输入契约拒绝额外属性。采集端签名用于归责及作用域约束，值班台依本人有权信任的采集端数据作决定。节点时钟、目录分发及私钥保存由使用方管理。

## 办理用途与独立依据

授权目录可选携带 `purposeAuthorities`：`[{ "id", "key" }]`，`key` 是用途核定机关 Ed25519 公钥的 SPKI DER base64url，校验方式与采集方公钥相同。用途依据包由 `evidence/basis.js` 的 `signBasis(document, privateKey)` 签发，信封为 `{ body, signature }`，签名域为 `case-transfer.purpose-basis.v1`。依据正文包含 `version:1`、`id`、`authority`（必须是已登记的用途机关）、`route`、`purpose`、`issuedAt`、有效期 `from`/`until`、`fields`（该用途的**最少可发送字段**集合）、`mandatory`（**必需字段**，必须是 `fields` 子集）和可选内部 `note`。依据字段必须在字段字典内，且其类别不得超出该路线 `classes` 章程——独立依据也不能越过路线本身的职责边界。

观察交换可选携带 `purpose`（用途标签）。它描述这条传输记录自称的办理用途，是被签名保护的网络事实之一，但**不是授权**：审查时按 `(route, purpose)` 与捕获时刻在有效期内的已收录依据解析；找不到独立依据时，记录上的全部已见字段与终端状态仍保留在报告和 `purposes` 视图中，判定为 `purpose-basis-missing`，该记录结果为 `unconfirmed`，其用途轨道为 `unverified-basis`，绝不计入合规样本。解析到依据后，逐跳做用途字段判定：

- `purpose-field-excess`（details 为实际发送但不在依据 `fields` 内的字段）——例如整改通知借整条线路的并集配置带上 `case-number`；
- `purpose-required-missing`（accepted 跳缺少依据 `mandatory` 字段）——例如完整移送缺少案号；
- 用途已核定的传输不再套用路线级 `mandatory`，避免「通知被要求案号、移送又必须有案号」的二难；路线规则的 `fields` 并集与类别章程仍是外层边界（`unexpected-field`、`unauthorized-field` 等原判定不变）。

审查报告在每条路线下给出 `purposes` 轨道（依据摘要、逐条记录的结果/代码/已见字段/逐跳 excess 与 missing、轨道状态 `confirmed`/`violation`/`unverified-basis`/`insufficient-evidence`/`unobserved`），顶层 `purposeBases` 冻结本次审查可见的依据文档，`purposeChecks` 列出无依据用途与候选规则未覆盖用途字段等三方对账问题。审查行把所用依据摘要写入 `references_json.basis`；历史重建与 `verify-package` 只使用冻结的依据包，晚到依据不会改写旧报告。包新增可选 `basisBindings` 与 `basisPackets`，旧包（无依据）仍可验证。

CLI 与 API：

- `basis --input FILE` 收录签名用途依据（`operator/workspace.js` 的 `importBasis`），按 `(authority, id)` 幂等，不同内容拒绝；事件 `basis-admitted` 进入哈希链账本并参与 `verify` 投影核对。
- `purposes --review DIGEST [--route ID]`（API `purposes(reference, route?)`）是值班员的用途影响视图：用途覆盖的路线与依据、候选版本摘要/规则指纹/字段、实际发送记录与字段判定三者互相引用核对。
- `routine --review DIGEST [--route ID]`（API `routine(reference, route?)`）是普通例行验证角色的最小投影：只含 `routine` 场景的状态、计数与条目代码/引用，剥离依据 `note`、用途字段集和 finding details；其他用途的内部说明不会经此视图暴露。
- `candidates`（API `candidates()`）列出所有曾锁定的候选策略版本、各自被哪些审查判定及 blockers、是否已有批准 release、当前 staged/active 锚点，以及 `submittable`（存在无阻断的冻结审查）与 `cleanReview`。

合成实办 `operator/purpose-example.js` 定义 `shared-intake`（`https://intake.admin.test/filing`，类别 public+case，线路规则字段为 `case-number`/`rect-category`/`rect-deadline` 并集）与 `independent-return`（`https://return.admin.test/ack`，持 `return-receipt` 依据）。`operator/purpose-run.js` 用受控时钟编排：先收完整移送与独立路线依据 → 锁定 `purpose-line-v1` → 两批交错记录（其中 ex-04 通知夹带案号）→ R1 因通知依据缺失阻断并拒绝批准（`runs/purpose-demo/queries/purposes-r1.json` 即原先缺少证据的报告视图）→ 晚到通知依据 → R2 同一窗口判出 `purpose-field-excess` 并经 `compare` 呈现新发现 → 锁定 `purpose-governed-v2` 并以干净交错记录形成 R3 全清 → 值班员批准；随后导出含依据的可移植包并用独立摘要复核、重启库复查。

## 办理流程

1. `init` 建立工作区，输入授权目录及基准策略（可含 `purposeAuthorities`）。用 `stage` 锁定候选策略的指纹，`preview` 查规则差异和静态问题。
2. `import` 接收签名观察。批次和观测标识有幂等范围，出现重复身份的不同内容时拒绝整个事务。用 `observations` 查收录情况。
2b. `basis` 收录独立用途核定机关签名的用途依据；依据按机关+编号幂等，晚到依据只影响之后的审查与重新审查，不改写已冻结报告。
3. `review` 输入 `from`、`through`，均为 UTC 毫秒。范围按观测开始时点左闭右开选取，候选观察至少要在该候选登记之后。按场景列出确认、违规和缺证；用途轨道按已核定依据给出最少可发送/必需字段判定，晚到且落在同窗口的依据或观察会改变重新审查的结果。
4. `approve` 输入 `review`、`expectedActive` 和 `operator`。这一步核对当前候选、原基准和同一窗口下的现有观察与依据，只有当报告仍有效且无阻塞时才推进基准。此操作仅在本地登记已批准策略。`candidates` 可查每个候选版本是否存在可提交批准的无阻断审查。
5. `report`、`explain`、`purposes` 和 `compare` 还原过去的报告、看具体路线/用途和复测范围；`routine` 提供例行验证角色的脱敏最小视图。使用 `export` 导出审查原件（含用途依据包），用独立取得的 `registry`、`review` 两个摘要在另一目录执行 `verify-package`。包包含对应签名观察与依据的全部成员，适用于已获准看这些合成材料的完整审查方。`journal` 可分页查登记事件，`verify` 可附上独立保存的账本末端摘要核对。
