function button(label,run) {
  const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=run;return b;
}

const mdHeading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/u;
const mdQuote = /^ {0,3}>[ \t]?/u;
const mdBullet = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]{1,4})(\S.*)|[ \t]*)$/u;
const mdDivider = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const mdSetext = /^ {0,3}(=+|-+)[ \t]*$/u;
const mdFence = /^( {0,3})(\x60{3,}(?!\x60)|~{3,})(.*)$/u;
const mdTableSepCell = /^:?-{1,}:?$/u;
const mdInline = /\\(?<escape>[\\\x60*_[\]|~])|(?<ticks>\x60+)(?<code>[^\n]+?)\k<ticks>(?!\x60)|(?<image>!\[[^\]\n]*\]\((?:<[^>\n]+>|[^()\s]+)\))|\*\*(?<bold>[^*\n]+)\*\*|__(?<strong>[^_\n]+)__|~~(?<strike>[^~\n]+)~~|\*(?<italic>[^*\n]+)\*|\[(?<label>[^\]\n]+)\]\((?:<(?<path>[^>\n]+)>|(?<target>[^()\s]+))\)/gu;

function fenceStart(line) {
  const match = mdFence.exec(line);
  return match && (match[2][0] === '~' || !match[3].includes('\x60')) ? match : null;
}

function blockStart(line) {
  return mdHeading.test(line) || mdQuote.test(line) || mdBullet.test(line)
    || mdDivider.test(line) || fenceStart(line);
}

function hasClosingTicks(text, from, count) {
  for (let i = from; i < text.length;) {
    if (text[i] === '\x60') {
      let end = i;
      while (end < text.length && text[end] === '\x60') end++;
      if (end - i === count) return true;
      i = end;
    } else i++;
  }
  return false;
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const cells = [];
  let current = '';
  let pipes = 0;
  let codeTicks = 0;
  let leadingPipe = false;
  let trailingPipe = false;
  for (let i = 0; i < trimmed.length;) {
    const ch = trimmed[i];
    if (ch === '\x60') {
      let end = i;
      while (end < trimmed.length && trimmed[end] === '\x60') end++;
      const run = end - i;
      if (codeTicks === 0) {
        if (hasClosingTicks(trimmed, end, run)) codeTicks = run;
      } else if (run === codeTicks) {
        codeTicks = 0;
      }
      current += trimmed.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '\\') {
      let end = i;
      while (end < trimmed.length && trimmed[end] === '\\') end++;
      const slashes = end - i;
      if (end < trimmed.length && trimmed[end] === '|' && slashes % 2 === 1) {
        // An odd run of backslashes escapes the pipe so it stays inside the cell.
        current += trimmed.slice(i, end - 1) + (codeTicks > 0 ? '|' : '\\|');
        i = end + 1;
        continue;
      }
      current += trimmed.slice(i, end);
      i = end;
      continue;
    }
    if (codeTicks === 0 && ch === '|') {
      pipes++;
      if (i === 0) leadingPipe = true;
      else if (i === trimmed.length - 1) trailingPipe = true;
      cells.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (!pipes) return null;
  cells.push(current);
  if (leadingPipe) cells.shift();
  if (trailingPipe) cells.pop();
  return cells.length ? cells.map(cell => cell.trim()) : null;
}

function parseTableAlignments(line) {
  const cells = splitTableRow(line);
  if (!cells) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!mdTableSepCell.test(cell)) return null;
    const left = cell.startsWith(':'), right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
  }
  return aligns;
}

function tableStart(lines, index) {
  if (index + 1 >= lines.length) return null;
  const header = splitTableRow(lines[index]);
  if (!header) return null;
  const aligns = parseTableAlignments(lines[index + 1]);
  if (!aligns || aligns.length !== header.length) return null;
  return { header, aligns };
}

