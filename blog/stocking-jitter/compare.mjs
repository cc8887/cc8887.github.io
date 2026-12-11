import * as T from '../../demos/stocking-lab/vendor/three.module.js';
import {TAU,sectionPoint} from '../../demos/stocking-lab/model.mjs';
import {LOW,HIGH,readPose} from '../../demos/stocking-lab/native-shape.mjs?v=body2';
import {ROWS,COLUMNS,clothPoint,centerAt,cuffUV} from '../../demos/stocking-lab/whole-shape.mjs';
import {skinClearance} from '../../demos/stocking-lab/skin-clearance.mjs?v=body2';
const $=id=>document.getElementById(id),N=72,S=64;
function surface(rows,sides,material){
 const n=sides+1,g=new T.BufferGeometry(),p=new Float32Array((rows+1)*n*3),uv=new Float32Array((rows+1)*n*2),ix=[];
 for(let j=0;j<=rows;j++)for(let i=0;i<=sides;i++){
  const k=j*n+i;uv.set([i/sides,j/rows],2*k);
  if(i<sides&&j<rows)ix.push(k,k+1,k+n,k+1,k+1+n,k+n);
 }
 g.setAttribute('position',new T.BufferAttribute(p,3));g.setAttribute('uv',new T.BufferAttribute(uv,2));g.setIndex(ix);
 const mesh=new T.Mesh(g,material);mesh.frustumCulled=false;
 return {mesh,p,update(f){
  for(let j=0;j<=rows;j++)for(let i=0;i<=sides;i++)p.set(f(j/rows,i/sides),3*(j*n+i));
  g.attributes.position.needsUpdate=true;g.computeVertexNormals();
  const a=g.attributes.normal.array;
  for(let j=0;j<=rows;j++){const o=j*n*3,v=o+3*sides,x=a[o]+a[v],y=a[o+1]+a[v+1],z=a[o+2]+a[v+2],l=Math.hypot(x,y,z)||1;a.set([x/l,y/l,z/l],o);a.set([x/l,y/l,z/l],v);}
  g.attributes.normal.needsUpdate=true;
 }};
}
function lens(id){
 const node=$(id),scene=new T.Scene(),camera=new T.OrthographicCamera(-1,1,1,-1,.02,20);
 const renderer=new T.WebGLRenderer({canvas:node,antialias:true,alpha:true});
 renderer.setPixelRatio(Math.min(1.5,devicePixelRatio));renderer.toneMapping=T.ACESFilmicToneMapping;renderer.toneMappingExposure=1.13;
 scene.add(new T.HemisphereLight(0xfff0ee,0xb2c7ed,2));
 for(const [color,k,x,y,z] of [[0xffe9de,2.9,-3,4,5],[0xc3e1ff,1.8,3,3,-4]]){
  const l=new T.DirectionalLight(color,k);l.position.set(x,y,z);scene.add(l);
 }
 const skin=surface(N,S,new T.MeshStandardMaterial({color:0xc68871,roughness:.68,side:T.DoubleSide}));
 const nylon=surface(22,64,new T.MeshStandardMaterial({color:0x3c2420,roughness:.68,transparent:true,opacity:.62,depthWrite:false}));
 const band=surface(12,64,new T.MeshStandardMaterial({color:0x304854,roughness:.78,side:T.DoubleSide}));
 const dot=new T.Mesh(new T.SphereGeometry(.0075,12,8),new T.MeshBasicMaterial({color:id==='old'?0xffae86:0x9debd9}));
 nylon.mesh.renderOrder=2;band.mesh.renderOrder=1;scene.add(skin.mesh,nylon.mesh,band.mesh,dot);
 const guard=skinClearance(N,S,{centerAt});
 function position(raw,j,u){
  return guard.outside(clothPoint(raw,j,u),.0042);
 }
 return (raw,profile,minV)=>{
  const w=node.clientWidth,h=node.clientHeight;if(!w||!h)return;
  const size=w+'x'+h;if(size!==node.dataset.size){renderer.setSize(w,h,false);node.dataset.size=size;}
  const z=Math.max(.34,.218*h/w),ar=w/h;
  camera.left=-z*ar;camera.right=z*ar;camera.top=z;camera.bottom=-z;
  camera.position.set(2.55,2.185,4.5);camera.lookAt(.025,2.065,0);camera.updateProjectionMatrix();
  skin.update((v,u)=>{
   const a=u*TAU,p=sectionPoint(v,a,0,0);if(v<LOW||v>HIGH)return p;
   return readPose(profile,v,a).map((x,i)=>p[i]+x);
  });
  guard.update(skin.p);
  nylon.update((v,u)=>position(raw,minV+(cuffUV-minV)*v,u));
  band.update((v,u)=>position(raw,cuffUV+(1-cuffUV)*v,u));
  const p=position(raw,1,0);
  dot.position.set(p[0],p[1]+.005,p[2]+.006);
  renderer.render(scene,camera);node.dataset.rendered='true';
 };
}
const series={grip:{label:'抓点向外位移',unit:'场景单位 × 100'},detail:{label:'腿面细波',unit:'场景单位 × 100'},skin:{label:'袜口下方皮面位移',unit:'场景单位 × 100'}};
function inline(n){return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2,minimumFractionDigits:2}).format(n);}
async function get(url,fn){const r=await fetch(url);if(!r.ok)throw Error('HTTP '+r.status);return r[fn]();}
Promise.all([get(new URL('./trace.json',import.meta.url),'json'),get(new URL('./trace.bin',import.meta.url),'arrayBuffer')]).then(([m,b])=>{
 if(m.version!==1||m.columns!==COLUMNS||m.rows!==ROWS)throw Error('轨迹网格版本不匹配');
 const sw=m.rows-m.startRow,windowValues=COLUMNS*sw*3,L=windowValues+m.profileSize,data=new DataView(b);
 if(data.byteLength!==2*m.frames*L*2)throw Error('轨迹长度不匹配');
 const rest=new Float32Array(COLUMNS*ROWS*4);
 for(let i=0;i<COLUMNS;i++)for(let j=0;j<ROWS;j++){
   // All rendered rows are recorded as offsets from the exact solver rest position table.
   const p=m.rest[(i*ROWS+j)*3];const k=(i*ROWS+j)*3;
   rest.set([p,m.rest[k+1],m.rest[k+2]],4*(i*ROWS+j));
 }
 function unpack(lane,frame){
  let off=2*(lane*m.frames+frame)*L;const raw=rest.slice(),prof=new Float32Array(m.profileSize);
  for(let i=0;i<COLUMNS;i++)for(let j=m.startRow;j<ROWS;j++)for(let k=0;k<3;k++){raw[4*(i*ROWS+j)+k]+=data.getInt16(off,true)/1e5;off+=2;}
  for(let j=0;j<prof.length;j++){prof[j]=data.getInt16(off,true)/1e5;off+=2;}
  return [raw,prof];
 }
 let views=[];
 try{views=[lens('old'),lens('new')];}
 catch{$('old').closest('.panels').classList.add('no-webgl');}
 $('loadState').textContent=views.length?'可拖时间轴或点阶段。橙色／青色标记是相同抓点，两侧尺寸一致。':'浏览器未启用 WebGL。仍可播放并逐帧查看实算曲线。';
 const old=m.before.metrics,nw=m.after.metrics,pct=(x,y)=>Math.round(100*(1-y/x));
 $('facts').textContent='相同手势下，保持阶段的抓点波动降低 '+pct(old.hold,nw.hold)+'%，松手后的细波指标降低 '+pct(old.detail,nw.detail)+'%。松手前拉开幅度为 '+inline(old.gap*100)+' → '+inline(nw.gap*100)+'（场景单位 × 100）。'+(old.tear&&nw.tear?'两边的应变都达到破损触发条件，但回放关闭了破洞。':'本对照不评价破损效果。');
 const sig=$('signal'),plot=$('plot'),slider=$('frame'),play=$('play'),speed=$('speed');
 slider.max=m.frames-1;
 let frame=0,playing=false,last=0,frac=0;
 function graph(f){
  const name=sig.value,a=m.before[name],b=m.after[name],l=56,r=780,y0=18,y1=190;
  const min=Math.min(0,...a,...b),max=Math.max(.001,...a,...b),dy=(max-min)*1.09;
  const x=i=>l+(r-l)*i/(m.frames-1),y=v=>y1-(v-min)*(y1-y0)/dy;
  const path=v=>v.map((n,i)=>(i?'L':'M')+x(i).toFixed(2)+' '+y(n).toFixed(2)).join(' ');
  const ticks=Array.from({length:5},(_,i)=>min+i*(max-min)/4).map(n=>'<line x1="'+l+'" x2="'+r+'" y1="'+y(n)+'" y2="'+y(n)+'" stroke="#2c414c"/><text x="49" y="'+(y(n)+4)+'" fill="#a9c3cc" text-anchor="end" font-size="14">'+inline(n)+'</text>').join('');
  plot.innerHTML='<title>'+series[name].label+'，'+series[name].unit+'</title>'+ticks+
   '<path d="M'+x(m.release)+' '+y0+'V'+y1+'" stroke="#9eb5c0" stroke-dasharray="4 5"/><text x="'+(x(m.release)+5)+'" y="16" fill="#c1d2d8" font-size="14">松手</text>'+
   '<path d="'+path(a)+'" fill="none" stroke="#ffad82" stroke-width="2.6"/><path d="'+path(b)+'" fill="none" stroke="#93e4d2" stroke-width="2.6"/>'+
   '<path d="M'+x(f)+' '+y0+'V'+y1+'" stroke="#eff8fa"/><circle cx="'+x(f)+'" cy="'+y(a[f])+'" r="4" fill="#ffad82"/><circle cx="'+x(f)+'" cy="'+y(b[f])+'" r="4" fill="#93e4d2"/>'+
   '<text x="'+l+'" y="213" fill="#9bb9c4" font-size="14">0 秒</text><text text-anchor="end" x="'+r+'" y="213" fill="#9bb9c4" font-size="14">'+inline((m.frames-1)/m.hz)+' 秒</text>';
  $('sample').textContent=series[name].label+'：'+inline(a[f])+'（前）／'+inline(b[f])+'（后），'+series[name].unit;
 }
 function paint(f){
  frame=Math.max(0,Math.min(m.frames-1,Math.round(f)));slider.value=frame;
  const phase=frame>=m.release?'松手回弹':frame>=m.hold?'保持拉开':'逐步拉开';
  $('frameRead').textContent=inline(frame/m.hz)+' 秒 · '+phase;
  for(let i=0;i<views.length;i++)views[i](...unpack(i,frame),m.startRow/(m.rows-1));
  graph(frame);
 }
 const mode=b=>{playing=b;last=0;frac=frame;play.textContent=b?'暂停':'播放';};
 slider.oninput=()=>{mode(false);paint(Number(slider.value));};
 for(const btn of document.querySelectorAll('[data-jump]'))btn.onclick=()=>{mode(false);paint(Number(btn.dataset.jump));};
 sig.onchange=()=>graph(frame);
 play.onclick=()=>{if(!playing&&frame===m.frames-1)paint(0);mode(!playing);};
 new ResizeObserver(()=>paint(frame)).observe($('old').closest('.panels'));
 function run(now){
  if(playing){
   if(last){frac+=(now-last)*m.hz*Number(speed.value)/1000;const f=Math.floor(frac);if(f!==frame)paint(f);if(frame===m.frames-1)mode(false);}
   last=now;
  }
  requestAnimationFrame(run);
 }
 $('controls').disabled=false;paint(0);requestAnimationFrame(run);
}).catch(err=>{$('loadState').textContent='实算记录未加载：'+err.message+'。正文仍可阅读。';});
