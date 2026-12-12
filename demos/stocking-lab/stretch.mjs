import * as T from './vendor/three.module.js';
import {TAU,TOP,sectionPoint,clamp} from './model.mjs';
import {makeStocking,garmentConfig,COLUMNS,ROWS,BODY,vertexAt,clothPoint,centerAt,localStrain} from './whole-shape.mjs';
import {extract,readPose,diagnostic,LOW,HIGH,DEFAULT_SOFT} from './native-shape.mjs?v=body2';
import {stableHold} from './steady-grip.mjs';
import {impactProfile} from './impact-profile.mjs?v=3';
import {createSim} from './physics/sim.mjs?v=settle1';
import {skinClearance} from './skin-clearance.mjs?v=body2';
import {stockingMaterial} from './whole-material.mjs';
import {stain,tornDistance,tearGate,MAX_HOLES} from './tear-uv.mjs';
const $=id=>document.getElementById(id),canvas=$('view'), formMesh=makeStocking();
const skin=new T.MeshStandardMaterial({color:0xc68871,roughness:.68,side:T.DoubleSide});
const camera=new T.OrthographicCamera(-1,1,1,-1,.02,20),scene=new T.Scene();
scene.add(new T.HemisphereLight(0xfff0e1,0xb2c7ed,2.05));
for(const [color,k,x,y,z] of [[0xffe9de,3.1,-3,4,5],[0xc3e1ff,2.2,3,3,-4]]){
 const l=new T.DirectionalLight(color,k);l.position.set(x,y,z);scene.add(l);
}
function surface(rows,sides,material,strained=false){
 const n=sides+1,g=new T.BufferGeometry(), pos=new Float32Array((rows+1)*n*3),uv=new Float32Array((rows+1)*n*2),idx=[];
 for(let j=0;j<=rows;j++)for(let i=0;i<=sides;i++){
  const k=j*n+i;uv.set([i/sides,j/rows],k*2);
  if(i<sides&&j<rows)idx.push(k,k+1,k+n,k+1,k+1+n,k+n);
 }
 const strain=new Float32Array((rows+1)*n);
 g.setAttribute('position',new T.BufferAttribute(pos,3).setUsage(T.DynamicDrawUsage));
 g.setAttribute('uv',new T.BufferAttribute(uv,2));g.setIndex(idx);
 if(strained)g.setAttribute('liftStrain',new T.BufferAttribute(strain,1).setUsage(T.DynamicDrawUsage));
 const mesh=new T.Mesh(g,material);mesh.frustumCulled=false;
 return {mesh,pos,update(fn,e=null){
  for(let j=0;j<=rows;j++)for(let i=0;i<=sides;i++){
   const v=j/rows,u=i/sides,k=j*n+i;pos.set(fn(v,u),k*3);
   if(e)strain[k]=e(v,u);
  }
  g.attributes.position.needsUpdate=true;
  if(strained)g.attributes.liftStrain.needsUpdate=true;
  g.computeVertexNormals();
  const a=g.attributes.normal.array;
  for(let j=0;j<=rows;j++){
   const p=j*n*3,q=p+sides*3,x=a[p]+a[q],y=a[p+1]+a[q+1],z=a[p+2]+a[q+2],d=Math.hypot(x,y,z)||1;
   a.set([x/d,y/d,z/d],p);a.set([x/d,y/d,z/d],q);
  }
  g.attributes.normal.needsUpdate=true;
  g.computeBoundingSphere();
  g.computeBoundingBox();
 }};
}
const holes=[],warn=$('tearState');
function dress(test){
 const group=new T.Group();scene.add(group);
 const tex=stockingMaterial(test?holes:[]);
 const leg=surface(110,72,skin), cloth=surface((ROWS-1)*2,64,tex.mat,true);
 const guard=skinClearance(110,72,{centerAt});
 const cap=new T.Mesh(new T.CircleGeometry(1,60),skin);cap.rotation.x=-Math.PI/2;
 cap.scale.set(.217,.192,1);cap.position.y=2.45;
 cloth.mesh.renderOrder=1;group.add(leg.mesh,cloth.mesh,cap);
 return {group,cloth,tex,update(raw,loaded=null,releaseFrame=-1){
  const extracted=raw?extract(formMesh,raw):null;
  const profile=extracted?impactProfile(extracted,loaded,releaseFrame<0?-1:releaseFrame*(92/50)):null;
  leg.update((v,u)=>{
   const a=u*TAU,p=sectionPoint(v,a,0,0);
   if(!profile||v<LOW||v>HIGH)return p;
   return readPose(profile,v,a).map((d,k)=>p[k]+d);
  });
  guard.update(leg.pos);
  const strains=raw?Array.from({length:COLUMNS*ROWS},(_,id)=>localStrain(formMesh.positions,raw,id)):null;
  cloth.update((v,u)=>guard.outside(clothPoint(raw,v,u),.0042),
    strains?(v,u)=>strains[vertexAt(u,v*(ROWS-1))]:null);
  if(test){
   const d=profile&&diagnostic(profile);
   $('dent').textContent=d?(d.inset*100).toFixed(2)+' / '+(d.upper*100).toFixed(2):'—';
  }
 }};
}
const left=dress(false),right=dress(true);
left.update(null);right.update(null);
let renderer, sim, raw=null,busy=false,dirty=0,needs=true,last=0,play=0;
let yaw=0,pitch=.022,viewName='front', targetT=.82,targetS=DEFAULT_SOFT,shownT=0,shownS=DEFAULT_SOFT;
let gesture=null,rotation=null,release=0,notice=0,loaded=null;
const RELEASE_LIMIT=105, CONTACT_DAMPING=.8;
let releaseEpoch=0,quietSteps=0;
// Measure the unfiltered solver state, including the soft tissue. Do not count
// the end of the display filter or the step budget as a settled pose.
function nearlyStill(p,previous){
 if(!previous)return false;
 let sum=0,count=0;
 for(let v=0;v<formMesh.pinned.length;v++){
  if(formMesh.pinned[v])continue;
  const i=v*4,x=p[i]-previous[i],y=p[i+1]-previous[i+1],z=p[i+2]-previous[i+2];
  const d=x*x+y*y+z*z;
  if(d>0.003**2)return false;
  sum+=d;count++;
 }
 return count>0&&sum/count<0.00075**2;
}
const controls=$('solverControls'), ray=new T.Raycaster(), ndc=new T.Vector2();
function status(t){$('pullState').textContent=t;}
function tearStatus(extra=''){warn.textContent='破损 '+holes.length+' 处'+extra;}
function selectView(name){
 viewName=name;
 yaw={front:0,angle:.62,close:.35,lower:.43}[name];
 pitch={front:.022,angle:.10,close:.022,lower:.10}[name];
 for(const k of ['front','angle','close','lower']){$(k).classList.toggle('active',k===name);$(k).setAttribute('aria-pressed',String(k===name));}
 needs=true;
}
for(const k of ['front','angle','close','lower'])$(k).onclick=()=>{if(!gesture)selectView(k)};
function render(){
 if(!renderer)return;
 const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return;
 if(canvas.dataset.size!==w+'x'+h){renderer.setSize(w,h,false);canvas.dataset.size=w+'x'+h;}
 const ar=w/h, close=viewName==='close'||viewName==='lower',scale=close?Math.max(viewName==='close'?.46:.33,.74/ar):Math.max(1.40,.65/ar);
 camera.left=-scale*ar;camera.right=scale*ar;camera.top=scale;camera.bottom=-scale;
 const y=viewName==='close'?TOP*2.45-.07:viewName==='lower'?.26:1.23;
 camera.position.set(0,y+5*Math.sin(pitch),5*Math.cos(pitch));camera.lookAt(0,y,0);camera.updateProjectionMatrix();
 left.group.position.x=close?-.34:-.43;right.group.position.x=-left.group.position.x;
 left.group.rotation.y=right.group.rotation.y=yaw;
 renderer.render(scene,camera);canvas.dataset.ready='true';
}
function apply(){
 targetT=Number($('tight').value)/100;targetS=Number($('soft').value)/100;dirty=56;
 $('tVal').value=Math.round(targetT*100)+'%';$('sVal').value=Math.round(targetS*100)+'%';
}
for(const k of ['tight','soft'])$(k).oninput=()=>{play=0;$('play').textContent='播放收紧';apply();};
for(const [id,value] of [['rigid',12],['pliable',88]])$(id).onclick=()=>{$('soft').value=value;apply();};
$('play').onclick=()=>{if(!gesture){play=play?0:performance.now();$('play').textContent=play?'暂停':'播放收紧';}};
$('resetTear').onclick=()=>{holes.length=0;right.tex.update();tearStatus();needs=true;};
function hit(e){
 const r=canvas.getBoundingClientRect();
 ndc.set((e.clientX-r.x)/r.width*2-1,1-(e.clientY-r.y)/r.height*2);
 ray.setFromCamera(ndc,camera);
 const h=ray.intersectObject(right.cloth.mesh,false)[0];
 if(!h?.uv)return null;
 const u=h.uv.x,v=h.uv.y;
 // The visual opening cannot be picked as if it were intact. Other pixels still map to the cloth.
 return holes.some(o=>tornDistance(u,v,o)<.78)?null:{u,v};
}
function begin(point,pointer,demo=false){
 play=0;$('play').textContent='播放收紧';release=0;
 const id=vertexAt(point.u,point.v*(ROWS-1)),origin=raw??formMesh.positions;
 loaded=extract(formMesh,origin);
 gesture={...point,pointer,id,origin,base:localStrain(formMesh.positions,origin,id),started:performance.now(),steps:0,du:0,dv:0,stamped:false,demo};
 canvas.setAttribute('data-grip','');status('拖动中：松手即释放');
}
function end(){
 if(!gesture)return;
 gesture=null;release=1;releaseEpoch++;quietSteps=0;dirty=0;
 canvas.removeAttribute('data-grip');status('已松手：实时求解回弹');
}
$('snapDemo').onclick=()=>{
 if(!sim||gesture||!raw)return;
 selectView('close');
 // Demonstrate the deformable tissue at the cuff, not the fixed lower form.
 begin({u:.97,v:33/(ROWS-1)},null,true);
};
canvas.onpointerdown=e=>{
 if(e.button!==0||gesture||rotation)return;
 const h=sim&&raw&&hit(e);
 canvas.setPointerCapture(e.pointerId);
 if(h){begin(h,e.pointerId);gesture.x=e.clientX;gesture.y=e.clientY;gesture.scale=(camera.top-camera.bottom)/canvas.clientHeight;}
 else rotation={id:e.pointerId,x:e.clientX,y:e.clientY};
};
canvas.onpointermove=e=>{
 if(gesture?.pointer===e.pointerId){
  gesture.du=(e.clientX-gesture.x)*gesture.scale;
  gesture.dv=(e.clientY-gesture.y)*gesture.scale;
 }else if(rotation?.id===e.pointerId){
  yaw+=(e.clientX-rotation.x)*.011;
  pitch=clamp(pitch+(e.clientY-rotation.y)*.007,-.82,.82);
  rotation.x=e.clientX;rotation.y=e.clientY;needs=true;
 }else{
  canvas.toggleAttribute('data-cloth',!!(sim&&raw&&hit(e)));
 }
};
canvas.onpointerup=canvas.onpointercancel=canvas.onlostpointercapture=e=>{
 if(gesture?.pointer===e.pointerId)end();
 if(rotation?.id===e.pointerId)rotation=null;
};
window.addEventListener('blur',()=>{rotation=null;end();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){rotation=null;end();}});
function unavailable(error){
 sim=null;gesture=null;rotation=null;release=0;play=0;dirty=0;controls.disabled=true;
 canvas.removeAttribute('data-grip');canvas.removeAttribute('data-cloth');
 $('solverBadge').textContent='无法启动 WebGPU 实时求解';
 $('solverIssue').textContent=error?.message||'未能初始化 WebGPU。';$('solverIssue').hidden=false;
}
try{
 renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:true});
 renderer.setPixelRatio(Math.min(1.6,devicePixelRatio));renderer.toneMapping=T.ACESFilmicToneMapping;renderer.toneMappingExposure=1.16;
}catch(e){$('fallback').hidden=false;}
function options(g){
 if(g)return stableHold(formMesh.positions,g);
 if(release)return {dt:1/60,damping:release<14?4.5:10,substeps:3,iterations:7,friction:.16,contactDamping:CONTACT_DAMPING};
 return null;
}
function frame(now){
 requestAnimationFrame(frame);
 if(play){
  const u=clamp((now-play)/2600), s=.5-.5*Math.cos(TAU*u);
  $('tight').value=Math.round(100*s);apply();
  if(u===1){play=0;$('play').textContent='播放收紧';}
 }
 if(sim&&!busy&&now-last>=16&&(gesture||release||dirty)){
  last=now;
  if(!gesture&&!release){shownT+=(targetT-shownT)*.2;shownS+=(targetS-shownS)*.2;}
  if(gesture?.demo){
   const t=clamp((now-gesture.started)/420);
   gesture.du=.132*t;gesture.dv=-.006*t;
   if(t===1&&gesture.steps>5)end();
  }
  const g=gesture,opt=options(g),ref=loaded,releaseFrame=release-1,epoch=releaseEpoch;
  busy=true;dirty=Math.max(0,dirty-1);
  sim.step(shownT,shownT,shownS,opt).then(p=>{
   if(releaseFrame>=0&&release>0&&epoch===releaseEpoch){
    quietSteps=nearlyStill(p,raw)?quietSteps+1:0;
    // Always let the visible impact filter fade through its existing window.
    const settled=release>=50&&quietSteps>=8;
    if(settled||release>=RELEASE_LIMIT){
     release=0;
     status(settled?'回弹已稳定，可再次拉扯。':'回弹已暂停，可再次拉扯。');
    }else release++;
   }
   raw=p;
   if(g&&g===gesture){
    g.steps++;
    const st=localStrain(formMesh.positions,p,g.id);
    const d=Math.hypot(g.du,g.dv),band=g.id%ROWS>=BODY;
    if(!g.stamped&&!g.demo&&tearGate({enabled:$('tornOn').checked,elapsed:g.steps,dist:d,stretch:st,base:g.base,band})){
     g.stamped=true;
     const h=stain(holes,g.u,g.v,st,g.du,g.dv,band);
     if(h){right.tex.update();tearStatus(' · 达到拉伸阈值');}
     else tearStatus(' · 已达上限，可清除后再试');
    }else if(now-notice>100){
     notice=now;status('局部拉伸 '+Math.round(st*100)+'% · 松手即释放');
    }
   }
   right.update(raw,ref,releaseFrame);needs=true;
  }).catch(unavailable).finally(()=>busy=false);
 }
 if(needs){render();needs=false;}
}
let timer;
Promise.race([renderer?createSim(formMesh,{...garmentConfig,hardwareOnly:true}).then(async s=>{raw=await s.step(0,0,DEFAULT_SOFT);return s;}):
 Promise.reject(Error('3D 视图初始化失败。')),
 new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('WebGPU 初始化超时。')),24000);})]).then(s=>{
 sim=s;dirty=70;$('solverIssue').hidden=true;controls.disabled=false;
 $('solverBadge').textContent='TinyNeDO '+s.tier+' · '+s.precision+' · WebGPU 实时';
}).catch(unavailable).finally(()=>clearTimeout(timer));
new ResizeObserver(()=>needs=true).observe(canvas);
apply();selectView('front');requestAnimationFrame(frame);