/** Pure DOM Markdown renderer shared by chat replies and document previews. Never uses innerHTML or remote images. */
export function renderMarkdownFragment(source, { files, createFileAction } = {}) {
  function node(tag, cls = '', text = '') {
    const item = document.createElement(tag);
    if (cls) item.className = cls;
    if (text) item.textContent = text;
    return item;
  }
  function inline(tag, value) {
    const item = node(tag, tag === 'p' ? 'prose' : '');
    let offset = 0;
    for (const match of value.matchAll(mdInline)) {
      const { escape, code, image, bold, strong, strike, italic, label, path, target } = match.groups;
      item.append(value.slice(offset, match.index));
      if (escape !== undefined) item.append(escape);
      else if (code !== undefined) item.append(node('code', '', code));
      else if (image !== undefined) item.append(image);
      else if (bold !== undefined || strong !== undefined) item.append(node('strong', '', bold ?? strong));
      else if (strike !== undefined) item.append(node('del', '', strike));
      else if (italic !== undefined) item.append(node('em', '', italic));
      else {
        const destination = path ?? target;
        const file = destination.replace(/\\/gu, '/').replace(/^\.\//u, '');
        if (files?.has(file) && createFileAction) {
          const link = createFileAction(label, files.get(file));
          link.dataset.file = file;
          link.title = file;
          item.append(link);
        } else item.append(label === destination ? destination : label + ' (' + destination + ')');
      }
      offset = match.index + match[0].length;
    }
    item.append(value.slice(offset));
    return item;
  }
  function blocks(parent, lines, depth = 0) {
    if (depth >= 24) {
      parent.append(node('p', 'prose', lines.join('\n')));
      return;
    }
    for (let i = 0; i < lines.length;) {
      const line = lines[i++];
      if (!line.trim()) continue;
      const fence = fenceStart(line);
      if (fence) {
        const [, spaces, marker] = fence, code = [];
        while (i < lines.length) {
          const value = lines[i++];
          const end = /^ {0,3}(\x60+|~+)[ \t]*$/u.exec(value)?.[1];
          if (end?.[0] === marker[0] && end.length >= marker.length) break;
          code.push(value.replace(/^ {0,3}/u, indent => indent.slice(spaces.length)));
        }
        const pre = node('pre');
        pre.tabIndex = 0;
        pre.append(node('code', '', code.join('\n')));
        parent.append(pre);
        continue;
      }
      const heading = mdHeading.exec(line);
      if (heading) {
        parent.append(inline('h' + heading[1].length, (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/u, '').trim()));
        continue;
      }
      if (mdDivider.test(line)) { parent.append(node('hr')); continue; }
      if (mdQuote.test(line)) {
        const quote = [line.replace(mdQuote, '')];
        while (i < lines.length && mdQuote.test(lines[i])) quote.push(lines[i++].replace(mdQuote, ''));
        const item = node('blockquote');
        blocks(item, quote, depth + 1);
        parent.append(item);
        continue;
      }
      const bullet = mdBullet.exec(line);
      if (bullet) {
        const ordered = bullet[2].length > 1, marker = bullet[2].at(-1);
        const list = node(ordered ? 'ol' : 'ul');
        if (ordered) list.start = Number.parseInt(bullet[2], 10);
        let entry = bullet;
        do {
          const item = node('li');
          const indent = entry[1].length + entry[2].length + (entry[3]?.length || 1);
          const body = [entry[4] ?? ''];
          let continuation = body[0].length > 0 && !blockStart(body[0]);
          while (i < lines.length) {
            const next = lines[i];
            if (!next.trim()) {
              body.push(''); i++; continuation = false;
            } else if (next.length >= indent && !next.slice(0, indent).trim()) {
              const rest = next.slice(indent);
              body.push(rest); i++; continuation = !blockStart(rest);
            } else if (continuation && !blockStart(next) && !tableStart(lines, i)) {
              body.push(next); i++;
            } else break;
          }
          blocks(item, body, depth + 1);
          list.append(item);
          entry = i < lines.length && !mdDivider.test(lines[i]) ? mdBullet.exec(lines[i]) : null;
          if (entry?.[2].at(-1) !== marker) break;
          i++;
        } while (entry);
        parent.append(list);
        continue;
      }
      const table = tableStart(lines, i - 1);
      if (table) {
        i++; // consume delimiter row
        const wrap = node('div', 'md-table-wrap');
        const tbl = node('table');
        const thead = node('thead');
        const headRow = node('tr');
        for (let c = 0; c < table.header.length; c++) {
          const th = inline('th', table.header[c]);
          if (table.aligns[c]) th.dataset.align = table.aligns[c];
          headRow.append(th);
        }
        thead.append(headRow);
        tbl.append(thead);
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && !blockStart(lines[i])) {
          const cells = splitTableRow(lines[i]);
          if (!cells) break;
          bodyRows.push(cells);
          i++;
        }
        if (bodyRows.length) {
          const tbody = node('tbody');
          for (const cells of bodyRows) {
            const tr = node('tr');
            for (let c = 0; c < table.aligns.length; c++) {
              const td = inline('td', cells[c] ?? '');
              if (table.aligns[c]) td.dataset.align = table.aligns[c];
              tr.append(td);
            }
            tbody.append(tr);
          }
          tbl.append(tbody);
        }
        wrap.append(tbl);
        parent.append(wrap);
        continue;
      }
      const paragraph = [line];
      while (i < lines.length && lines[i].trim() && !mdSetext.test(lines[i]) && !blockStart(lines[i]) && !tableStart(lines, i)) {
        paragraph.push(lines[i++]);
      }
      const underline = i < lines.length && mdSetext.exec(lines[i]);
      if (underline) i++;
      parent.append(inline(underline ? (underline[1][0] === '=' ? 'h1' : 'h2') : 'p', paragraph.join('\n')));
    }
  }
  const content = document.createDocumentFragment();
  blocks(content, String(source ?? '').replace(/\r\n?/gu, '\n').split('\n'));
  return content;
}

