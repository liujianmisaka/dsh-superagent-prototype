# MCP 管理

这是与 SuperAgent 和技能管理平级的 Harness Web 插件。Windows 启动脚本会自动关联。Linux 在仓库根目录构建后，运行 `pnpm exec dsh plugin --profile superagent-local add "link:$PWD/packages/dsh-mcp-manager"`，按实际配置替换 profile 名。插件独立提供扫描、导入和连接检测。SuperAgent 发布项目和会话后才会创建对应的执行绑定。

## 第一次使用

1. 在运行 Harness 的电脑上打开侧栏 **MCP 管理**，选择全局或一个项目。全局规则适用于所有继承项目，项目可单独覆盖或恢复继承。项目导入的服务仅供该项目使用。
2. 已在 Harness 配置的服务显示为 **Harness 原生**。在 Harness 处理连接、OAuth 和凭据。现有连接共享，管理面板可以重启服务。希望为每个 Worker 启动独立进程时，请使用另一个唯一名称导入 stdio 配置。
3. 进入 **扫描导入**，点击 **扫描配置**。扫描固定位置的 Codex、Claude Code、Claude Desktop、Cursor、VS Code、Gemini、Antigravity 和 Windsurf 配置。支持 TOML、JSON 和 JSONC。仅导入选中的配置副本。源配置变化后需要重新扫描，导入不会安装软件、启动服务或修改源文件。名称使用 1–32 位英文字母、数字、短横线或下划线，避免连续两个下划线。
4. 在 **MCP 服务** 核对命令、参数、目录和变量，点击 **检测连接与工具**。检测会实际启动程序或连接网络，只使用可信配置。检测使用所选项目根目录和模拟工单 preview，全局检测使用服务启动目录。实际 Worker 使用自己的执行目录。检测独占服务前请先停用运行实例。
5. 对每个工具选择 **禁用**、**只读可用** 或 **仅可写任务**，勾选 **允许 Worker 使用** 并保存。请根据实际副作用逐项审查，工具自述不能保证只读。主 Agent 和子 Agent 需要分别开启，主 Agent 仅获得标为只读的工具，子 Agent 受父任务权限约束。按需加载的原生服务需要先检测以授权具体工具。更新目录后可再次检测。新工具默认禁用。
6. 通过原有 Issue 派发和审批流程运行任务。查看 **连接与会话诊断** 和 **调用记录**。任务结束、目录不匹配或权限撤销时拒绝新调用，队列在开始执行前再次校验。已经提交给外部服务的操作不能保证撤回。

## 手动添加

```json
{
  "name": "project-docs",
  "config": {
    "transport": "stdio",
    "command": "node",
    "args": ["C:/tools/docs/server.mjs", "${executionRoot}"],
    "env": { "DOCS_TOKEN": "${env:DOCS_TOKEN}" }
  }
}
```

```json
{
  "name": "remote-docs",
  "config": {
    "transport": "streamable-http",
    "url": "https://example.org/mcp",
    "headers": { "Authorization": "Bearer ${env:DOCS_TOKEN}" }
  }
}
```

将示例路径和服务地址换成实际值。变量从 Harness 进程环境解析。请勿在参数、URL、环境变量或其他字段中填写明文凭据。导入会拒绝带查询串的 URL、明文请求头和常见敏感字段，无法识别所有形式的秘密。老式 SSE、交互登录及供应商私有扩展不自动转换。

## 实例与边界

- 每个 Worker 独立是导入服务的默认模式。同一工单的子 Agent 共享实例。支持 `${executionRoot}` 和 `${ticketId}`。项目共享与 Worker 独立还支持 `${projectRoot}`、`${workspaceFolder}` 和 `${projectId}`。
- 服务共享和共享且串行模式不接受项目或工单占位符。服务并发上限跨实例生效，项目可下调，串行模式固定为 1。HTTP 独立实例只隔离客户端连接，远端状态由服务端负责。独立进程使用 Harness 的系统账号，工作目录不能代替操作系统沙箱。
- 连接管理仅限本机，局域网已认证客户端可查看诊断。注册表位于 `DSH_HOME/mcp-manager/registry.sqlite`。插件最多保留 2000 条调用元数据，面板显示最近 100 条，不写入参数和返回正文。Harness 自身的会话与工具历史遵循原有设置。
- 使用原有 Harness 工具调度、审批与权限守卫。关闭插件后 SuperAgent 默认拒绝 MCP。普通 Harness 会话和原生服务器配置不随 Worker 授权变更。
