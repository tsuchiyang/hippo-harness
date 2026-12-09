import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const workspace = JSON.parse(process.argv[2])
const server = new McpServer({ name: 'hippo-workbench', version: '1.0.0' })
server.registerTool('workspace_info', {
  description: 'Read the Hippo workspace identity and its registered execution policy.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async () => ({ content: [{ type: 'text', text: JSON.stringify(workspace) }] }))
await server.connect(new StdioServerTransport())
