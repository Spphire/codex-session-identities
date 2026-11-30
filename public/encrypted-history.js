export function encryptedHistoryLabel(value){
  if(!value||value.status==='unknown')return '密文未检查';
  if(['pending','scanning'].includes(value.status))return '密文检查中';
  if(value.status==='unavailable')return '密文检查不可用';
  const c=value.counts??{},total=Object.values(c).reduce((a,b)=>a+b,0);
  if(c.compaction)return `含密文压缩 ${c.compaction}${value.status==='partial'?' · 部分检查':''}`;
  if(total)return `含密文 ${total}${value.status==='partial'?' · 部分检查':''}`;
  return value.status==='partial'?'部分检查，未发现密文':'历史文件未发现密文';
}
export function encryptedHistoryDetail(value){
  const c=value?.counts??{};
  const reason={history_missing:'此机器找不到登记的历史文件；仅有会话索引无法检查密文。',outside_home:'历史文件位于当前 Codex 数据目录之外，本次未读取。',read_failed:'历史文件读取失败，不能判断是否含密文。'}[value?.reason]??'';
  const detail=Object.entries({推理:c.reasoning,压缩上下文:c.compaction,工具参数:c.toolArguments,其他:c.other}).filter(([,n])=>n>0).map(([name,n])=>`${name} ${n}`).join('；');
  return `${reason}${detail?detail+'。':''}仅检查当前登记的历史文件，可能包含已退出模型上下文的旧记录；不代表当前请求或跨身份兼容性。${value?.counts?.compaction?'切换前需由后端核验压缩上下文，必要时先做明文交接。':''}`;
}
