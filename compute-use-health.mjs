import {randomBytes} from 'node:crypto';
import {validThreadId} from './identity-contract.cjs';

export class ComputeUseHealth {
  constructor(bridge){this.bridge=bridge;this.tickets=new Map();}
  async diagnose(threadId){
    if(!validThreadId(threadId))throw new Error('会话 ID 无效');
    const runtime=await this.bridge.connect();
    const report={threadId,pid:runtime.pid??null,status:'unavailable',message:'身份后端未连接，请先正常打开 Codex。',servers:[]};
    if(!runtime.connected)return report;
    try{
      const capability=await this.bridge.call('bridge/tools/capabilities',{},3000);if(capability?.revision!==1)throw Error('unsupported');
      const page=await this.bridge.call('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly',limit:100,cursor:null},8000);
      if(!Array.isArray(page?.data)||page.nextCursor)throw Error('schema');
      const server=page.data.find(x=>x?.name==='cua_repl');
      if(!server){report.message='当前会话未加载 Compute Use 工具宿主。请在 Codex 中打开会话后重试。';return report;}
      const runtimeStatus=['notStarted','starting','connected','authenticationRequired','failed','cancelled','disabled'].includes(server.runtimeStatus)?server.runtimeStatus:'unknown';
      report.servers=[{name:'cua_repl',runtimeStatus,toolCount:server.tools&&typeof server.tools==='object'?Object.keys(server.tools).length:0,discoveryFailed:Boolean(server.toolsError)}];
      if(runtimeStatus==='disabled'){report.status='disabled';report.message='Compute Use 工具已禁用，请在 Codex 设置中启用后重试。';return report;}
      const ready=runtimeStatus==='connected'&&report.servers[0].toolCount>0&&!server.toolsError;
      report.status=ready?'ready':['starting','notStarted'].includes(runtimeStatus)?'reconnecting':'failed';
      report.message=ready?'Compute Use 工具宿主已连接。':report.status==='reconnecting'?'Compute Use 工具宿主正在连接。':'Compute Use 工具宿主连接失败，可请求重新加载。';
      if(['ready','failed'].includes(report.status)){report.confirmation=randomBytes(24).toString('hex');this.tickets.set(report.confirmation,{threadId,pid:report.pid,until:Date.now()+120000});}
    }catch(error){report.status=/unknown method|method not found|not allowed/i.test(error.message??'')?'unsupported':'unavailable';report.message=report.status==='unsupported'?'当前后端不支持 Compute Use 状态检查，请更新身份后端。':'无法读取 Compute Use 状态，可能是工具宿主或连接接口超时。';}
    for(const [key,value] of this.tickets)if(value.until<Date.now())this.tickets.delete(key);
    return report;
  }
  async recover({threadId,confirmation}){
    const ticket=this.tickets.get(confirmation);this.tickets.delete(confirmation);const runtime=await this.bridge.connect();
    if(!validThreadId(threadId)||!ticket||ticket.threadId!==threadId||ticket.until<Date.now()||!runtime.connected||runtime.pid!==ticket.pid)throw Error('状态已变化，请重新检查 Compute Use');
    try{await this.bridge.call('config/mcpServer/reload',{},20000,runtime.pid);}catch{throw Error('Compute Use 重载请求未能确认提交，请重新检查状态。');}
    return {threadId,status:'queued',message:'已提交 Compute Use 工具宿主重载请求。请等待几秒后重新检查。',report:await this.diagnose(threadId)};
  }
}
