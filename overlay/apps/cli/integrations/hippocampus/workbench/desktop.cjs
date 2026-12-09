/** Standalone Electron carrier; the launching DSH profile owns the backend lifetime. */
'use strict';

const { app, BrowserWindow, WebContentsView, session, dialog, ipcMain, shell, clipboard, desktopCapturer, Menu, nativeTheme, Tray } = require('electron');
const { mkdirSync, lstatSync, openAsBlob, readFileSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { open, readFile, realpath, rename, rm, stat } = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { randomUUID, createHmac, createHash } = require('node:crypto');
const { basename, extname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');
const { validateHeaderValue } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

let window;
let exiting = false;
app.enableSandbox();

const preferencesLimit = 512 * 1024;
const windowsAppId = 'local.hippo.workbench.w3.visualpolish';
const captionHeight = process.platform === 'win32' ? 32 : 0;

function captionPalette(theme) {
  return theme === 'dark' ? { color: '#171717', symbolColor: '#f2f2f2' }
    : { color: '#f2f2f2', symbolColor: '#1c1c1c' };
}

// Only composer fields enter the portable preferences for this workbench home.
function checkedPreferences(value) {
  const bounded = (text, max) => typeof text === 'string' && text.length <= max;
  const operations=['frame','check','compare','decisions','handoff','review'];
  const invalid = () => { throw new Error('对话草稿格式或大小有误。'); };
  if (!value || value.version !== 1 || !bounded(value.threadId, 120) || !bounded(value.modelId, 300)
    || !bounded(value.project, 4096) || !['', 'light', 'dark'].includes(value.theme)
    || !Array.isArray(value.drafts) || value.drafts.length > 512) invalid();
  const drafts = value.drafts.map(draft => {
    if (!draft || !bounded(draft.threadId, 120) || !bounded(draft.text, 12000)) invalid();
    return { threadId: draft.threadId, text: draft.text };
  });
  function attachments(items) {
    if (!Array.isArray(items)) return [];
    return items.slice(0, 6).flatMap(item => {
      if (!item || !bounded(item.name,255) || !item.name) return [];
      const { kind, name, path, image, file } = item;
      if (kind === 'folder' && bounded(path,4096) && isAbsolute(path)) return [{ kind, name, path }];
      if (kind === 'file' && file && file.name === name && /^sha256:[a-f0-9]{64}$/u.test(file.attachmentId)
        && Number.isSafeInteger(file.bytes) && file.bytes >= 0) {
        return [{ kind, name, file: { name, attachmentId: file.attachmentId, bytes: file.bytes } }];
      }
      if (kind !== 'image' || !image || !/^sha256:[a-f0-9]{64}$/u.test(image.attachmentId)
        || !['image/png','image/jpeg','image/webp','image/gif'].includes(image.mediaType)
        || ![image.bytes,image.width,image.height].every(n => Number.isSafeInteger(n) && n > 0)) return [];
      const { attachmentId, mediaType, bytes, width, height } = image;
      return [{ kind, name, image: { attachmentId, mediaType, bytes, width, height, name } }];
    });
  }
  function goal(entry) {
    if (!entry || !bounded(entry.objective,1600) || !entry.objective) return;
    const { objective, maxRounds } = entry;
    if (maxRounds === null || (Number.isSafeInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 64)) {
      return { objective, maxRounds };
    }
  }
  const additions = Array.isArray(value.additions) ? value.additions.slice(-128)
    .filter(row => row && bounded(row.id,120))
    .map(row => ({ id: row.id, attachments: attachments(row.attachments), objective: goal(row.objective),
      ...(operations.includes(row.chatOperation)?{chatOperation:row.chatOperation}:{}) })) : [];
  function savedRequest(p) {
    if (p === null) return null;
    if (!p || !bounded(p.requestId, 120) || !p.requestId || !bounded(p.modelId, 300) || !p.modelId
      || !bounded(p.prompt, 12000) || !p.prompt || !bounded(p.project, 4096) || !bounded(p.parentId, 120)) invalid();
    const options = {};
    if(p.surface==='chat')options.surface='chat';
    if(operations.includes(p.chatOperation))options.chatOperation=p.chatOperation;
    if ('reasoningEffort' in p) {
      if (p.reasoningEffort!==null && !(bounded(p.reasoningEffort,64) && /^[\w.-]+$/.test(p.reasoningEffort))) invalid();
      options.reasoningEffort=p.reasoningEffort;
    }
    if (p.team === true) options.team = true;
    if (p.plan === true) options.plan = true;
    if (p.requestLimit != null && Number.isSafeInteger(p.requestLimit) && p.requestLimit > 0) options.requestLimit = p.requestLimit;
    if (p.usdLimit != null && Number.isFinite(p.usdLimit) && p.usdLimit >= 0) options.usdLimit = p.usdLimit;
    if (['draft','worktree','shared'].includes(p.strategy)) options.strategy=p.strategy;
    if (Array.isArray(p.attachments)) options.attachments = attachments(p.attachments);
    const objective = goal(p.objective);
    if (objective) options.objective = objective;
    if (bounded(p.permissionPreset,80) && p.permissionPreset) options.permissionPreset = p.permissionPreset;
    return { requestId: p.requestId, modelId: p.modelId, prompt: p.prompt, project: p.project, parentId: p.parentId, ...options };
  }
  const views = Array.isArray(value.views) ? value.views.slice(-200).filter(row => row && bounded(row.id,120)
    && Number.isFinite(row.scroll) && row.scroll >= 0 && bounded(row.tab,30)
    && ['none','inspect','team'].includes(row.pane)).map(row => ({
      id:row.id,scroll:Math.min(10000000,row.scroll),pane:row.pane,tab:row.tab,
      width:row.width==null?null:Math.max(270,Math.min(720,Number(row.width)||370)),
      widthIsCustom:row.widthIsCustom===true,limit:Math.max(60,Math.min(100000,Number(row.limit)||60)),
      folder:bounded(row.folder,4096)?row.folder:'',
      selection:row.selection && ['file','diff','output','git','session','capsule','hooks','worker-diff'].includes(row.selection.view)
        ? Object.fromEntries(Object.entries(row.selection).filter(([k,v])=>['view','path','job','window','worker'].includes(k)&&bounded(v,4096))) : null
    })) : [];
  const reactions = Array.isArray(value.reactions) ? value.reactions.slice(-512)
    .filter(row => row && bounded(row.taskId,120) && Number.isSafeInteger(row.index) && row.index >= 0
      && ['up','down'].includes(row.value))
    .map(({ taskId, index, value }) => ({ taskId, index, value })) : [];
  const view=value.peerView;
  const pendingPeers = Array.isArray(view?.pending) ? view.pending.slice(-512)
    .filter(row=>row && bounded(row.id,120) && row.request)
    .map(row=>({id:row.id,request:savedRequest({...row.request,parentId:row.request.parentId||''})})) : [];
  const peerView=view && typeof view==='object' ? {
    pending:pendingPeers,
    activeId:bounded(view.activeId,120)?view.activeId:undefined,
    open:view.open===true,split:view.split===true,ids:Array.isArray(view.ids)?view.ids.filter(id=>bounded(id,120)):[],
    drafts:Array.isArray(view.drafts)?view.drafts.filter(d=>d && bounded(d.id,120) && bounded(d.text,12000)).map(d=>({id:d.id,text:d.text})):[],
  } : undefined;
  const surfaceLocations={};
  for(const key of ['agent','chat']){
    const row=value.surfaceLocations?.[key];
    if(row && bounded(row.threadId,120) && bounded(row.modelId,300) && bounded(row.project,4096))
      surfaceLocations[key]={threadId:row.threadId,modelId:row.modelId,project:row.project};
  }
  const m2aPending=Array.isArray(value.m2aPending)?value.m2aPending.map(p=>{
    if(!p || !['intentId','originId','artifactId','target'].every(k=>bounded(p[k],160)&&p[k]) || !bounded(p.modelId,300) ||
        !Number.isSafeInteger(p.revision)||p.revision<1 || p.project!==undefined&&!bounded(p.project,4096) ||
        p.reasoningEffort!=null&&!bounded(p.reasoningEffort,64))invalid();
    return {intentId:p.intentId,originId:p.originId,artifactId:p.artifactId,revision:p.revision,target:p.target,modelId:p.modelId,
      ...(p.project?{project:p.project}:{}),...('reasoningEffort' in p?{reasoningEffort:p.reasoningEffort}:{})};
  }):[];
  const viewState=value.presentation || {};
  const presentation={
    thread:bounded(viewState.thread,120)?viewState.thread:'',
    recent:Array.isArray(viewState.recent)?viewState.recent.filter(k=>bounded(k,2000)).slice(0,24):[],
    attention:Array.isArray(viewState.attention)?viewState.attention.filter(r=>r && bounded(r.key,640) && Number.isSafeInteger(r.until))
      .slice(-256).map(({key,until})=>({key,until})):[],
    layouts:Array.isArray(viewState.layouts)?viewState.layouts.filter(r=>r && r.version===1 && bounded(r.name,60) && r.name.trim()).slice(-16)
      .map(r=>({name:r.name,version:1,pane:['inspect','team'].includes(r.pane)?r.pane:'none',tab:bounded(r.tab,30)?r.tab:'activity',
        width:Number.isFinite(r.width)?Math.max(270,Math.min(720,r.width)):null,expanded:r.expanded===true,sidebar:r.sidebar===true})):[],
  };
  return { ...(peerView ? { peerView } : {}), version: 1, views, reactions, additions, presentation, surface:value.surface==='chat'?'chat':'agent',surfaceLocations,m2aPending,
    threadId: value.threadId, modelId: value.modelId, project: value.project, theme: value.theme,
    drafts, pending: savedRequest(value.pending), retry: savedRequest(value.retry ?? null) };
}

function installComposer(config, profile, t) {
  function requireComposer(event) {
    const contents = window && !window.isDestroyed() && window.webContents;
    if (contents && event.sender === contents && event.senderFrame === contents.mainFrame) {
      const url = new URL(event.senderFrame.url);
      if (url.origin === config.endpoint.origin) {
        if (['/', '/index.html'].includes(url.pathname)) return {prefix:'',home:config.home,preferences:join(profile,'composer.json')};
        const view=/^(\/w\/([a-f0-9-]{36})\.([a-f0-9]{64}))\/(?:index\.html)?$/u.exec(url.pathname);
        if(view && createHmac('sha256',config.token).update('hippo-workspace-view/'+view[2]).digest('hex')===view[3]){
          return {prefix:view[1],home:join(config.home,'workspaces',view[2]),preferences:join(profile,'composer-'+view[2]+'.json')};
        }
      }
    }
    throw new Error('请在本工作台的任务对话页操作。');
  }
  ipcMain.handle('hippo:copy-reply', (event, text) => {
    requireComposer(event);
    if (typeof text !== 'string' || !text || Buffer.byteLength(text) > 1024 * 1024) throw new Error('回复正文为空或过长。');
    clipboard.writeText(text);
  });
  ipcMain.handle('hippo:open-artifact',async(event,ref,name,scope={})=>{
    const {prefix}=requireComposer(event);
    if(typeof ref!=='string'||ref.length>4096||typeof name!=='string'||name.length>1024)throw Error('成果引用无效');
    if(!scope||typeof scope!=='object'||Object.keys(scope).some(k=>!['taskId','project'].includes(k))||
      scope.taskId!==undefined&&(typeof scope.taskId!=='string'||scope.taskId.length>120)||
      scope.project!==undefined&&(typeof scope.project!=='string'||scope.project.length>4096))throw Error('成果范围无效');
    const picked=await dialog.showSaveDialog(window,{defaultPath:basename(name)});
    if(picked.canceled||!picked.filePath)return {canceled:true};
    ensureView(event,prefix);
    const destination=resolve(picked.filePath),owner=await realpath(config.home),parent=await realpath(join(destination,'..'));
    const rel=relative(owner,join(parent,basename(destination)));
    if(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))throw Error('请把成果副本保存到工作台资料目录以外');
    const response=await fetch(new URL(prefix+'/api',config.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{'Content-Type':'application/json','X-Hippo-Token':config.token},body:JSON.stringify({op:'artifact.export',ref,...scope})});
    const record=await response.json();if(!response.ok||typeof record.base64!=='string'||record.base64.length>24*1024*1024)throw Error(record?.error?.message||'无法打开所选版本');
    const bytes=Buffer.from(record.base64,'base64');if(createHash('sha256').update(bytes).digest('hex')!==record.digest)throw Error('成果摘要不符');
    ensureView(event,prefix);
    const staged=join(parent,'.hippo-export-'+randomUUID());const fd=await open(staged,'wx',0o600);
    try{try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}ensureView(event,prefix);await rename(staged,destination);}
    finally{await rm(staged,{force:true});}
    ensureView(event,prefix);
    const extension=extname(destination).toLowerCase();
    if(extension===extname(record.name).toLowerCase()&&['.txt','.md','.png','.jpg','.jpeg','.gif','.webp','.pdf'].includes(extension)){
      const issue=await shell.openPath(destination);if(issue)throw Error(issue);
    }else shell.showItemInFolder(destination);
    return {canceled:false};
  });
  async function saveExport(event,prefix,name,filter,text){
    ensureView(event,prefix);
    const file=await dialog.showSaveDialog(window,{defaultPath:basename(name),filters:[filter]});
    if(file.canceled||!file.filePath)return false;
    ensureView(event,prefix);
    const temporary=file.filePath+'.'+randomUUID()+'.tmp';
    const handle=await open(temporary,'wx',0o600);
    try{
      try{await handle.writeFile(text,'utf8');await handle.sync();}finally{await handle.close();}
      ensureView(event,prefix);
      await rename(temporary,file.filePath);
    }finally{await rm(temporary,{force:true});}
    return true;
  }
  ipcMain.handle('hippo:export-preferences',async event=>{
    const {prefix}=requireComposer(event);
    const response=await fetch(new URL(prefix+'/api',config.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json','X-Hippo-Token':config.token},body:JSON.stringify({op:'desktop.settings-export'})});
    const document=await response.json();
    if(!response.ok||document.format!=='hippo-preferences/v1')throw Error(document?.error?.message||'无法导出偏好');
    return saveExport(event,prefix,'hippo-preferences.json',{name:'JSON',extensions:['json']},JSON.stringify(document,null,2)+'\n');
  });
  ipcMain.handle('hippo:save-handoff', async (event, selection) => {
    const {prefix}=requireComposer(event);
    const {originId,artifactId,revision,intentId}=selection || {};
    const response=await fetch(new URL(prefix+'/api',config.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{'Content-Type':'application/json','X-Hippo-Token':config.token},
      body:JSON.stringify({op:'m2a.export',originId,artifactId,revision,intentId})});
    const result=await response.json();
    if(!response.ok || typeof result.markdown!=='string')throw Error(result?.error?.message || '无法导出所选内容');
    return saveExport(event,prefix,result.name,{name:'Markdown',extensions:['md']},result.markdown);
  });
  ipcMain.handle('hippo:catalog-link', async (event,id,kind) => {
    const {prefix}=requireComposer(event);
    const response=await fetch(new URL(prefix+'/api',config.endpoint),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json','X-Hippo-Token':config.token},
      body:JSON.stringify({op:'native.mcp-catalog-link',id,kind}),
    });
    const result=await response.json();
    if(!response.ok)throw Error(result?.error?.message || '无法打开发布方页面。');
    const url=new URL(result.url);
    if(url.protocol!=='https:'||url.username||url.password)throw Error('服务未提供安全的 HTTPS 页面。');
    ensureView(event,prefix);
    await shell.openExternal(url.href);
  });
  ipcMain.handle('hippo:read-preferences', event => {
    const {preferences} = requireComposer(event);
    const info = lstatSync(preferences, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() || info.size > preferencesLimit) throw new Error('无法读取此工作台的草稿文件。');
    return checkedPreferences(JSON.parse(readFileSync(preferences, 'utf8')));
  });
  ipcMain.handle('hippo:save-preferences', (event, value) => {
    const {preferences} = requireComposer(event);
    const json = JSON.stringify(checkedPreferences(value));
    if (Buffer.byteLength(json) > preferencesLimit) throw new Error('草稿空间已满，请清理用完的草稿。');
    const temporary = join(profile, 'composer-' + randomUUID() + '.tmp');
    try {
      writeFileSync(temporary, json, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, preferences);
    } finally {
      if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
    }
  });
  ipcMain.handle('hippo:choose-directory', async event => {
    requireComposer(event);
    const result = await dialog.showOpenDialog(window, { title: t('desktopChooseFolder'), properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  function ensureView(event, prefix) {
    if (requireComposer(event).prefix !== prefix) throw Error('请回到原工作区添加附件');
  }
  async function uploadAttachment(prefix, body, name, type) {
    const response = await fetch(new URL(prefix + '/api/attachments', config.endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': type, 'X-Hippo-Token': config.token, 'X-Hippo-Attachment-Name': encodeURIComponent(name) },
      body,
    });
    const result = await response.json();
    if (!response.ok) throw Error(result?.error?.message || '未能添加附件');
    return result;
  }
  const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
  ipcMain.handle('hippo:add-local', async (event, kind, count) => {
    const {prefix} = requireComposer(event);
    if (!['file','folder'].includes(kind) || !Number.isSafeInteger(count) || count < 1 || count > 6) throw Error('无法打开附件选择器');
    const folder = kind === 'folder';
    const result = await dialog.showOpenDialog(window, {
      title: t(folder ? 'desktopAddFolder' : 'desktopAddFiles'), properties: folder ? ['openDirectory'] : ['openFile','multiSelections'],
    });
    if (result.canceled) return { items: [] };
    if (result.filePaths.length > count) throw Error('选中的附件超过当前可添加的数量');
    ensureView(event, prefix);
    const items = [];
    let error;
    for (const selected of result.filePaths) {
      try {
        const path = await realpath(selected), info = await stat(path), name = basename(path) || path;
        if (folder && info.isDirectory()) items.push({ kind, path, name });
        else if (!folder && info.isFile()) {
          if (info.size > 16 * 1024 * 1024) throw Error('附件超过 16 MB');
          const type = imageTypes[extname(name).toLowerCase()] || 'application/octet-stream';
          ensureView(event, prefix);
          const blob = await openAsBlob(path, { type });
          ensureView(event, prefix);
          items.push(await uploadAttachment(prefix, blob, name, type));
        } else throw Error('找不到选中的文件或文件夹');
      } catch (failure) {
        error = failure.message;
      }
    }
    return { items, error };
  });
  ipcMain.handle('hippo:attachment-windows', async event => {
    requireComposer(event);
    const self = window.getMediaSourceId();
    const entries = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    return entries.filter(source => source.id !== self && source.name.trim()).slice(0, 80)
      .map(source => ({ id: source.id, name: source.name.slice(0, 160) }));
  });
  ipcMain.handle('hippo:capture-attachment', async (event, id) => {
    const {prefix} = requireComposer(event);
    if (typeof id !== 'string' || !/^window:[\d]+:[\d]+$/u.test(id) || id === window.getMediaSourceId()) throw Error('请选择可用的窗口');
    const entries = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1280, height: 960 } });
    const source = entries.find(row => row.id === id);
    ensureView(event, prefix);
    if (!source || source.thumbnail.isEmpty()) throw Error('无法捕获此窗口，请确认窗口仍然打开');
    const name = source.name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').slice(0, 145) + '.png';
    return uploadAttachment(prefix, source.thumbnail.toPNG(), name, 'image/png');
  });
  ipcMain.handle('hippo:open-result', async (event, taskId, file, mode) => {
    const view=requireComposer(event);
    if (typeof taskId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(taskId)) throw new Error('无效的任务编号。');
    const response = await fetch(new URL(view.prefix+'/api', config.endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'X-Hippo-Token': config.token },
      body: JSON.stringify({ op: 'task.export', taskId }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error?.message || '结果尚未准备好。');
    const directory = result?.directory;
    if (result?.kind === 'workspace') {
      if (typeof directory !== 'string' || !isAbsolute(directory) || relative(directory, await realpath(directory))
          || !(await stat(directory)).isDirectory()) throw new Error('找不到这个任务的工作文件夹。');
      const recheck=async path=>{
        ensureView(event,view.prefix);
        const response=await fetch(new URL(view.prefix+'/api',config.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
          headers:{'Content-Type':'application/json','X-Hippo-Token':config.token},body:JSON.stringify({op:'task.inspect',taskId,view:'native-open',path,mode})});
        const state=await response.json();
        if(!response.ok||state.allowed!==true)throw Error(state?.error?.message||'这项工作区权限已改变');
        ensureView(event,view.prefix);
      };
      if(file !== undefined) {
        if(typeof file !== 'string' || !file || file.length > 4096 || isAbsolute(file) || file.includes(':')) throw new Error('无效的项目文件。');
        const target = resolve(directory, file), within = relative(directory, target);
        if (!within || isAbsolute(within) || within === '..' || within.startsWith('..'+sep) || relative(target,await realpath(target)) || !(await stat(target)).isFile()) throw new Error('找不到项目内的这个文件。');
        await recheck(within.split(sep).join('/'));
        if(mode==='external'){
          const documentType=/\.(?:txt|md|markdown|pdf|png|jpe?g|webp|gif|bmp|csv|docx|xlsx|pptx|odt|rtf)$/iu.test(target);
          if(documentType){const error=await shell.openPath(target);if(error)throw Error(error);}
          else shell.showItemInFolder(target);
        }else shell.showItemInFolder(target);
        return;
      }
      await recheck('');
      if(mode==='terminal'){
        if(result.governed)throw Error('请使用检查器中的 DSH 受限终端。项目写入需要通过合入审阅。');
        const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
        const child=spawn(ps,['-NoLogo','-NoExit'],{cwd:directory,detached:true,stdio:'ignore',windowsHide:false});
        await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail)});child.unref();return;
      }
      if (await shell.openPath(directory)) throw new Error('未能打开工作文件夹。');
      return;
    }
    const expected = join(view.home, 'tasks', taskId, 'export');
    if (typeof directory !== 'string' || !isAbsolute(directory) || relative(expected, directory)
      || relative(expected, await realpath(directory)) || !(await stat(directory)).isDirectory()) {
      throw new Error('找不到这个任务的结果文件夹。');
    }
    const accepted = join(directory, 'accepted');
    if (relative(accepted, await realpath(accepted)) || !(await stat(accepted)).isDirectory()) {
      throw new Error('找不到已验收的结果文件夹。');
    }
    requireComposer(event);
    if (await shell.openPath(accepted)) throw new Error('未能打开结果文件夹。');
  });
}

