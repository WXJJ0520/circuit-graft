# CircuitGraft：电路子系统跨板移植Agent

**开源 `.eprj3` 子系统智能挖掘与跨板自适应移植 Agent**

**#嘉立创EDA AI生态热身赛** · AI Agent 赛道

## 要解决的问题

把一块板上的传感器接口复用到另一块板时，复制元件很快，确认哪些上拉电阻要一起带走、目标板有没有重名网络、供电电压是否兼容，往往更费时间。漏掉一个条件，就可能得到一张看起来连通、实际上无法正常工作的原理图。

CircuitGraft 把元件、连线和接口约束作为一个子系统一起移植。模型负责提出候选方案，确定性规则负责阻止已知冲突。使用者可以逐项复核哪些器件被复制、哪些网络被重命名、哪些风险阻止了写入。

**Phase 4 已实现。** 支持 CLI、Agent Skill 与本地 MCP 服务。默认通过确定性算法完成四例，无需大模型密钥。真实模型成绩独立记录。

## 3 分钟评审员一键复现指南（任务卡）

1. 打开嘉立创 EDA 专业版 **4.1.128**，确认半离线模式。使用 Node.js 20.19.0，在仓库根目录首次运行 `npm ci`。
2. 执行 **`npm run verify:contest`**。命令自动构建，依次跑三个正常移植和一个过压拦截。三分钟是启动指南，真机耗时取决于机器、客户端和系统库响应。
3. 打开终端打印的 `.circuit-graft/contest-*/ACCEPTANCE_REPORT.md`。点击表格链接看原理图、PCB 和完整 JSON，或用 `summary.json` 检查总评 `passed` 以及前后摘要。正常样例目录有 `result.eprj3`，异常样例只有目标输入副本与风险报告。

自选新目录可用 `node dist/cli/index.js verify-all --out-dir ./review-01`，父目录需存在。任一失败退出码非零，先看对应样例的 `reason`。验收只对隔离副本发起写入，不向仓库提交产物。

## 四阶段架构

```mermaid
flowchart LR
  A["Phase 1 · 工程接入<br/>版本与模式自检<br/>沙箱和格式校验"] --> B["Phase 2 · 子系统挖掘<br/>器件与连接关系<br/>接口和依赖"]
  B --> C["Phase 3 · 双端迁移<br/>电气适配与原理图迁移<br/>PCB 局部相对布局复刻与旋转"]
  C --> D["Phase 4 · 双端 DRC 闭环<br/>SCH_Drc 与 PCB_Drc<br/>问题定位、修复和复检"]
  D -->|复检未通过| C
```

## 环境与快速开始

