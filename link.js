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
    this.host = host;
    this.closeUI = closeUI;
    this.closed = false;
    this.timeout(180000, '邀请已过期，请从电脑重新发起。');
  }
  timeout(ms, reason) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(reason), ms);
  }
  stop(reason = '连接已结束') {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    this.bus?.end(true);
    this.stream?.getTracks().forEach(t => t.stop());
    this.dc?.close();
    this.pc?.close();
    this.closeUI(reason);
  }
  async signal(secret, ready, receive) {
    const id = new Uint8Array(await hash('route/1/' + secret));
    const root = 'pr-web/1/' + Array.from(id, n => n.toString(16).padStart(2,'0')).join('') + '/';
    const to = root + (this.host ? 'v' : 'h');
    const from = root + (this.host ? 'h' : 'v');
    const key = await crypto.subtle.importKey('raw', await hash('box/1/' + secret), 'AES-GCM', false, ['encrypt','decrypt']);
    if (this.closed) return;
    const bus = this.bus = mqtt.connect('wss://broker.emqx.io:8084/mqtt', {
      protocolVersion:4, clientId:'pr'+random().slice(0,20), clean:true,
      timerVariant:'native',reconnectPeriod:0,connectTimeout:12000,keepalive:30
    });
    const fail = () => { if (!this.connected) this.stop(signalError); };
    bus.on('close', fail).on('error',fail);
    bus.on('connect', () => bus.subscribe(from,{qos:1},(err,grants) => {
      if (err || !grants?.length || grants[0].qos > 1) fail();
      else if (!this.closed) ready();
    }));
    this.send = async data => {
      try {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const body = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode(to)},key,utf8.encode(JSON.stringify(data)));
        const packet = new Uint8Array(12 + body.byteLength);
        packet.set(iv); packet.set(new Uint8Array(body),12);
        if (!this.closed && !this.connected) bus.publish(to,packet,{qos:1,retain:false},err=>{if(err) fail()});
      } catch { fail(); }
    };
    bus.on('message', async (path,bytes,packet) => {
      if (this.closed || this.connected || path !== from || packet.retain || bytes.length > 65536 || bytes.length < 30) return;
      let data;
      try {
        const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.subarray(0,12),additionalData:utf8.encode(from)},key,bytes.subarray(12));
        data = JSON.parse(new TextDecoder().decode(raw));
      } catch { return; }
      if (!this.closed && data && valid(data.v) && valid(data.h)) {
        try { await receive(data); } catch { this.stop(peerError); }
      }
    });
  }
  peer(servers, onOpen, onMessage) {
    this.timeout(40000,peerError);
    const pc = this.pc = new RTCPeerConnection({iceServers:[{urls:'stun:stun.cloudflare.com:3478'}, ...servers]});
    pc.onconnectionstatechange = () => {
      if (['failed','closed'].includes(pc.connectionState)) this.stop(peerError);
    };
    const wire = dc => {
      if (this.dc || dc.label !== 'control-v1') { dc.close(); return; }
      this.dc = dc;
      dc.onclose = () => this.stop();
      dc.onerror = () => this.stop(peerError);
      dc.onopen = () => {
        if (this.closed) return dc.close();
        this.connected = true;
        this.bus.end(true);
        this.timeout(60*60000,'本次共享已满 60 分钟，请重新配对。');
        let alive = performance.now();
        dc.onmessage = e => {
          if (this.closed || typeof e.data !== 'string' || e.data.length > 300) return;
          if (e.data === 'ping') { alive = performance.now(); return; }
          onMessage(e.data);
        };
        this.heartbeat = setInterval(() => {
          if (performance.now()-alive > 15000 || dc.readyState !== 'open') return this.stop('对方已离线');
          dc.send('ping');
        },2000);
        onOpen();
      };
    };
    if (this.host) wire(pc.createDataChannel('control-v1'));
    else pc.ondatachannel = e => wire(e.channel);
    return pc;
  }
  async description(offer) {
    const pc = this.pc;
    await pc.setLocalDescription(offer ? await pc.createOffer() : await pc.createAnswer());
    if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
      const timer = setTimeout(resolve,5500);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
      };
    });
    if (this.closed) throw new Error('closed');
    return pc.localDescription.sdp.split('\r\n').filter(line =>
      !line.startsWith('a=candidate:') || !/\s(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i.test(line)
    ).join('\r\n');
  }
}
const valid = s => typeof s === 'string' && /^[A-HJ-NP-Z2-9]{26}$/.test(s);
function supported() {
  return window.isSecureContext && window.crypto?.subtle && window.RTCPeerConnection && window.mqtt;
}