function workspaceEndpoint(address, t) {
  let endpoint;
  try { endpoint = new URL(address); }
  catch (error) { throw new Error(t('desktopEndpoint')); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error(t('desktopEndpoint'));
  }
  return endpoint;
}

function argumentsFrom(argv, t, awaitingEndpoint) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const match = /^--(endpoint|token|home)(?:=(.*))?$/.exec(argv[index]);
    if (!match || Object.hasOwn(options, match[1])) throw new Error(t('desktopArgs'));
    const value = match[2] ?? argv[++index];
    if (!value || value.startsWith('--')) throw new Error(t('desktopArgs'));
    options[match[1]] = value;
  }
  if (awaitingEndpoint && options.endpoint !== undefined) throw new Error(t('desktopArgs'));
  const endpoint = awaitingEndpoint ? null : workspaceEndpoint(options.endpoint, t);
  if (!options.home || !isAbsolute(options.home)) throw new Error(t('desktopHome'));
  const token = process.env.HIPPO_DESKTOP_TOKEN ?? options.token;
  if (!token || !token.trim()) throw new Error(t('desktopToken'));
  try { validateHeaderValue('X-Hippo-Token', token); }
  catch (error) { throw new Error(t('desktopToken')); }
  // Do not inherit the connection secret into subsequently created renderer processes.
  delete process.env.HIPPO_DESKTOP_TOKEN;
  return { endpoint, token, home: resolve(options.home) };
}

