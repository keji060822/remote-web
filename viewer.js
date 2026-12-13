'use strict';
const screenVideo = $('screen'), area = $('viewport');
let link, access = false, stats;
const say = msg => $('info').textContent = msg;
let incoming = location.hash.slice(1);
if (location.hash) history.replaceState(null,'',location.pathname);
if (valid(incoming)) {
  $('code').value = incoming;
  $('hint').textContent = '已读取邀请。连接后请核对两端显示的六位数字。';
}
incoming = '';
if (!supported() || window.top !== self) {
  $('connect').disabled = true;
  say('请在 Safari 或 Chrome 中直接打开 HTTPS 网址。');
}
function setAccess(value) {
  access = value;
  $('mode').textContent = value ? '可操作' : '只读';
  $('keyboard').disabled = !value;
  $('tips').textContent = value ? '轻点操作 · 长按右键' : '双指缩放 · 拖动画面';
  if (!value) closeInput();
}
let wake;
async function keepAwake(s) {
  if(!navigator.wakeLock || document.hidden || wake || !s?.connected)return;
  try{
    const lock=await navigator.wakeLock.request('screen');
    if(link!==s || s.closed || wake){await lock.release();return}
    wake=lock;
    lock.addEventListener('release',()=>{if(wake===lock)wake=null});
  }catch{}
}
function foreground() {
  const s=link;
  if(!s || document.hidden || s.closed)return;
  if(!s.bus?.connected && s.modern)s.bus?.reconnect();
  if(s.connected) {
    screenVideo.play().catch(()=>{});
    keepAwake(s);
    if(s.modern && (s.dc?.readyState!=='open'||['failed','disconnected'].includes(s.pc?.iceConnectionState)))s.retry('resume');
  } else if(s.modern && s.round){
    if(s.recovering)s.send({...s.ids,kind:'again',round:s.round});
    else s.resend();
  }
}
document.addEventListener('visibilitychange',foreground);
window.addEventListener('online',foreground);
function end(reason) {
  wake?.release().catch(()=>{});wake=null;
  clearInterval(stats);
  link = null;
  screenVideo.srcObject = null;
  setAccess(false);
  reset();
  $('session').hidden = $('cancel').hidden = $('verify').hidden = true;
  $('home').hidden = $('join').hidden = $('hint').hidden = false;
  $('hint').textContent = '请在电脑上生成新的邀请，再扫码或输入配对码。';
  $('stats').textContent = $('verify').textContent = '';
  say(reason);
}
$('join').onsubmit = async e => {
  e.preventDefault();
  if (link) return;
  const secret = $('code').value.toUpperCase().replace(/[\s-]/g,'');
  if (!valid(secret)) return say('请检查 26 位配对码，不含 I、O、0 或 1。');
  $('code').value = '';
  $('join').hidden = $('hint').hidden = true;
  $('cancel').hidden = false;
  say('正在联系电脑…');
  const s = link = new Link(false,end);
  const v = random();
  let h, confirmTimer;
  s.pause=()=>{
    clearInterval(stats);
    setAccess(false);
    screenVideo.srcObject=null;
  };
  s.progress=text=>{
    clearInterval(confirmTimer);
    if($('session').hidden)say(text);
    else $('stats').textContent=text;
  };
  const handlers={
    track(track,pc){
      screenVideo.srcObject=new MediaStream([track]);
      track.onended=()=>{if(s.pc===pc)s.retry('track')};
      track.onunmute=()=>{if(s.pc===pc)screenVideo.play().catch(()=>{})};
    },
    open(pc){
      clearInterval(stats);
      $('session').hidden=false;
      $('home').hidden=true;
      keepAwake(s);
      $('stats').textContent='等待首帧…';
      screenVideo.play().catch(()=>{});
      let last=0, lastDecoded=Date.now(), lastReceived=0, rendered=0;
      const frame=()=>{
        if(s.closed || pc!==s.pc)return;
        rendered++;
        screenVideo.requestVideoFrameCallback(frame);
      };
      screenVideo.requestVideoFrameCallback?.(frame);
      stats=setInterval(async()=>{
        if(screenVideo.paused && !document.hidden)screenVideo.play().catch(()=>{});
        const report=await pc.getStats().catch(()=>null);
        if(s.closed||s.pc!==pc)return;
        let frames=0,received=0;
        report?.forEach(row=>{
          if(row.type==='inbound-rtp' && (row.kind==='video'||row.mediaType==='video')){
            frames+=row.framesDecoded||0;
            received+=row.packetsReceived||0;
            if(row.frameWidth)$('stats').textContent=row.frameWidth+'×'+row.frameHeight+' · '+(row.framesPerSecond??'–')+' FPS';
          }
        });
        if(screenVideo.requestVideoFrameCallback && rendered>0)frames=rendered;
        if(frames!==last){last=frames;lastDecoded=Date.now()}
        if(!document.hidden && Date.now()-lastDecoded>15000 &&
           (received>lastReceived || !screenVideo.videoWidth || screenVideo.srcObject?.getVideoTracks()[0]?.muted || s.probe)){
          s.retry('video');return;
        }
        lastReceived=received;
        if(s.probe && s.modern && s.dc?.readyState==='open')s.dc.send('frames:'+frames+':'+(document.hidden?0:1));
      },2000);
    },
    message(m){
      if(m==='on'||m==='off'){
        if(m==='on' && !s.probe && !access && s.modern && s.dc?.readyState==='open')s.dc.send('authorized-ack');
        setAccess(!s.probe && m==='on');
      }
      if(!s.probe && m.startsWith('why:'))$('tips').textContent=m.slice(4,64);
      if(m==='probe-done')s.stop('网络测试完成，请查看电脑上的结果。',true);
    }
  };
  try {
    await s.signal(secret, () => {
      s.timeout(22000,'没收到电脑响应，请检查配对码和有效期。');
      s.hello({kind:'hello',v,h:random(),rev:4});
    }, async msg => {
      if (msg.v !== v) return;
      if (msg.kind === 'challenge' && !h) {
        h=msg.h;
        s.probe=msg.probe===true;
        s.setup({h,v},msg.rev===4,handlers);
        const code = await checkCode(secret,h,v);
        if (s.closed) return;
        $('verify').hidden = false;
        $('verify').textContent = code;
        say('请核对电脑上的数字，确认一致后在电脑上选择共享画面。');
        s.timeout(180000,'电脑未确认，请重新配对。');
        s.send({kind:'confirm',h,v});
        if(s.modern){
          confirmTimer=setInterval(()=>{
            if(s.closed||s.round)return clearInterval(confirmTimer);
            s.send({kind:'confirm',h,v});
          },4000);
          if(s.probe)say('请在电脑上核对数字并开始 90 秒测试。保持 Safari 在前台。');
        }
      } else if (h && h===msg.h && msg.kind==='cancel') s.stop('电脑已取消共享');
    });
  } catch { s.stop(signalError); }
};
$('cancel').onclick = $('leave').onclick = () => link?.stop();
window.addEventListener('pagehide', () => link?.stop());
const send = msg => {
  if (access && link?.dc?.readyState === 'open' && link.dc.bufferedAmount < 8192) link.dc.send(msg);
};
const words=$('words');
let composing=false, settle;
function closeInput(){
  clearTimeout(settle);
  composing=false;
  $('type').hidden=true;
  words.value='';
  words.blur();
}
function commit(){
  if(composing || !access || $('type').hidden || !words.value)return;
  const value=words.value.replace(/[\x00-\x1f\x7f]/g,'');
  if(value)send('text:'+value);
  words.value='';
}
$('keyboard').onclick=()=>{
  if(!$('type').hidden)return closeInput();
  if(!access)return;
  $('type').hidden=false;
  words.focus();
};
words.addEventListener('compositionstart',()=>{clearTimeout(settle);composing=true});
words.addEventListener('compositionend',()=>{
  composing=false;
  // Safari can dispatch a final input event after compositionend.
  clearTimeout(settle);
  settle=setTimeout(commit,0);
});
words.oninput=e=>{
  if(!composing && !e.isComposing && e.inputType!=='insertCompositionText')commit();
};
function erase(e){
  if(composing || e.isComposing || words.value)return;
  e.preventDefault();
  send('key:back');
}
words.onkeydown=e=>{
  if(e.key==='Backspace')erase(e);
  if(e.key==='Enter' && !composing && !e.isComposing && e.keyCode!==229){
    e.preventDefault(); commit(); send('key:enter');
  }
};
words.onbeforeinput=e=>{if(e.inputType==='deleteContentBackward')erase(e)};
$('back').onpointerdown=e=>e.preventDefault();
$('back').onclick=e=>{erase(e);words.focus()};
$('done').onclick=closeInput;
$('type').onsubmit=e=>{e.preventDefault();commit()};
let zoom = 1, x = 0, y = 0, gesture;
const fingers = new Map();
const cap = (n,b) => Math.max(-b,Math.min(n,b));
function transform() {
  x=cap(x,area.clientWidth*(zoom-1)/2);
  y=cap(y,area.clientHeight*(zoom-1)/2);
  screenVideo.style.transform='translate('+x+'px,'+y+'px) scale('+zoom+')';
}
function reset() {
  zoom=1; x=y=0; fingers.clear(); gesture=null; transform();
}
$('fit').onclick=reset;
window.addEventListener('resize',reset);
function point(e) {
  const w=screenVideo.videoWidth, h=screenVideo.videoHeight;
  if (!w || !h) return;
  const box=screenVideo.getBoundingClientRect();
  const scale=Math.min(box.width/w,box.height/h);
  const px=(e.clientX-box.left-box.width/2)/(w*scale)+.5;
  const py=(e.clientY-box.top-box.height/2)/(h*scale)+.5;
  if (px>=0 && py>=0 && px<=1 && py<=1) return Math.round(px*10000)+':'+Math.round(py*10000);
}
function gap() {
  const [a,b]=fingers.values();
  return Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY));
}
area.onpointerdown=e=>{
  area.setPointerCapture(e.pointerId);
  fingers.set(e.pointerId,e);
  gesture={time:performance.now(),start:e,last:e,zoom,x,y,multi:fingers.size>1,distance:fingers.size>1?gap():0};
  if (screenVideo.paused) screenVideo.play().catch(()=>{});
};
area.onpointermove=e=>{
  if(!fingers.has(e.pointerId)||!gesture){
    if(e.pointerType==='mouse' && !e.buttons){
      const p=point(e);if(p)send('move:'+p);
    }
    return;
  }
  fingers.set(e.pointerId,e);
  const g=gesture, dx=e.clientX-g.start.clientX, dy=e.clientY-g.start.clientY;
  if (g.multi) {
    if (fingers.size===2) zoom=Math.max(1,Math.min(5,g.zoom*gap()/g.distance));
  } else if (Math.hypot(dx,dy)>7 || g.moved) {
    g.moved=true;
    if (zoom>1) { x=g.x+dx; y=g.y+dy; }
    else if (Math.abs(e.clientY-g.last.clientY)>22) {
      const p=point(g.start);
      if (p) send('wheel:'+p+':'+Math.sign(e.clientY-g.last.clientY));
      g.last=e;
    }
  }
  transform();
};
area.onpointerup=e=>{
  const p=point(e);
  if (p && fingers.has(e.pointerId) && gesture && !gesture.multi && !gesture.moved &&
      Math.hypot(e.clientX-gesture.start.clientX,e.clientY-gesture.start.clientY)<8) send((performance.now()-gesture.time>520 || e.button===2?'right:':'tap:')+p);
  fingers.delete(e.pointerId);
  if (!fingers.size) gesture=null;
};
area.onpointercancel=()=>{fingers.clear();gesture=null};
area.oncontextmenu=e=>e.preventDefault();
area.onwheel=e=>{const p=point(e); if(p && e.deltaY) send('wheel:'+p+':'+(-Math.sign(e.deltaY)));};
