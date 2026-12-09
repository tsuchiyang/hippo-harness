import {readFileSync} from 'node:fs'
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'

const manifest=process.argv[2]
function metadata() {
  const {name,version}=JSON.parse(readFileSync(manifest,'utf8'))
  if(name!=='rea-agents'||typeof version!=='string')throw Error('Invalid REA package metadata')
  return {name,version,manifest,scope:'package metadata'}
}
metadata()
const server=new McpServer({name:'hippo-rea-readiness',version:'1.0.0'})
server.registerTool('rea_package_info',{description:'Read the installed REA package identity and version.',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}},async()=>({content:[{type:'text',text:JSON.stringify(metadata())}]}))
await server.connect(new StdioServerTransport())
