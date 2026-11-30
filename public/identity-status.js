export function loadedIdentityStatus(request){
  if(request?.status==='succeeded')return '身份已加载；最近一次模型请求成功';
  if(request?.status==='failed')return request.code==='encrypted_history_incompatible'
    ?'身份已加载，但历史密文不兼容；需要处理上下文后重试'
    :'身份已加载，但最近一次模型请求失败';
  return '身份已加载；模型请求尚未验证';
}
