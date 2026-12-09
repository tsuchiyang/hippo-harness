'use strict';
const {readFile,rename,writeFile} = require('node:fs/promises');
const {mkdirSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');

async function usable(contents){
  for(let i=0;i<100;i++){
    const ready=await contents.executeJavaScript("document.documentElement.dataset.hippoReady==='true' && !document.querySelector('#workbench')?.hidden && !!document.querySelector('#prompt') && !!document.querySelector('#send')").catch(()=>false);
    if(ready)return true;
    await delay(120);
  }
  return false;
}

/** The visible desktop acknowledges a durable composer save before its ordinary quit sequence. */
exports.attachMaintenanceWindow=function(win,home,quit){
  const epoch=process.env.HIPPO_MAINTENANCE_EPOCH;
  if(!epoch)return;
  let frozen=process.env.HIPPO_MAINTENANCE_TRIAL==='1',last,busy=false;
  const dir=join(home,'maintenance');
  const input=(event)=>{if(frozen)event.preventDefault();};
  win.webContents.on('before-input-event',input);
  win.setIgnoreMouseEvents(frozen);
  async function check(){
    if(busy||win.isDestroyed())return;
    busy=true;
    try{
      const command=JSON.parse(await readFile(join(dir,'window-request.json'),'utf8'));
      if(command.epoch!==epoch||command.id===last||!['save','health','resume','quit'].includes(command.action))return;
      last=command.id;
      let ok=true,error='';
      try{
        if(command.action==='save'){
          frozen=true;win.setIgnoreMouseEvents(true);
          ok=await win.webContents.executeJavaScript(`new Promise(resolve=>{
            const timeout=setTimeout(()=>resolve(false),6500);
            window.dispatchEvent(new CustomEvent('hippo-maintenance-save',{detail:ok=>{clearTimeout(timeout);resolve(ok===true)}}));
          })`);
        }else if(command.action==='health'){
          ok=await usable(win.webContents);
          if(!ok)error='工作区恢复、输入框或发送入口未就绪';
        }else if(command.action==='resume'){
          frozen=false;win.setIgnoreMouseEvents(false);
          await win.webContents.executeJavaScript('if(document.body)document.body.inert=false');
        }
      }catch(e){ok=false;error=e.message;}
      const tmp=join(dir,'window-ack.'+epoch+'.tmp');
      await writeFile(tmp,JSON.stringify({id:command.id,ok,error}),{flush:true});
      await rename(tmp,join(dir,'window-ack.json'));
      if(command.action==='quit'&&ok)quit();
    }catch(e){if(e.code!=='ENOENT')console.warn('Maintenance window',e.code??e.name);}
    finally{busy=false;}
  }
  const timer=setInterval(()=>void check(),200);timer.unref();
  win.once('closed',()=>clearInterval(timer));
};

async function probe(){
  const {app,BrowserWindow,session}=require('electron');
  const origin=process.env.HIPPO_PROBE_ORIGIN,home=process.env.HIPPO_PROBE_HOME,token=process.env.HIPPO_DESKTOP_TOKEN;
  delete process.env.HIPPO_DESKTOP_TOKEN;
  if(!/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin??'')||!home||!token)throw Error('缺少本机工作台连接');
  mkdirSync(home,{recursive:true});
  app.setPath('userData',home);
  app.setPath('sessionData',home);
  app.disableHardwareAcceleration();app.enableSandbox();
  app.commandLine.appendSwitch('disable-http-cache');
  app.commandLine.appendSwitch('disable-background-networking');
  await app.whenReady();
  const isolated=session.fromPartition('hippo-health-probe');
  isolated.webRequest.onBeforeSendHeaders((details,done)=>{
    if(new URL(details.url).origin!==origin){done({cancel:true});return;}
    done({requestHeaders:{...details.requestHeaders,'X-Hippo-Token':token}});
  });
  isolated.setPermissionRequestHandler((_sender,_permission,done)=>done(false));
  const win=new BrowserWindow({show:false,webPreferences:{session:isolated,sandbox:true,contextIsolation:true,nodeIntegration:false}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  await win.loadURL(origin+'/');
  if(await usable(win.webContents)){win.destroy();app.exit(0);return;}
  throw Error('输入框、恢复后的工作区或发送入口未就绪');
}
if(process.env.HIPPO_PROBE_ORIGIN)probe().catch(e=>{
  writeFileSync(join(process.env.HIPPO_PROBE_HOME,'error.txt'),String(e.message).slice(0,300),'utf8');
  process.stderr.write('HIPPO_PROBE '+e.message+'\n');require('electron').app.exit(1);
});
