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
  $('mode').textContent = value ? '已允许窗口操作' : '只读';
  $('keyboard').disabled = !value;
  $('tips').textContent = value ? '轻点操作 · 滑动滚屏' : '双指缩放 · 拖动画面';
  if (!value) { $('type').hidden = true; $('words').value = ''; }
}
function end(reason) {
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
  let h, offered = false;
  try {
    await s.signal(secret, () => {
      s.timeout(22000,'没收到电脑响应，请检查配对码和有效期。');
      s.send({kind:'hello',v,h:random()});
    }, async msg => {
      if (msg.v !== v) return;
      if (msg.kind === 'challenge' && !h) {
        h = msg.h;
        const code = await checkCode(secret,h,v);
        if (s.closed) return;
        $('verify').hidden = false;
        $('verify').textContent = code;
        say('请核对电脑上的数字，确认一致后在电脑上选择共享画面。');
        s.timeout(180000,'电脑未确认，请重新配对。');
        s.send({kind:'confirm',h,v});
      } else if (h && h === msg.h && msg.kind === 'offer' && !offered) {
        offered = true;
        say('正在建立加密直连…');
        const pc = s.peer([], () => {
          $('session').hidden = false;
          $('home').hidden = true;
          screenVideo.play().catch(()=>{});
          stats = setInterval(async () => {
            const report = await pc.getStats().catch(()=>null);
            report?.forEach(row => {
              if (!s.closed && row.type === 'inbound-rtp' && row.frameWidth) {
                $('stats').textContent = row.frameWidth+'×'+row.frameHeight+' · '+(row.framesPerSecond ?? '–')+' FPS';
              }
            });
          },1500);
        }, m => { if (m==='on'||m==='off') setAccess(m==='on'); });
        pc.ontrack = e => {
          if (s.closed || e.track.kind !== 'video') return;
          screenVideo.srcObject = new MediaStream([e.track]);
          e.track.onended = () => s.stop();
        };
        await pc.setRemoteDescription({type:'offer',sdp:msg.sdp});
        s.send({kind:'answer',v,h,sdp:await s.description(false)});
      } else if (h && h===msg.h && msg.kind==='cancel') s.stop('电脑已取消共享');
    });
  } catch { s.stop(signalError); }
};
$('cancel').onclick = $('leave').onclick = () => link?.stop();
window.addEventListener('pagehide', () => link?.stop());
const send = msg => {
  if (access && link?.dc?.readyState === 'open' && link.dc.bufferedAmount < 8192) link.dc.send(msg);
};
$('keyboard').onclick = () => {
  $('type').hidden = !$('type').hidden;
  if (!$('type').hidden) $('words').focus();
};
$('type').onsubmit = e => {
  e.preventDefault();
  if ($('words').value) send('text:'+$('words').value);
  $('words').value='';
};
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
  gesture={start:e,last:e,zoom,x,y,multi:fingers.size>1,distance:fingers.size>1?gap():0};
  if (screenVideo.paused) screenVideo.play().catch(()=>{});
};
area.onpointermove=e=>{
  if (!fingers.has(e.pointerId)||!gesture) return;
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
      Math.hypot(e.clientX-gesture.start.clientX,e.clientY-gesture.start.clientY)<8) send('tap:'+p);
  fingers.delete(e.pointerId);
  if (!fingers.size) gesture=null;
};
area.onpointercancel=()=>{fingers.clear();gesture=null};
area.onwheel=e=>{const p=point(e); if(p && e.deltaY) send('wheel:'+p+':'+(-Math.sign(e.deltaY)));};