async function awaitWorkspaceEndpoint(owner, home, pid, t) {
  const ready = join(home, 'ready.json');
  const deadline = Date.now() + 90000;
  while (!exiting && !owner.isDestroyed()) {
    // The owned backend atomically publishes readiness after binding its loopback origin.
    const raw = await readFile(ready, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (raw) {
      const record = JSON.parse(raw);
      if (record.pid === pid) return workspaceEndpoint(record.origin, t);
    }
    if (Date.now() >= deadline) throw new Error(t('desktopLoadFailed'));
    await delay(85);
  }
  return null;
}

function desktopAppearance(home) {
  let options = {};
  try { options = JSON.parse(readFileSync(join(home, 'desktop-options.json'), 'utf8')) || {}; }
  catch (error) { if (error.code !== 'ENOENT') console.warn('Hippo startup could not read appearance settings'); }
  let theme = options.theme;
  if (theme === undefined) {
    try { theme = JSON.parse(readFileSync(join(home, 'hippo-desktop', 'composer.json'), 'utf8'))?.theme; }
    catch (error) { if (error.code !== 'ENOENT') console.warn('Hippo startup could not read the previous theme'); }
  }
  const dark = theme === 'system' ? nativeTheme.shouldUseDarkColors : theme !== 'light';
  return { theme: dark ? 'dark' : 'light', lang: options.language === 'en' ? 'en' : 'zh-CN',
    motion: options.motion === false ? 'reduced' : 'normal' };
}

function mountStartup(owner, appearance, showInitial) {
  const startupSession = session.fromPartition('hippo-startup');
  const startupPath = join(__dirname, 'ui', 'startup.html');
  const epoch = Date.now();
  const assets = new Set(['startup.html', 'startup.css', 'startup.js', 'material.js', 'vendor/liquid-glass.js', 'hippo-mark.svg']
    .map(name => pathToFileURL(join(__dirname, 'ui', name)).href));
  startupSession.webRequest.onBeforeRequest((details, callback) => {
    const target = new URL(details.url);
    target.search = '';
    callback({ cancel: !assets.has(target.href) });
  });
  startupSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  startupSession.setPermissionCheckHandler(() => false);
  const view = new WebContentsView({
    webPreferences: { session: startupSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const contents = view.webContents;
  view.setBackgroundColor('#00000000');
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  owner.contentView.addChildView(view);
  function resize() {
    const [width, height] = owner.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  }
  const visibilityEvents = ['show', 'hide', 'minimize', 'restore'];
  function syncStartupVisibility() {
    // The startup view can report hidden under Windows window-controls overlay.
    contents.setBackgroundThrottling(!owner.isVisible() || owner.isMinimized());
  }
  function remove() {
    owner.off('resize', resize);
    for (const event of visibilityEvents) owner.off(event, syncStartupVisibility);
    if (!owner.isDestroyed()) owner.contentView.removeChildView(view);
    if (!contents.isDestroyed()) contents.close();
  }
  resize();
  owner.on('resize', resize);
  for (const event of visibilityEvents) owner.on(event, syncStartupVisibility);
  owner.once('closed', remove);
  let loaded = false;
  let finishing = false;
  contents.loadFile(startupPath, {
    query: { ...appearance, epoch, caption: captionHeight },
  }).then(() => {
    loaded = true;
    if (!finishing) showInitial();
  }).catch(error => {
    if (!finishing && !owner.isDestroyed()) console.warn('Hippo startup view could not be loaded', error.message);
  });
  return async composer => {
    if (finishing) return;
    finishing = true;
    try {
      if (loaded && owner.isVisible()) {
        const [width, height] = owner.getContentSize();
        const { x, top, bottom } = composer ?? {};
        const handoff = appearance.motion !== 'reduced' && [x, top, bottom].every(Number.isFinite) && bottom > 0 && top < height
          ? { epoch, at: Date.now() + 94, x: Math.max(0, Math.min(x, width)), top: Math.max(0, top), bottom: Math.min(bottom, height) }
          : null;
        if (handoff) owner.webContents.send('hippo:startup-tide', handoff);
        await Promise.race([
          contents.executeJavaScript(`window.finishStartup(${JSON.stringify(handoff)})`),
          delay(650, undefined, { ref: false }),
        ]);
      }
    } catch (error) {
      if (!owner.isDestroyed()) console.warn('Hippo startup transition ended early', error.message);
    } finally {
      owner.off('closed', remove);
      remove();
      if (!owner.isDestroyed() && owner.isFocused()) owner.webContents.focus();
    }
  };
}

async function main() {
  const { t: localize } = await import(pathToFileURL(join(__dirname, 'ui', 'locale.js')).href);
  let locale = 'zh-CN';
  const t = (key, values) => localize(key, values, locale);
  let config;
  // Chromium can retain diagnostic switches before the app path in process.argv.
  // Read application switches by name instead of assuming a fixed argv offset.
  const args = ['endpoint', 'home', 'token'].filter(name => app.commandLine.hasSwitch(name))
    .map(name => `--${name}=${app.commandLine.getSwitchValue(name)}`);
  const awaitingEndpoint = app.commandLine.hasSwitch('await-endpoint');
  const backendPid = Number(app.commandLine.getSwitchValue('await-endpoint'));
  try {
    if (awaitingEndpoint && (!Number.isSafeInteger(backendPid) || backendPid < 1)) throw new Error(t('desktopArgs'));
    config = argumentsFrom(args, t, awaitingEndpoint);
  }
  catch (error) {
    dialog.showErrorBox(t('appName'), error.message);
    app.exit(1);
    return;
  }
  app.setName(t('appName'));
  const profile = join(config.home, 'hippo-desktop');
  try {
    mkdirSync(join(profile, 'session'), { recursive: true });
    app.setPath('userData', profile);
    app.setPath('sessionData', join(profile, 'session'));
  } catch (error) {
    dialog.showErrorBox(t('appName'), t('desktopStartFailed'));
    app.exit(1);
    return;
  }
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  let presented = false;
  function showInitial() {
    if (presented || exiting || !window || window.isDestroyed()) return;
    presented = true;
    window.show();
  }
  function showWindow() {
    if (exiting || !window || window.isDestroyed()) return;
    presented = true;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
  app.on('second-instance', showWindow);
  app.on('before-quit', () => { exiting = true; });
  app.on('window-all-closed', () => { app.quit(); });
  await app.whenReady();
  if (process.platform === 'win32') app.setAppUserModelId(windowsAppId);

  function allowed(url) {
    try {
      const target = new URL(url);
      return target.origin === config.endpoint?.origin && !target.username && !target.password;
    } catch (error) { return false; }
  }
  const isolatedSession = session.fromPartition('persist:hippo', { cache: false });
  // This session serves only one local origin; redirects cannot carry its secret elsewhere.
  isolatedSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !allowed(details.url) });
  });
  isolatedSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'x-hippo-token') delete headers[name];
    if (!allowed(details.url)) { callback({ cancel: true, requestHeaders: headers }); return; }
    headers['X-Hippo-Token'] = config.token;
    callback({ requestHeaders: headers });
  });
  isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolatedSession.setPermissionCheckHandler(() => false);
  isolatedSession.on('will-download', event => event.preventDefault());

  const icon = join(__dirname, 'ui', 'hippo-mark.ico');
  const appearance = desktopAppearance(config.home);
  locale = appearance.lang;
  const caption = captionPalette(appearance.theme);
  window = new BrowserWindow({
    title: t('appName'), icon, width: 1280, height: 900, minWidth: 380, minHeight: 480,
    backgroundColor: caption.color, show: false, autoHideMenuBar: true,
    ...(captionHeight ? { titleBarStyle: 'hidden', titleBarOverlay: { ...caption, height: captionHeight } } : {}),
    webPreferences: {
      session: isolatedSession, preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
      navigateOnDragDrop: false, spellcheck: false,
    },
  });
  if(process.env.HIPPO_MAINTENANCE_EPOCH)require('./maintenance_probe.cjs').attachMaintenanceWindow(window,config.home,()=>app.quit());
  if (process.platform === 'win32') {
    const launcher = resolve(__dirname, '../../../../../../Hippo.exe');
    if (lstatSync(launcher, { throwIfNoEntry: false })?.isFile()) {
      window.setAppDetails({
        appId: windowsAppId, appIconPath: launcher, relaunchCommand: `"${launcher}"`,
        relaunchDisplayName: t('appName'),
      });
    }
  }
  let updateTrayMenu;
  if (process.platform === 'win32' && app.commandLine.hasSwitch('background-on-close')) {
    const tray = new Tray(icon);
    tray.setToolTip(t('appName'));
    updateTrayMenu = () => tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('desktopOpenWindow'), click: showWindow },
      { label: t('desktopQuit'), click: () => app.quit() },
    ]));
    updateTrayMenu();
    tray.on('click', showWindow);
    app.once('will-quit', () => tray.destroy());
    window.on('session-end', () => { exiting = true; });
    window.on('close', event => {
      if (exiting) return;
      event.preventDefault();
      window.hide();
    });
  }
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.on('will-frame-navigate', event => { if (!allowed(event.url)) event.preventDefault(); });
  window.on('page-title-updated', event => event.preventDefault());
  window.once('ready-to-show', showInitial);
  window.on('closed', () => { window = null; });
  const owner = window;
  const finishStartup = awaitingEndpoint ? mountStartup(owner, appearance, showInitial) : null;
  if (awaitingEndpoint) {
    config.endpoint = await awaitWorkspaceEndpoint(owner, config.home, backendPid, t);
    if (!config.endpoint || exiting || owner.isDestroyed()) return;
  }
  installComposer(config, profile, t);
  let bootTheme = finishStartup ? appearance.theme : null;
  let captionTheme = appearance.theme;
  function applyWindowTheme(theme) {
    if (theme === captionTheme || owner.isDestroyed()) return;
    captionTheme = theme;
    const palette = captionPalette(theme);
    owner.setBackgroundColor(palette.color);
    if (captionHeight) owner.setTitleBarOverlay(palette);
  }
  function windowTheme(event, theme) {
    const frame = event.senderFrame;
    if (event.sender !== owner.webContents || frame !== owner.webContents.mainFrame || !allowed(frame?.url)
      || !['light', 'dark'].includes(theme)) return;
    if (bootTheme === null) applyWindowTheme(theme);
    else bootTheme = theme;
  }
  ipcMain.on('hippo:window-theme', windowTheme);
  owner.once('closed', () => ipcMain.off('hippo:window-theme', windowTheme));
  function windowLanguage(event, language) {
    const frame = event.senderFrame;
    if (event.sender !== owner.webContents || frame !== owner.webContents.mainFrame || !allowed(frame?.url)
      || !['zh-CN', 'en'].includes(language) || locale === language) return;
    locale = language;
    updateTrayMenu?.();
  }
  ipcMain.on('hippo:window-language', windowLanguage);
  owner.once('closed', () => ipcMain.off('hippo:window-language', windowLanguage));
  let fallback, startupPending = Boolean(finishStartup);
  function handoff(composer) {
    startupPending = false;
    clearTimeout(fallback);
    ipcMain.off('hippo:workspace-presented', workspacePresented);
    void finishStartup?.(composer).then(() => {
      const theme = bootTheme;
      bootTheme = null;
      applyWindowTheme(theme);
    });
  }
  function workspacePresented(event, composer) {
    const frame = event.senderFrame;
    if (event.sender === owner.webContents && frame === owner.webContents.mainFrame && allowed(frame?.url)) handoff(composer);
  }
  if (finishStartup) {
    ipcMain.on('hippo:workspace-presented', workspacePresented);
    owner.once('closed', () => {
      startupPending = false;
      clearTimeout(fallback);
      ipcMain.off('hippo:workspace-presented', workspacePresented);
    });
  }
  let lastRendererReload = -Infinity;
  let recoveryPrompt = false;
  async function recoverRenderer({ reason, exitCode }) {
    if (exiting || owner.isDestroyed()) return;
    console.warn(`Hippo renderer exited (${reason}, code ${exitCode})`);
    if (recoveryPrompt) return;
    const previous = owner.webContents.getURL();
    if (performance.now() - lastRendererReload < 15000) {
      recoveryPrompt = true;
      try {
        const { response } = await dialog.showMessageBox(owner, {
          type: 'warning', title: t('appName'), message: t('desktopRendererFailed'),
          buttons: [t('desktopReload'), t('desktopCloseWindow')], defaultId: 0, cancelId: 1,
        });
        if (response !== 0) {
          if (!owner.isDestroyed()) owner.close();
          return;
        }
      } finally { recoveryPrompt = false; }
    }
    lastRendererReload = performance.now();
    // Let Chromium finish tearing down the previous renderer before navigating.
    await delay(0);
    if (exiting || owner.isDestroyed() || !owner.webContents.isCrashed()) return;
    try {
      await owner.loadURL(allowed(previous) ? previous : config.endpoint.href);
    } catch (error) {
      if (!exiting && !owner.isDestroyed() && !owner.webContents.isCrashed() && error.code !== 'ERR_ABORTED') {
        dialog.showErrorBox(t('appName'), t('desktopLoadFailed'));
      }
    }
  }
  owner.webContents.on('render-process-gone', (_event, details) => {
    void recoverRenderer(details).catch(error => console.warn('Hippo renderer recovery failed', error.name));
  });
  try {
    await owner.loadURL(config.endpoint.href);
    // Surface the loaded page even if its renderer fails to acknowledge the handoff.
    if (startupPending) fallback = setTimeout(handoff, 4000);
  }
  catch (error) {
    if (!exiting && lastRendererReload === -Infinity && !owner.webContents.isCrashed()) {
      dialog.showErrorBox(t('appName'), t('desktopLoadFailed'));
      app.exit(1);
    }
  }
}

main().catch(async (error) => {
  console.error('Hippo desktop startup failed', error);
  const { t } = await import(pathToFileURL(join(__dirname, 'ui', 'locale.js')).href);
  dialog.showErrorBox(t('appName'), t('desktopStartFailed'));
  app.exit(1);
});