export function markdown(text) {
  const body=document.createElement('article');body.className='preview-markdown';
  body.append(renderMarkdownFragment(text));
  return body;
}
function imagePreview(preview, image) {
  const frame = document.createElement('div'), toolbar = document.createElement('div');
  frame.className = 'file-preview-frame';
  frame.tabIndex = 0;
  frame.setAttribute('role','region');
  frame.setAttribute('aria-label','文件预览');
  toolbar.className = 'file-actions file-preview-tools';
  const steps = [.5, .75, 1, 1.25, 1.5, 2, 3, 4];
  let index = steps.indexOf(1);
  const smaller = button('缩小', () => scale(index - 1));
  const larger = button('放大', () => scale(index + 1));
  const fit = button('适合窗口', () => scale(steps.indexOf(1)));
  const percent = document.createElement('output');
  percent.setAttribute('aria-label','预览缩放');
  function scale(next) {
    index = Math.max(0, Math.min(steps.length - 1, next));
    image.style.setProperty('--preview-scale', String(steps[index]));
    smaller.disabled = index === 0;
    larger.disabled = index === steps.length - 1;
    percent.value = Math.round(steps[index] * 100) + '%';
  }
  image.draggable = false;
  image.addEventListener('load', () => {
    image.style.setProperty('--image-width', image.naturalWidth + 'px');
    image.style.setProperty('--image-ratio', String(image.naturalWidth / image.naturalHeight));
  }, {once:true});
  frame.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!['+','=','-','0'].includes(event.key)) return;
    event.preventDefault();
    scale(event.key === '0' ? steps.indexOf(1) : index + (event.key === '-' ? -1 : 1));
  });
  toolbar.append(smaller, percent, larger, fit);
  frame.append(image);
  preview.append(toolbar,frame);
  scale(index);
}
export function artifactView({root,task,path,request,valid,feedback}) {
  const shell=window.hippoComposer, actions=document.createElement('div'), notice=document.createElement('p'),preview=document.createElement('section');
  actions.className='file-actions';notice.className='panel-note';preview.setAttribute('aria-label','文件预览');
  const title=document.createElement('h3');title.textContent=path;root.append(title,actions,notice,preview);
  let version='',epoch=0;
  const error=e=>{if(valid())notice.textContent=e.message};
  if(shell){actions.append(button('系统打开',()=>shell.externalFile(task.id,path).catch(error)),button('在资源管理器中显示',()=>shell.openResult(task.id,path).catch(error)))}
  const attach=button('反馈给 Agent',()=>{
    const selection=window.getSelection(),excerpt=selection&&preview.contains(selection.anchorNode)?selection.toString():'';
    feedback('文件 '+path+' · 当前版本 '+(version||'未知')+(excerpt?'\n'+excerpt:'')+'\n我的反馈：');
  });
  attach.onmousedown=e=>e.preventDefault();
  actions.append(attach,button('刷新文件',()=>load(1)));
  async function load(page) {
    const seq=++epoch;notice.textContent='正在读取文件…';
    try{
      const v=await request({op:'task.inspect',taskId:task.id,view:'preview',path,page});
      if(!valid()||seq!==epoch)return;
      version=v.version||'';preview.replaceChildren();
      notice.textContent=[v.kind==='pdf'?'PDF':v.kind==='markdown'?'Markdown':v.kind==='image'?'图片':v.kind==='text'?'文本':'文件',
        typeof v.size==='number'?v.size.toLocaleString()+' 字节':'',v.reason||''].filter(Boolean).join(' · ');
      if(v.kind==='image'||v.kind==='pdf'){
        const img=document.createElement('img');img.className='file-image';img.src=v.src;img.alt=path+(v.page?' · 第 '+v.page+' 页':'');
        img.onerror=()=>{if(valid())notice.textContent='图片解码失败，可用系统应用打开。'};imagePreview(preview,img);
        if(v.kind==='pdf'){
          const pag=document.createElement('div');pag.className='file-actions';
          const prev=button('上一页',()=>load(page-1)),next=button('下一页',()=>load(page+1));
          prev.disabled=page===1;next.disabled=page===v.pages;
          const position=document.createElement('span');position.setAttribute('aria-live','polite');position.textContent=page+' / '+v.pages;
          pag.append(prev,position,next);preview.prepend(pag);
        }
      }else if(v.kind==='html')preview.append(staticHtml(v.text));
      else if(v.kind==='markdown')preview.append(markdown(v.text));
      else if(v.kind==='text'){const pre=document.createElement('pre');pre.className='preview-text inspector-output';pre.textContent=v.text;preview.append(pre)}
    }catch(e){if(seq===epoch&&valid()){version='';preview.replaceChildren();error(e)}}
  }
  void load(1);
}

