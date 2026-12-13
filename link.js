'use strict';
const $ = id => document.getElementById(id);
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(26)), n => alphabet[n & 31]).join('');
const utf8 = new TextEncoder();
const hash = value => crypto.subtle.digest('SHA-256', utf8.encode(value));
const peerError = '直连未成功。可先让两端连同一 Wi-Fi 再试，跨网受限时需要中继。';
const signalError = '配对服务连接中断，请检查网络后重新生成邀请。';
const group = s => s.match(/.{1,5}/g)?.join(' ') || '';
async function checkCode(secret, h, v) {
  const digest = await hash('verify/1/' + secret + h + v);
  return String(new DataView(digest).getUint32(0) % 1000000).padStart(6, '0');
}
class Link {
  constructor(host, closeUI) {
    this.host=host;
    this.closeUI=closeUI;
    this.round=0;
    this.closed=false;
    this.connected=false;
    this.log=()=>{};
    this.progress=()=>{};
    this.pause=()=>{};
    this.timeout(180000,'邀请已过期，请从电脑重新发起。');
  }
  timeout(ms, reason) {
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.stop(reason),ms);
  }
  release() {
    clearInterval(this.heartbeat);
    clearInterval(this.metrics);
    clearTimeout(this.grace);
    clearInterval(this.repeat);
    clearTimeout(this.late);
    clearTimeout(this.roundTimer);
    clearInterval(this.ask);
    const {pc,dc}=this;
    this.pc=this.dc=null;
    this.connected=false;
    this.packet=null;
    dc?.close();
    pc?.close();
  }
  stop(reason='连接已结束',remote=false) {
    if(this.closed)return;
    const bus=this.bus;
    if(!remote && this.modern && this.ids) {
      try { if(this.dc?.readyState==='open') this.dc.send('bye'); } catch {}
      this.send({...this.ids,kind:'bye'},true);
    }
    this.closed=true;
    this.log('end');
    clearTimeout(this.timer);
    clearInterval(this.handshake);
    clearTimeout(this.limit);
    clearTimeout(this.retryTimer);
    this.release();
    this.stream?.getTracks().forEach(t=>t.stop());
    if(bus) setTimeout(()=>bus.end(true),400);
    this.closeUI(reason);
  }
  async signal(secret, ready, receive) {
    const id=new Uint8Array(await hash('route/1/'+secret));
    const root='pr-web/1/'+Array.from(id,n=>n.toString(16).padStart(2,'0')).join('')+'/';
    const to=root+(this.host?'v':'h'),from=root+(this.host?'h':'v');
    const key=await crypto.subtle.importKey('raw',await hash('box/1/'+secret),'AES-GCM',false,['encrypt','decrypt']);
    if(this.closed)return;
    const bus=this.bus=mqtt.connect('wss://broker.emqx.io:8084/mqtt',{
      protocolVersion:4,clientId:'pr'+random().slice(0,20),clean:true,
      timerVariant:'native',resubscribe:false,reconnectPeriod:1800,connectTimeout:10000,keepalive:20
    });
    let first=true;
    bus.on('error',()=>this.log('signal-error'));
    bus.on('close',()=>{if(!this.closed)this.log('signal-down')});
    bus.on('connect',()=>bus.subscribe(from,{qos:1},(err,grants)=>{
      if(this.closed || !bus.connected)return;
      if(err || !grants?.length || grants[0].qos>1) {
        if(first)this.stop(signalError);
        return;
      }
      this.log('signal-up');
      if(first){first=false;ready();}
      else if(!this.connected)this.resend();
    }));
    this.send=async(data,final=false)=>{
      if(!bus.connected || (this.closed&&!final))return;
      try {
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const body=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode(to)},key,utf8.encode(JSON.stringify(data)));
        const packet=new Uint8Array(12+body.byteLength);
        packet.set(iv);packet.set(new Uint8Array(body),12);
        if(bus.connected && (!this.closed||final))bus.publish(to,packet,{qos:1,retain:false});
      }catch{this.log('publish-error')}
    };
    let queue=Promise.resolve();
    bus.on('message',(path,bytes,packet)=>{
      if(this.closed || path!==from || packet.retain || bytes.length>65536 || bytes.length<30)return;
      queue=queue.then(async()=>{
        let data;
        try {
          const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.subarray(0,12),additionalData:utf8.encode(from)},key,bytes.subarray(12));
          data=JSON.parse(new TextDecoder().decode(raw));
        }catch{return}
        if(this.closed || !data || !valid(data.v) || !valid(data.h))return;
        if(this.ids && data.h===this.ids.h && data.v===this.ids.v){
          if(data.kind==='bye' && this.modern)return this.stop('对方已结束连接',true);
          if(this.handlers && ['offer','answer','ice','again','checks'].includes(data.kind))return this.receive(data);
        }
        await receive(data);
      }).catch(()=>{if(this.handlers)this.retry('negotiation');else this.stop(signalError)});
    });
  }
  hello(data){
    clearInterval(this.handshake);
    this.send(data);
    this.handshake=setInterval(()=>this.send(data),3000);
  }
  setup(ids,modern,handlers) {
    clearInterval(this.handshake);
    this.ids=ids;
    this.modern=modern;
    this.handlers=handlers;
  }
  begin() {
    if(this.closed)return;
    clearTimeout(this.timer);
    this.budget();
    this.attempt(1);
  }
  budget(){
    if(this.limit)return;
    this.limit=setTimeout(()=>this.stop(this.bus?.connected?
      (this.wasLive?'网络中断后未恢复。已停止共享。':'多次直连未成功。两端网络可能限制 UDP，未启用中继。'):signalError),85000);
  }
  retry(reason) {
    if(this.closed || this.recovering)return;
    if(!this.modern)return this.stop(peerError);
    this.recovering=true;
    this.log('retry-'+reason);
    this.pause();
    this.release();
    this.budget();
    this.progress('正在恢复直连，请保持页面打开…');
    if(this.host) {
      const delay=this.failures ? Math.min(4200,this.failures*1100) : 600;
      this.retryTimer=setTimeout(()=>this.attempt(this.round+1),delay);
    }else{
      const request=()=>this.send({...this.ids,kind:'again',round:this.round});
      request();this.ask=setInterval(request,2500);
    }
  }
  resend(){
    if(!this.packet || this.closed || this.connected)return;
    this.send({...this.packet,extra:this.modern?this.localIce:[]});
  }
  async inspect(pc) {
    const stats=await pc.getStats().catch(()=>null);
    if(!stats||this.pc!==pc)return;
    const counts=[0,0,0,0,0,0,0,0];
    stats.forEach(x=>{
      if(x.type==='candidate-pair'){
        counts[4]++;
        counts[5]+=x.requestsSent||0;
        counts[6]+=x.responsesReceived||0;
        counts[7]+=x.requestsReceived||0;
      }
    });
    for(const [index,desc] of [pc.localDescription,pc.remoteDescription].entries()){
      const lines=(desc?.sdp||'').split('\r\n').filter(x=>/^a=candidate:.* udp /i.test(x));
      for(const line of lines){
        const addr=line.split(' ')[4]||'';
        if(addr.includes(':') && /^[23]/.test(addr))counts[index*2+1]++;
        else if(line.includes(' typ srflx ') && addr.includes('.'))counts[index*2]++;
      }
    }
    if(this.host)this.log('local '+counts.join(' '));
    else if(this.modern && !this.connected)this.send({...this.ids,kind:'checks',round:this.round,counts});
  }
  async receive(m) {
    const r=this.modern?m.round:1;
    if(!Number.isSafeInteger(r)||r<1||r>10000||r<this.round)return;
    if(m.kind==='checks'){
      if(this.host && r===this.round && Array.isArray(m.counts) && m.counts.length===8 &&
         m.counts.every(n=>Number.isSafeInteger(n)&&n>=0&&n<100000))this.log('mobile '+m.counts.join(' '));
      return;
    }
    if(m.kind==='again' && this.host && r===this.round && this.modern)return this.retry('peer');
    if(m.kind==='offer' && !this.host && r>this.round){
      if(this.round && !this.modern)return;
      if(!this.wasLive)clearTimeout(this.timer);
      this.budget();
      return this.attempt(r,m);
    }
    const pc=this.pc;
    if(!pc || r!==this.round || this.connected)return;
    if(m.kind==='offer'&&!this.host)this.resend();
    if(m.kind==='answer' && this.host && !pc.remoteDescription){
      await pc.setRemoteDescription({type:'answer',sdp:m.sdp});
      if(this.pc!==pc)return;
      this.log('answer');
    }
    if(this.modern)await this.addIce(pc,m.extra);
  }
  async addIce(pc,extra) {
    if(!Array.isArray(extra))return;
    for(const c of extra.slice(0,48)){
      if(!c || typeof c.candidate!=='string' || c.candidate.length>1024 || !candidateOK(c.candidate))continue;
      if(this.seen.size>=64 || this.seen.has(c.candidate))continue;
      this.seen.add(c.candidate);
      if(!pc.remoteDescription?.sdp.includes(c.candidate))this.pending.push(c);
    }
    while(pc===this.pc && pc.remoteDescription && this.pending.length){
      try {await pc.addIceCandidate(this.pending.shift());}catch{this.log('candidate-rejected')}
    }
  }
  async attempt(r,offer) {
    if(this.closed)return;
    if(this.connected)this.pause();
    if(this.deadline && Date.now()>=this.deadline)return this.stop('本次共享已满 60 分钟，请重新配对。');
    this.release();
    this.round=r;
    this.recovering=false;this.grace=null;
    this.failures=(this.failures||0)+1;
    const gatherAll=!this.modern || r%2===1;
    this.log('round-'+r+(gatherAll?' full':' fast'));
    this.progress('正在建立直连 · 第 '+r+' 次');
    this.localIce=[];this.pending=[];this.seen=new Set();
    const pc=this.pc=new RTCPeerConnection({iceServers:[{urls:'stun:stun.cloudflare.com:3478'}]});
    const current=()=>this.pc===pc && !this.closed;
    this.metrics=setInterval(()=>this.inspect(pc),4000);
    this.roundTimer=setTimeout(()=>this.retry('timeout'),this.modern?(gatherAll?27000:17000):40000);
    const check=()=>{
      if(!current())return;
      const state=pc.iceConnectionState;
      this.log('ice-'+state);
      if(state==='failed'||pc.connectionState==='failed')this.retry('ice');
      else if(state==='disconnected'||pc.connectionState==='disconnected'){
        if(!this.grace)this.grace=setTimeout(()=>this.retry('disconnected'),5500);
      }else{clearTimeout(this.grace);this.grace=null;}
    };
    pc.oniceconnectionstatechange=pc.onconnectionstatechange=check;
    pc.onicecandidateerror=e=>{if(current())this.log('stun-'+e.errorCode)};
    if(this.modern)pc.onicecandidate=e=>{
      const c=e.candidate;
      if(!current()||this.connected||!c||!candidateOK(c.candidate)||this.localIce.length>=48)return;
      this.localIce.push({candidate:c.candidate,sdpMid:c.sdpMid,sdpMLineIndex:c.sdpMLineIndex});
      this.log('candidate-'+c.type);
      if(!this.packet)return;
      clearTimeout(this.late);
      this.late=setTimeout(()=>{
        if(current()&&!this.connected)this.send({...this.ids,kind:'ice',round:r,extra:this.localIce});
      },100);
    };
    if(this.host){
      pc.addTrack(this.stream.getVideoTracks()[0],this.stream);
      this.wire(pc,pc.createDataChannel('control-v1'));
    }else{
      pc.ondatachannel=e=>this.wire(pc,e.channel);
      pc.ontrack=e=>{if(current()&&e.track.kind==='video')this.handlers.track(e.track,pc)};
    }
    try {
      if(offer){
        await pc.setRemoteDescription({type:'offer',sdp:offer.sdp});
        if(!current())return;
        await this.addIce(pc,offer.extra);
      }
      await pc.setLocalDescription(this.host?await pc.createOffer():await pc.createAnswer());
      if(!current())return;
      if(pc.iceGatheringState!=='complete')await new Promise(resolve=>{
        const timer=setTimeout(resolve,gatherAll?5000:300);
        pc.onicegatheringstatechange=()=>{
          if(pc.iceGatheringState==='complete'){clearTimeout(timer);resolve()}
        };
      });
      if(!current()||this.connected)return;
      const sdp=pc.localDescription.sdp.split('\r\n').filter(line=>!line.startsWith('a=candidate:')||candidateOK(line)).join('\r\n');
      this.packet={...this.ids,kind:this.host?'offer':'answer',round:r,sdp};
      this.resend();
      if(this.modern)this.repeat=setInterval(()=>this.resend(),3000);
    }catch{if(current())this.retry('sdp')}
  }
  wire(pc,dc) {
    const current=()=>!this.closed&&pc===this.pc;
    if(!current()||this.dc||dc.label!=='control-v1'){dc.close();return}
    this.dc=dc;
    dc.onerror=()=>{if(current())this.retry('channel')};
    dc.onclose=()=>{if(current())this.retry('close')};
    dc.onopen=()=>{
      if(!current())return;
      this.connected=true;
      this.failures=0;
      this.wasLive=true;
      this.opened=Date.now();
      this.log('open');
      clearInterval(this.metrics);
      this.inspect(pc);
      clearInterval(this.repeat);
      clearTimeout(this.limit);this.limit=null;
      clearTimeout(this.roundTimer);
      if(!this.modern)this.bus.end(true);
      this.deadline??=Date.now()+3600000;
      this.timeout(Math.max(0,this.deadline-Date.now()),'本次共享已满 60 分钟，请重新配对。');
      let alive=Date.now();
      dc.onmessage=e=>{
        if(!current()||typeof e.data!=='string'||e.data.length>300)return;
        if(e.data==='bye')return this.stop('对方已断开',true);
        if(e.data==='ping'){alive=Date.now();return}
        this.handlers.message(e.data);
      };
      this.heartbeat=setInterval(()=>{
        if(!current())return;
        if(Date.now()>=this.deadline)return this.stop('本次共享已满 60 分钟，请重新配对。');
        if(Date.now()-alive>16000 || dc.readyState!=='open')return this.retry('heartbeat');
        try{dc.send('ping')}catch{this.retry('send')}
      },2000);
      this.handlers.open(pc);
    };
  }
}
const candidateOK=line=>!/\s(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i.test(line);
const valid = s => typeof s === 'string' && /^[A-HJ-NP-Z2-9]{26}$/.test(s);
function supported() {
  return window.isSecureContext && window.crypto?.subtle && window.RTCPeerConnection && window.mqtt;
}
