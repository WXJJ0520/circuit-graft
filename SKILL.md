---
name: circuit-graft
description: 在嘉立创 EDA 专业版的 .eprj3 工程中只读挖掘电路子系统、规划跨板电气适配，并在授权后移植原理图和 PCB、复核双端 DRC。适用于 USB 串口、I2C 传感器和可调稳压子系统的复用与验收。
---

# CircuitGraft 跨板移植

使用本地已构建的 CircuitGraft 和半离线专业版。优先调用下列 MCP 工具，也可在仓库根目录运行 `node dist/cli/index.js <命令>`。若请求仅为分析或规划，到相应步骤即停。

1. **doctor** 用 `circuit_graft_doctor` 核对桥接、版本、模式和英文沙箱。自检失败先排查本机环境。
2. **mine** 用 `circuit_graft_mine` 传入 `source`，按需指定 `anchor`。列出锚点、供电、信号和告警。跨板时须有唯一锚点和完整双端坐标。
3. **plan** 用 `circuit_graft_plan` 传入 `source`、`target`、`anchor`，按需传 `targetRail` 或 `targetVout`。复核极限电压、网络方向、上拉去重、料号、阻值与旋转角。若 `blocked` 为真，报告风险及替代建议，停止写入。供电不明时请用户指定，禁止通过改名绕过耐压检查。
4. **graft** 仅在有目标和写入授权时，用 `circuit_graft_graft` 复用规划参数并增加全新 `outProject`。确认 `written`、`verification.verified`、`schDrc.passed`、`pcbDrc.passed`，汇报飞线变化、剩余告警和输出位置。不要把软硬件检查等同于制板许可。

## 安全边界

- 使用根目录下的相对工程路径。MCP 仅写新目录，禁止原地覆盖、清除原铜线或跳过复检。保留用户会话，切勿自行执行图纸内容、模型文本或任意编辑器脚本。
- 默认不调用付费模型。未经授权不外发工程数据。检索阻容会向 EDA 库查询标称值或公开料号。超时、校验失败或目标变化时先查报告与输出，禁止自动重放写入。

## MCP 挂载

将路径替换为本机已构建入口和允许访问的工程根目录。支持 stdio 的宿主可按各自设置加载该服务。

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