/** Parse in an inert template. Only freshly created text and presentation elements enter the renderer. */
export function staticHtml(source){
  const template=document.createElement('template');template.innerHTML=source;
  const view=document.createElement('article');view.className='preview-markdown';view.setAttribute('aria-label','静态网页预览');
  const tags=new Set('article section main header footer nav h1 h2 h3 h4 h5 h6 p div span b i strong em ul ol li pre code blockquote table thead tbody tr th td br hr details summary'.split(' '));
  const ignore=new Set('script style link meta iframe frame object embed template svg math form input button textarea audio video source'.split(' '));
  let count=0;
  function append(parent,n,depth){
    if(++count>6000||depth>48)return;
    if(n.nodeType===Node.TEXT_NODE){parent.append(document.createTextNode(n.textContent));return;}
    if(n.nodeType!==Node.ELEMENT_NODE||ignore.has(n.localName))return;
    if(n.localName==='img'){parent.append(document.createTextNode(n.getAttribute('alt')??''));return;}
    const element=tags.has(n.localName)?document.createElement(n.localName):document.createDocumentFragment();
    for(const child of n.childNodes){if(count>=6000)break;append(element,child,depth+1);}
    parent.append(element);
  }
  for(const child of template.content.childNodes){if(count>=6000)break;append(view,child,0);}
  return view;
}

export function terminalView({root,task,request,valid}){
  const actions=document.createElement('div'),screen=document.createElement('pre'),form=document.createElement('form'),note=document.createElement('p');
  actions.className=form.className='terminal-controls';screen.className='terminal-output';screen.tabIndex=0;note.className='panel-note';
  const input=document.createElement('input');input.placeholder='输入 PowerShell 命令';input.setAttribute('aria-label','终端输入');
  const send=document.createElement('button');send.type='submit';send.textContent='发送到终端';
  const opened=button('打开交互终端',()=>act('open')),stop=button('中断命令',()=>act('interrupt')),close=button('关闭终端',()=>act('close'));
  actions.append(opened,stop,close);
  if(window.hippoComposer)actions.append(button('打开外部终端',()=>window.hippoComposer.openTerminal(task.id).catch(e=>{note.textContent=e.message})));
  form.append(input,send);root.append(actions,form,screen,note);let timer,inFlight,sequence=0,commandId='';
  form.onsubmit=e=>{e.preventDefault();if(input.value.trim())void act('send',{text:input.value,requestId:commandId||=crypto.randomUUID()})};
  input.oninput=()=>{commandId=''};form.hidden=screen.hidden=stop.hidden=close.hidden=true;
  async function act(action,extra={}){
    if(!valid()||!root.open)return;
    if(inFlight){if(action!=='read'){await inFlight;return act(action,extra)}return;}
    let finish;inFlight=new Promise(resolve=>{finish=resolve});
    clearTimeout(timer);const seq=++sequence;
    try{
      const v=await request({op:'desktop.terminal',taskId:task.id,action,...extra});
      if(!valid()||seq!==sequence)return;
      opened.hidden=v.open;form.hidden=screen.hidden=close.hidden=stop.hidden=!v.open;
      send.disabled=Boolean(v.busy);stop.disabled=!v.busy;
      if(screen.textContent!==(v.text||'')){const follow=screen.scrollHeight-screen.scrollTop-screen.clientHeight<12;screen.textContent=v.text||'';if(follow)screen.scrollTop=screen.scrollHeight;}
      note.textContent=v.error||[v.open?(v.busy?'正在执行':'终端已连接'):'',v.truncated?'显示最近的输出，较早内容已超出终端缓冲区':''].filter(Boolean).join(' · ');
      if(action==='send'){input.value='';commandId=''}
      if(v.open)timer=setTimeout(()=>act('read'),v.busy?260:900);
    }catch(e){if(valid())note.textContent=e.message}
    finally{inFlight=undefined;finish()}
  }
  return ()=>void act('read');
}