- 嘉立创EDA专业版桌面客户端 **V4.1.70+**，运行在**半离线模式**。网页版无法提供本地桥接。需要自动等待工程落盘的写入流程要求 V4.1.106+，完整自动布线和 No-Connect 流程请使用 Windows x64 已验证的 V4.1.128。
- 建议运行 `nvm use 20.19.0`。Node.js 20.19.x 或 22.12+、npm 和 Git。可通过 `node -v` 检查当前终端使用的版本。
- 参考[官方下载页](https://lceda.cn/page/download)、[官方 AI CLI 指南](https://prodocs.lceda.cn/storage/texts/api/guide/cli-for-ai.md)和[官方版本说明](https://github.com/easyeda/easyeda-cli-skill)。具体参数以本机帮助为准。

在仓库根目录运行以下命令。Git 的换行配置只作用于此仓库。

```sh
git config --local core.autocrlf false
npm install
npm run build
npm run doctor
npm run api-probe
npm test
```

`npm run doctor` 和 `npm run api-probe` 分别对应 `circuit-graft doctor` 和 `circuit-graft api-probe`，无需全局安装。自检会报告可执行文件、版本、模式、桥接连接与版本匹配、沙箱读写结果。若桥接未连接，请先打开桌面客户端再自检。探测命令从本机文档检查工程、原理图、PCB 和文件系统类的方法列表，不会操作用户电路。

普通测试包含模拟 CLI、真实文件读写和模型协议测试。若要一并执行真机测试，在 PowerShell 的当前进程内运行以下命令。测试会创建独立无界面会话，运行超过 32 KB 的脚本，关闭该会话，再验证合法和错误的文档流，以及源板只读挖掘、临时副本写回和四个双端迁移样例。

```powershell
$env:CIRCUIT_GRAFT_LIVE = '1'
npm test
```

### 客户端和沙箱

| 环境变量 | 用途 |
| --- | --- |
| `LCEDA_PRO_BIN` | 可选，指定专业版可执行文件的完整路径。默认检查 PATH、Windows 卸载项和常用安装目录 |
| `CIRCUIT_GRAFT_WORKDIR` | 可选，指定短英文工作目录，例如 `E:\cg-work`。默认使用本机 LocalAppData 或系统临时目录下的 `circuit-graft-work` |

- Windows 通过 Node 直接捕获 UTF-8 输出。每次调用都将脚本写入临时 JS 文件，通过 `--code-file` 传入。只运行可信脚本，工作目录隔离不能限制脚本本身的系统权限。
- `.eprj3` 为文件夹化工程的索引。挖掘只打开英文副本，结束时关闭会话并丢弃副本，绝不回写源工程。编辑器脚本超时不会自动重放。
- 文本使用 UTF-8 无 BOM 和 LF。`.esch2`、`.epcb2`、`.epan2` 的每一行都必须以竖线和 LF 结束。缺少分隔符、非法编码、文件缺失、格式校验失败或原件发生变化都会阻止覆盖。已知二进制附件保留原始字节。

## Phase 2 · 只读挖掘

先执行 `npm run build`。命令接受包含唯一索引的目录，也接受直接指向索引文件的路径。省略 `--out` 时，标准输出为 JSON。输出路径必须位于工程外，且不能覆盖已有文件。

```sh
node dist/cli/index.js mine fixtures/donor-hub.eprj3
node dist/cli/index.js mine fixtures/donor-hub.eprj3 --anchor U1 --out uart.json
node dist/cli/index.js mine fixtures/donor-hub.eprj3/donor-hub.eprj3 --anchor LM75
```

结果包含 `project`、`warnings` 和 `capsules`。每个胶囊遵循 [SubsystemCapsule JSON Schema](src/miner/capsule.schema.json)，记录锚点、从属器件及角色、内部网络、供电和信号端口、原理图与 PCB 相对布局。原理图坐标单位为 0.01 英寸，PCB 单位为 mil，角差单位为度。跨图页或缺失的位姿显示为 `null`。

1. **读取**。只拷入索引与相关文档目录，使用无界面会话。对照原理图记录、画布引脚、导线、JLCEDA 网表与 PCB 焊盘。出现冲突时保留网表并输出提示。
2. **分割**。按板建立器件与网络二部图。从功能 IC 最多探索四跳，在公共电源、地和总线处停止。总线上拉、保护器件和近距离旁路电容只作为末端候选。多锚点竞争时先比较拓扑距离，再比较物理距离。位号筛选优先精确匹配，其次搜索型号、器件名及参数。
3. **可选增强**。默认不请求模型。仅在追加 `--vendor <厂商标识> --model <模型名>` 且对应凭据可用时，向该厂商发送元件和电气摘要。请只在有权分享这些数据时使用。中文摘要、电压范围和耐压提示仅供复核。缺少密钥、请求失败或 JSON 不符合约束时保留原始胶囊。

### 使用自带夹具复验

[夹具生成脚本](scripts/generate-donor.mjs) 使用自绘简化符号和焊盘，生成带原理图网表和 PCB 摆放的本地工程。运行 `node scripts/generate-donor.mjs` 会重新生成仓库内的夹具文件。未修改夹具时可直接运行真机测试。该夹具用于拓扑和几何验证，不用于制板或选型。

| 锚点 | 器件数（含锚点） | 在 4.1.128 上验证的内容 |
| --- | ---: | --- |
| U1 · CH340G | 8 | TX、RX、USB 差分信号、晶振与匹配电容、去耦及两只 ESD 管 |
| U2 · LM75A | 6 | 5V 供电，SDA/SCL 上拉 R1、R2，限流 R3 与 LED1，旁路 C5 |
| U3 · AMS1117-ADJ | 5 | 5V 输入和 3V3 输出，反馈分压 R4、R5，滤波 C6、C7，夹具耐压参数 15V |

真机测试通过 `format validate` 检查两份流文件，并对比挖掘前后源目录的 SHA-256。多单元符号会合并引脚并记录提示。缺 PCB 或网表不完整的工程须检查告警。共用电源的无源器件归属是启发式判断，建议复核。

## Phase 3 · 规划与双端迁移

先执行 `npm run build` 并确认专业版处于半离线模式。以下示例从仓库根目录运行，使用新的文件名和目录名。每个命令都独立读取工程。

```sh
node dist/cli/index.js plan fixtures/donor-hub.eprj3 fixtures/targets/mcu-bare.eprj3 --anchor U1 --out uart-plan.json
node dist/cli/index.js graft fixtures/donor-hub.eprj3 fixtures/targets/mcu-bare.eprj3 --anchor U1 --out-project uart.eprj3 --report uart.json
node dist/cli/index.js graft fixtures/donor-hub.eprj3 fixtures/targets/sensor-host-3v3.eprj3 --anchor U2 --out-project sensor.eprj3 --report sensor.json
node dist/cli/index.js graft fixtures/donor-hub.eprj3 fixtures/targets/narrow-2v5.eprj3 --anchor U3 --target-vout 2.5 --out-project supply.eprj3 --report supply.json
node dist/cli/index.js plan fixtures/donor-hub.eprj3 fixtures/targets/industrial-24v.eprj3 --anchor U3 --out risk.json
```

- `plan` 只读扫描，`--out` 指定计划文件。省略文件参数时，JSON 输出到标准输出。
- `graft` 要求在 `--out-project <新目录.eprj3>` 和 `--in-place` 中二选一。原地模式会替换整个目标工程目录，请先关闭原工程，确认目标是独立工程目录。建议优先使用新目录。`--report` 指定审计报告，已有文件不会覆盖。
- `blocked: true` 表示安全护栏已拒绝移植，`written: false` 表示未写工程。调用者应检查这两个字段。写入前先校验全部非空设计流，再用无界面会话重开待提交副本，核对原器件、新位号、网表、焊盘、参数和双端坐标。检查失败不提交。
- `--target-rail VIN_24V` 可显式指定已存在且能解析电压的输入网，仍执行耐压检查。默认稳压器优先 VIN，外设优先考虑总线上拉、同压或 3.3 V 逻辑轨，存在歧义时停止。
- `--target-vout` 以 V 指定稳压器的目标输出。分压计算区分浮动基准和接地基准，以标称值计算，不包含器件容差、调整端电流和温漂。
- 默认无需模型。仅当显式传入 `--vendor` 和 `--model` 且 UART 名称不明确时，才允许模型根据目标网名建议配对。确定性规则会复核名称与方向。仅对有权向相应厂商共享网名的工程启用。
- 0603 阻容优先调用系统库，用封装、标称值或公开料号检索。报告的 `live_search` 表示真机命中，`basic_library_fallback` 表示使用已核对的基础库记录。可复核 [470 Ω · C23179](https://jlcpcb.com/partdetail/0603WAF4700T5E/C23179) 与 [330 Ω · C23138](https://jlcpcb.com/partdetail/0603WAF3300T5E/C23138)。匹配仅覆盖标称值与封装，实际选型仍需核对耐压、额定功率、温漂和库存。

### V4.1.128 夹具验收记录

| 目标工程 | 实测结果 | 写入后器件总数 |
| --- | --- | ---: |
| `mcu-bare` | U1 避让至 U2，TX 接 MCU_RX，RX 接 MCU_TX，V3 与 VCC 同接 3V3，局部布局 0° | 10 |
| `sensor-host-3v3` | 保留目标上拉，剔除源 R1、R2。红色 LED 按 1.9 V 估算，原 1 kΩ 对应 3.10 mA，理想值 451.61 Ω，选 470 Ω（C23179），约 2.98 mA，0° | 7 |
| `narrow-2v5` | 上 240 Ω、下 390 Ω 验算 3.28125 V。浮动基准 1.25 V，调整为两只 330 Ω（C23138），标称 2.5 V。局部旋转 90° 后为 300 × 360 mil，板宽 350 mil | 7 |
| `industrial-24v` | IN 脚 3 的 15 V 夹具限值被 VIN_24V 超出 9 V。写入前阻断，目标目录 SHA-256 不变 | 无写入 |

过压报告列出 [LM2596](https://www.ti.com/product/LM2596) 与 [TPS5430](https://www.ti.com/product/TPS5430) 等候选降压方案。它们需要重新设计外围和热管理，不能按原引脚替换。CH340G 的 3.3 V 接法可对照[芯片数据手册](https://datasheet.lcsc.com/lcsc/2304140030_WCH-Jiangsu-Qin-Heng-CH340C_C84681.pdf)。

运行 `node scripts/generate-donor.mjs --targets` 可重新生成四套目标夹具。当前移植支持单图页、单 PCB、内嵌库、明确带网名的引脚线段和第 11 层矩形板框。支持四条正交线、闭合 POLY / POLYLINE 及四边配四个 90° 圆角的保守内缩。放置保留 20 mil 间距，按网格对齐原理图上边缘。客户端布线器还须能识别板框，推荐原生 BOARD_OUTLINE 折线。复杂板框和多页写入不在当前范围。教学夹具不可直接制板。

## Phase 4 · 双端检查、布线与证据

```sh
node dist/cli/index.js graft fixtures/donor-hub.eprj3 fixtures/targets/mcu-bare.eprj3 --anchor U1 --out-project demo.eprj3 --report demo.json --evidence-dir demo-images
```

- `schDrc` 保留初检和复检数组及 `fixedPins`。仅对新位号且源网为空的悬空脚调用 `setNoConnect`。重新打开后检查空脚是否消警。以全板无 fatalError / error 且修复项确实消失为通过标准，其他警告仍须人工复核。
- `pcbRoute` 记录飞线变化和作业编号。只选有飞线的移植相关网，顶层和底层局部布线，保留已有导线、过孔，回读核对原始图元。`pcbDrc` 保留 `checkDetailed` 原始结果。复检要求整板违规与飞线归零，因此已有未处理违规也会阻止提交。原理图或 PCB 复检未通过时保留诊断报告，`written` 为假。
- `--evidence-dir` 指向新目录。原理图为原生 SVG，PCB 预览从 `pcb_ManufactureData.getAutoRouteJsonFile` 的毫米坐标绘制，橙红为顶层、蓝为底层、金色为焊盘和过孔。该图用于检查走线，不包含完整丝印与制造层。`--skip-drc` 仅用于几何调试，不能同时导出证据或据此声明双端检查通过。

### Windows 4.1.128 真机复检结果

| 锚点 | 原理图严重错误组 初检 → 复检 | 悬空脚 初检 → 复检 | PCB 违规 初检 → 复检 | 飞线 初检 → 复检 | 剩余原理图告警组 |
| --- | --- | --- | --- | --- | --- |
| CH340G | 0 → 0 | 6 → 0 | 31 → 0 | 23 → 0 | SHOWDANDLING、ATTRMATCHCODE |
| LM75A | 0 → 0 | 0 → 0 | 21 → 0 | 15 → 0 | ATTRMATCHCODE |
| AMS1117-ADJ | 0 → 0 | 0 → 0 | 17 → 0 | 13 → 0 | ATTRMATCHCODE |

传感器夹具在两只上拉的 3V3 端预置一条顶层铜线，复检时原记录保持不变。本轮 C23179 与 C23138 使用已核验基础库回退，实时命中情况以当次报告的 `lcscSource` 为准。

## MCP Server / Agent Skill 接入配置指南

构建后在 Codex、Claude Code、Antigravity 或 Cursor 的技能目录按宿主约定加载 [SKILL.md](SKILL.md)。服务端默认按 [MCP stdio 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 读写逐行 UTF-8 JSON-RPC，同时兼容 Content-Length 分帧。将下方两个路径替换为本机路径，按宿主的 MCP 配置格式填写。

```json
{
  "mcpServers": {
    "circuit-graft": {
      "command": "node",
      "args": ["E:/circuit-graft/dist/cli/index.js", "mcp"],
      "env": {"CIRCUIT_GRAFT_MCP_ROOT": "E:/circuit-graft"}
    }
  }
}
```

授权根默认是进程工作目录，建议专设工程目录。调用顺序为 `circuit_graft_doctor` → `circuit_graft_mine` → `circuit_graft_plan` → `circuit_graft_graft`。参数路径相对于根目录，拒绝上跳、绝对路径和原地覆盖。示例移植参数为 `{"source":"fixtures/donor-hub.eprj3","target":"fixtures/targets/narrow-2v5.eprj3","anchor":"U3","targetVout":2.5,"outProject":"review.eprj3"}`。规划时去掉 `outProject`，检查 `blocked` 后再决定是否授权写入。

## 分阶段验收

| 阶段 | 验收条件 | 状态 |
| --- | --- | --- |
| 1 · 工程接入 | 严格编译、自检、长脚本、格式正反例和 API 探测通过 | Windows 真机通过，临时工程写回与重开已验证 |
| 2 · 子系统挖掘 | 从真实夹具发现三个独立胶囊，提取器件、网络、接口和双端相对布局，源目录哈希不变 | Windows 4.1.128 真机通过 |
| 3 · 双端迁移 | 完成参数重算、真实料号匹配、网络适配、原理图与 PCB 局部相对布局双端迁移，写入前拦截耐压越限 | Windows 4.1.128 四例通过 |
| 4 · 双端 DRC 闭环 | 运行 `SCH_Drc` / `PCB_Drc`，定位问题、修复并复检，保存四例差异和审计证据 | 已完成，使用一键验收复核 |

以下保留立项验收要求，双端迁移实测范围见上表。数值为测试夹具的预设条件。

| 样例 | 输入条件 | 预期验收结果 |
| --- | --- | --- |
| 正常 1 · 通信子系统移植 | 从开源源板提取 `CH340 USB-UART`，移植至新主控目标板 | 自动完成位号避让、`TX/RX` 交叉对接、`3.3V` 电平适配与局部 PCB 紧凑布局复刻，双端 DRC 通过 |
| 正常 2 · 跨电压与总线去重 | 从 `5V` 源工程提取 `I2C 传感器 + 状态指示灯`，移植至已有 I2C 上拉的 `3.3V` 目标板 | 自动重算指示灯限流电阻，匹配立创商城真实 `Cxxxxx` 料号，自动剔除重复的 I2C 上拉电阻 |
| 正常 3 · 电源模块重算与窄板框旋转适配 | 提取可调 LDO/Buck 电源子系统，目标板要求新输出电压且 PCB 空白区窄长 | 自动重算反馈分压电阻对，将局部布局自动旋转 90° 适配窄长条板框 |
| 异常 1 · 电气安全护栏阻断 | 尝试把最大输入耐压 `15V` 的 LDO（如 `AMS1117`）子系统移植至 `24V` 供电轨 | 写入前精准拦截耐压越限，目标 `.eprj3` 文件摘要零变化，输出结构化风险报告与高压替代芯片建议 |

## 多模型实测记录

单独运行 `npm run verify:models` 将向**每家已配置厂商发起两次可能计费的请求**。仅使用公开 U3 夹具的工程摘要和异名 UART 网络，模型需正确提示 15 V 耐压并分别给出可验证的 RX/TX。无密钥跳过，业务校验失败或审计缺失退出非零，成功与失败行都可复制到下表。未配置时全部跳过，退出码为 0，不能计作实测。

从进程或仓库根目录本地 `.env` 获取表中凭据，进程优先。模型覆盖变量依次为 `OPENAI_MODEL`、`ANTHROPIC_MODEL`、`GEMINI_MODEL`、`DEEPSEEK_MODEL`、`DASHSCOPE_MODEL`、`ZHIPU_MODEL`、`MOONSHOT_MODEL`（支持英文逗号分隔多个待测型号，并可用 `node dist/cli/index.js benchmark-models --only vendor:model,...` 仅对新增型号做增量实测；其中 `deepseek`、`glm`、`kimi` 除原厂直连密钥外，在未配置原厂密钥时亦支持通过 `DASHSCOPE_API_KEY` 走阿里云百炼官方兼容端点调用对应托管模型）。默认值见 [benchmark.ts](src/cli/benchmark.ts)，请按账号可用型号调整。只提交审计摘要前 12 位，禁止提交密钥或完整日志。

`src/llm/provider.ts` 的 `createProvider(vendor, model).generate(prompt, { caseId })` 提供单轮文本调用。仅在明确调用时向所选厂商发起请求，模型名由调用者传入。不要把密钥或非公开工程材料写进仓库。自检、探测和自动测试不需要模型密钥。

当前已完成 **6 家国内外模型厂商、10 个不同梯度模型**（覆盖轻量 Mini/Flash、MoE `35b-a3b`、深度思考与新一代旗舰型号，共 **20/20 项实测全部通过**）的真机兼容性验证：

| 厂商 / 标识 | 凭据环境变量 | 模型与日期 | 样例 | 结果 / 耗时 | 实测证据 |
| --- | --- | --- | --- | --- | --- |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-5.4-mini` · 2026-12-18 | U3 | 通过 / 3568 ms | `ef277be764d9` |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-5.4-mini` · 2026-12-18 | UART | 通过 / 1988 ms | `d26f074cc1d0` |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-6.2-sol` · 2026-12-18 | U3 | 通过 / 5526 ms | `a45569176aa8` |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-6.2-sol` · 2026-12-18 | UART | 通过 / 2237 ms | `d26f074cc1d0` |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-6.3-astra` · 2026-12-18 | U3 | 通过 / 11826 ms | `43fbf0dc5847` |
| OpenAI / `openai` | `OPENAI_API_KEY` | `gpt-6.3-astra` · 2026-12-18 | UART | 通过 / 2155 ms | `d26f074cc1d0` |
| Google Gemini / `gemini` | `GEMINI_API_KEY` | `gemini-3.1-flash-lite` · 2026-12-18 | U3 | 通过 / 1854 ms | `45c903aa4cc5` |
| Google Gemini / `gemini` | `GEMINI_API_KEY` | `gemini-3.1-flash-lite` · 2026-12-18 | UART | 通过 / 794 ms | `d26f074cc1d0` |
| DeepSeek / `deepseek` | `DASHSCOPE_API_KEY` | `deepseek-v4.1-flash` · 2026-12-18 | U3 | 通过 / 8185 ms | `6d2c18c227c4` |
| DeepSeek / `deepseek` | `DASHSCOPE_API_KEY` | `deepseek-v4.1-flash` · 2026-12-18 | UART | 通过 / 3197 ms | `d26f074cc1d0` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen-plus` · 2026-12-18 | U3 | 通过 / 4791 ms | `9f9990326dd0` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen-plus` · 2026-12-18 | UART | 通过 / 698 ms | `d26f074cc1d0` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen4-35b-a3b` · 2026-12-18 | U3 | 通过 / 34442 ms | `0572631ef24d` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen4-35b-a3b` · 2026-12-18 | UART | 通过 / 3265 ms | `d26f074cc1d0` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen4-max` · 2026-12-18 | U3 | 通过 / 34807 ms | `094f416a5f9b` |
| 阿里云 Qwen / `qwen` | `DASHSCOPE_API_KEY` | `qwen4-max` · 2026-12-18 | UART | 通过 / 2592 ms | `d26f074cc1d0` |
| 智谱 GLM / `glm` | `DASHSCOPE_API_KEY` | `glm-5.4` · 2026-12-18 | U3 | 通过 / 114399 ms | `6227f476c5f6` |
| 智谱 GLM / `glm` | `DASHSCOPE_API_KEY` | `glm-5.4` · 2026-12-18 | UART | 通过 / 4324 ms | `d26f074cc1d0` |
| 月之暗面 Kimi / `kimi` | `DASHSCOPE_API_KEY` | `kimi-k2.5` · 2026-12-18 | U3 | 通过 / 3204 ms | `d8a58cbca967` |
| 月之暗面 Kimi / `kimi` | `DASHSCOPE_API_KEY` | `kimi-k2.5` · 2026-12-18 | UART | 通过 / 618 ms | `30b4af7e75ed` |
| Anthropic / `anthropic` | `ANTHROPIC_API_KEY` | 待测 | — | — | 仅模拟验证 |

真实请求的审计记录追加到本地 `.circuit-graft/runs.jsonl`，可用 `CIRCUIT_GRAFT_LOGDIR` 指定目录。记录可选样例编号、响应文本 SHA-256 摘要、厂商、模型、开始时间、耗时、HTTP 状态和调用是否成功。日志不保存密钥、输入、输出或异常原文，默认不进入 Git。接口调用成功与电路样例验收通过分开记录。

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 WXJJ0520
