import * as T from './vendor/three.module.js';
import {TAU,TOP,CUFF,RINGS,SIDES,edge,sectionPoint,clamp} from './model.mjs?v=1';
import {C,makeCuff,config,extract,readPose,diagnostic,LOW,HIGH,DEFAULT_SOFT} from './native-shape.mjs?v=clearance1';
import {createSim} from './physics/sim.mjs?v=cuff1';
import {impactProfile} from './impact-profile.mjs?v=3';
import {MAX_PULL,pullOptions,cuffFromSolve} from './pull.mjs?v=clearance1';
import {skinClearance} from './skin-clearance.mjs?v=1';
import {DROP,SLEEVE_ROWS,stockingLayers} from './stocking-layers.mjs?v=2';
const $=id=>document.getElementById(id), canvas=$('view');
const scene=new T.Scene(), camera=new T.OrthographicCamera(-1,1,1,-1,.02,20);
scene.add(new T.HemisphereLight(0xfff0e1,0xb2c7ed,2.05));
function light(c,i,x,y,z){const a=new T.DirectionalLight(c,i);a.position.set(x,y,z);scene.add(a);}
light(0xffe9de,3.1,-3,4,5); light(0xc3e1ff,2.2,3,3,-4);
function knitMaterial(bridge=false){
 const mat=new T.MeshStandardMaterial({color:0xc68871,roughness:.64,side:bridge?T.DoubleSide:T.FrontSide,polygonOffset:bridge,polygonOffsetFactor:bridge?-1:0});
 mat.customProgramCacheKey=()=>bridge?'floating-nylon':'leg-nylon';
 mat.onBeforeCompile=shader=>{
 shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec2 vKnit;')
 .replace('#include <begin_vertex>','#include <begin_vertex>\nvKnit = uv;');
 shader.fragmentShader=shader.fragmentShader.replace('#include <common>','#include <common>\nvarying vec2 vKnit;')
 .replace('#include <color_fragment>',`#include <color_fragment>
 float a = vKnit.x*6.2831853;
 float e = ${TOP.toFixed(4)} + .010*cos(a)-.008*sin(a);
 float covered = ${bridge?"1.0":"1.0-smoothstep(e-"+(CUFF+DROP-.0010)+",e-"+(CUFF+DROP-.0018)+",vKnit.y)"};
 vec2 texel = vKnit*vec2(112.,410.);
 float ribs=sin(texel.x*6.2831853)*sin(texel.y*6.2831853);
 float fine=1.0-smoothstep(.25,.85,max(fwidth(texel.x),fwidth(texel.y)));
 float graze = 1.0-clamp(abs(dot(normalize(vNormal),normalize(vViewPosition))),0.0,1.0);
 float cover = 0.68 + 0.20*graze + ribs*.038*fine;
 diffuseColor.rgb = mix(diffuseColor.rgb, mix(diffuseColor.rgb,vec3(.016,.025,.030),cover),covered);
 `).replace('#include <roughnessmap_fragment>','#include <roughnessmap_fragment>\nroughnessFactor=mix(roughnessFactor,.49,covered);');
 };
 return mat;
}
const skin=knitMaterial(),floatingNylon=knitMaterial(true);
const cuffMat=new T.MeshStandardMaterial({color:0x2f4650,roughness:.8,side:T.DoubleSide});
// UV-anchored ribs open visibly as the actual simulated ring length increases.
cuffMat.onBeforeCompile=shader=>{
 shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nattribute float hoop; varying float vHoop; varying vec2 vCuffUV;')
 .replace('#include <begin_vertex>','#include <begin_vertex>\nvHoop=hoop; vCuffUV=uv;');
 shader.fragmentShader=shader.fragmentShader.replace('#include <common>','#include <common>\nvarying float vHoop; varying vec2 vCuffUV;')
 .replace('#include <color_fragment>',`#include <color_fragment>
 float ribX=vCuffUV.x*120.0;
 float rib=sin(ribX*6.2831853)*(1.0-smoothstep(.24,.80,fwidth(ribX)));
 float strain=smoothstep(.015,.34,vHoop);
 diffuseColor.rgb *= 1.0+(0.07+0.17*strain)*rib+0.48*strain;
 `);
};

const seamMat=new T.MeshStandardMaterial({color:0x53666b,roughness:.76,side:T.DoubleSide});
function strip(rows,mat,strained=false){
 const n=SIDES+1,g=new T.BufferGeometry(), pos=new Float32Array((rows+1)*n*3),uv=new Float32Array((rows+1)*n*2),idx=[];
 for(let j=0;j<=rows;j++)for(let i=0;i<=SIDES;i++){
  const k=j*n+i;uv[k*2]=i/SIDES;uv[k*2+1]=j/rows;
  if(i<SIDES&&j<rows)idx.push(k,k+1,k+n,k+1,k+1+n,k+n);
 }
 g.setAttribute('position',new T.BufferAttribute(pos,3));g.setAttribute('uv',new T.BufferAttribute(uv,2));g.setIndex(idx);
 const hoop=strained?new Float32Array((rows+1)*n):null;
 if(hoop)g.setAttribute('hoop',new T.BufferAttribute(hoop,1));
 const mesh=new T.Mesh(g,mat);mesh.frustumCulled=false;
 function update(get,strain=null){
  for(let j=0;j<=rows;j++)for(let i=0;i<=SIDES;i++){
   const y=j/rows,a=i/SIDES*TAU,k=j*n+i;
   pos.set(get(y,a),k*3);
   if(hoop)hoop[k]=strain?strain(y,a,k):0;
  }
  if(hoop)g.attributes.hoop.needsUpdate=true;
  g.attributes.position.needsUpdate=true;g.computeVertexNormals();
  // Join normals across the duplicated knit UV seam.
  const arr=g.attributes.normal.array;
  for(let j=0;j<=rows;j++){
   const x=j*n*3,y=x+SIDES*3;
   let a=arr[x]+arr[y],b=arr[x+1]+arr[y+1],c=arr[x+2]+arr[y+2],d=Math.hypot(a,b,c)||1;
   arr.set([a/d,b/d,c/d],x);arr.set([a/d,b/d,c/d],y);
  }
  g.attributes.normal.needsUpdate=true;
 }
 return {mesh,update,pos};
}
const strainStep=TAU/(2*C), cuffRows=16;
const relaxedHoop=Array.from({length:(cuffRows+1)*(SIDES+1)},(_,k)=>{
 const y=Math.floor(k/(SIDES+1))/cuffRows, a=(k%(SIDES+1))/SIDES*TAU;
 const rest=a=>sectionPoint(edge(a)-CUFF*(1-y),a,0,0,.014);
 const u=rest(a-strainStep),v=rest(a+strainStep);
 return Math.max(.001,Math.hypot(...u.map((x,i)=>x-v[i])));
});
function form(){
 const model=new T.Group();scene.add(model);
 const leg=strip(RINGS,skin), cuff=strip(cuffRows,cuffMat,true), sleeve=strip(SLEEVE_ROWS,floatingNylon),seams=[strip(2,seamMat),strip(2,seamMat)];
 model.add(leg.mesh,cuff.mesh,sleeve.mesh,...seams.map(x=>x.mesh));
 const skinGuard=skinClearance(RINGS,SIDES);
 const cap=new T.Mesh(new T.CircleGeometry(1,112),new T.MeshStandardMaterial({color:0xb87d68,roughness:.85,side:T.DoubleSide}));
 cap.rotation.x=-Math.PI/2;cap.scale.set(.217,.192,1);cap.position.y=2.45;model.add(cap);
 return {model, update(profile,raw){
  const shape=(y,a,offset=0)=>{
   const p=sectionPoint(y,a,0,0,offset);
   if(!profile||y<=LOW||y>=HIGH)return p;
   const d=readPose(profile,y,a);return [p[0]+d[0],p[1]+d[1],p[2]+d[2]];
  };
  leg.update((y,a)=>shape(y,a));
  if(raw)skinGuard.update(leg.pos);
  const layers=stockingLayers(raw,shape,skinGuard);
  cuff.update(layers.cuff,raw?(y,a,i)=>{
   const p=cuffFromSolve(raw,y,a-strainStep),q=cuffFromSolve(raw,y,a+strainStep);
   return clamp(Math.hypot(p[0]-q[0],p[1]-q[1],p[2]-q[2])/relaxedHoop[i]-1,0,.6);
  }:null);
  sleeve.update(layers.sleeve);
  seams.forEach((strip,i)=>strip.update((y,a)=>layers.cuff(i?.013+.027*y:.96+.027*y,a,.0018)));
 }};
}
const left=form(),right=form();left.update(null);
let close=false,yaw=.28, renderer, targetT=.82,targetS=DEFAULT_SOFT,shownT=0,shownS=DEFAULT_SOFT,animation=0,needs=true;
let sim=null, mesh=null, busy=false, dirty=65,last=0,visible=null;
let loadedProfile=null;
let diagnosticPose=null, pullMode='idle', pullStep=0, pullDistance=0, pointer=null;
function setPull(next){
 pullMode=next;pullStep=0;dirty=90;
 $('grip').setAttribute('aria-pressed',String(next==='hold'||next==='demo'));
 $('pullState').textContent={idle:'按住拉开，放手即释放。',hold:'正在拉开袜口…',demo:'正在拉开袜口…',release:'已松手，正在实时求解回弹。'}[next];
}
function gripStart(next){
 if(!sim || pullMode==='hold'||pullMode==='demo')return;
 animation=0;$('play').textContent='播放收紧';
 view('close',.93,true);
 if(pullMode==='idle'||!loadedProfile)loadedProfile=visible?.slice()??null;
 pullDistance=0;setPull(next);
}
function gripEnd(){if(pullMode==='hold'||pullMode==='demo')setPull('release');}
const grip=$('grip');
grip.onpointerdown=e=>{if(e.button!==0||!sim)return;e.preventDefault();pointer=e.pointerId;grip.setPointerCapture(e.pointerId);gripStart('hold');};
grip.onpointerup=grip.onpointercancel=grip.onlostpointercapture=e=>{if(pointer!==e.pointerId)return;pointer=null;gripEnd();};
grip.onkeydown=e=>{if(e.key!==' '&&e.key!=='Enter')return;e.preventDefault();if(!e.repeat)gripStart('hold');};
grip.onkeyup=e=>{if(e.key!==' '&&e.key!=='Enter')return;e.preventDefault();gripEnd();};
grip.onblur=()=>{if(pointer===null&&pullMode==='hold')gripEnd();};
window.addEventListener('blur',()=>{pointer=null;gripEnd();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){pointer=null;gripEnd();}});
$('snapDemo').onclick=()=>gripStart('demo');

const mode=(text)=>{$('solverBadge').textContent=text;};
const smoothResponse=(x,y,k)=>Math.abs(y-x)<.0006?y:x+(y-x)*k;
const controlInputs=$('solverControls');
function unavailable(error){
 sim=null;animation=0;setPull('idle');dirty=0;
 $('play').textContent='播放收紧';controlInputs.disabled=true;
 mode('无法启动 WebGPU 实时求解');
 $('solverIssue').textContent=error?.message||'未能初始化 WebGPU。';
 $('solverIssue').hidden=false;
 display(null);
}
function display(p,raw=null){
 right.update(p,raw);
 diagnosticPose=p?diagnostic(p):null;
 $('dent').textContent=diagnosticPose?(diagnosticPose.inset*100).toFixed(2)+' / '+(diagnosticPose.upper*100).toFixed(2):'—';
 needs=true;
}
function render(){
 if(!renderer)return;
 const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return;
 if(canvas.dataset.size!==w+'x'+h){renderer.setSize(w,h,false);canvas.dataset.size=w+'x'+h;}
 const ar=w/h, scale=close?Math.max(.42,.80/ar):Math.max(1.40,.70/ar);
 camera.left=-scale*ar;camera.right=scale*ar;camera.top=scale;camera.bottom=-scale;
 const y=close?TOP*2.45-.03:1.23;
 camera.position.set(0,y+(close?.09:.11),5);camera.lookAt(0,y,0);camera.updateProjectionMatrix();
 const spacing=close?.34:.43;left.model.position.x=-spacing;right.model.position.x=spacing;
 left.model.rotation.y=right.model.rotation.y=yaw;
 renderer.render(scene,camera);canvas.dataset.ready='true';
}
function apply(){
 targetT=Number($('tight').value)/100;targetS=Number($('soft').value)/100;
 dirty=65;
 $('tVal').value=Math.round(targetT*100)+'%';$('sVal').value=Math.round(targetS*100)+'%';
}
for(const id of ['tight','soft'])$(id).oninput=()=>{animation=0;$('play').textContent='播放收紧';apply()};
for(const [id,value] of [['rigid',12],['pliable',88]])$(id).onclick=()=>{$('soft').value=value;apply();};
$('play').onclick=()=>{if(pullMode==='hold'||pullMode==='demo')return;animation=animation?0:performance.now();$('play').textContent=animation?'暂停':'播放收紧'};
function view(id,a,z){yaw=a;close=z;['front','angle','close'].forEach(k=>{$(k).classList.toggle('active',k===id);$(k).setAttribute('aria-pressed',k===id)});needs=true;}
$('front').onclick=()=>view('front',0,false);$('angle').onclick=()=>view('angle',.58,false);$('close').onclick=()=>view('close',.40,true);
let drag=null;
canvas.onpointerdown=e=>{drag=e.clientX;canvas.setPointerCapture(e.pointerId);};
canvas.onpointermove=e=>{if(drag===null||!e.buttons)return;yaw+=(e.clientX-drag)*.012;drag=e.clientX;needs=true;};
canvas.onlostpointercapture=()=>drag=null;
try{
 renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:true});
 renderer.setPixelRatio(Math.min(1.6,devicePixelRatio));renderer.toneMapping=T.ACESFilmicToneMapping;renderer.toneMappingExposure=1.16;
}catch(e){$('fallback').hidden=false;}
display(null);
function frame(now){
 requestAnimationFrame(frame);
 if(sim&&animation){
  const time=(now-animation)/1000, t=clamp(time/1.15), u=clamp((time-2.55)/1.15);
  const s=x=>x*x*(3-2*x);
  $('tight').value=Math.round(100*s(t)*(1-s(u)));apply();
  if(time>3.8){animation=0;$('play').textContent='播放收紧';}
 }
 if(sim&&!busy&&now-last>=16&&(pullMode!=='idle'||dirty||Math.abs(shownT-targetT)>.0003||Math.abs(shownS-targetS)>.0003)){
  last=now;
  if(pullMode==='idle'){shownT=smoothResponse(shownT,targetT,.16);shownS=smoothResponse(shownS,targetS,.18);}
  if(pullMode==='demo'&&pullStep>=32)setPull('release');
  if(pullMode==='release'&&pullStep>=92){setPull('idle');pullDistance=0;}
  if(pullMode==='demo'||pullMode==='hold')pullDistance=Math.min(MAX_PULL,pullDistance+MAX_PULL/17);
  const interactive=pullMode!=='idle';
  const releaseFrame=pullMode==='release'?pullStep:-1, loaded=loadedProfile;
  const options=interactive?pullOptions(pullDistance,pullMode!=='release',pullMode==='release'?pullStep:0):null;
  pullStep++;

   busy=true;dirty=Math.max(0,dirty-1);
   sim.step(shownT,shownT,shownS,options).then(p=>{
    const d=extract(mesh,p);
    if(!visible||interactive)visible=d;
    else for(let i=0;i<d.length;i++)visible[i]=smoothResponse(visible[i],d[i],.37);
    display(impactProfile(visible,loaded,releaseFrame),p);
   }).catch(unavailable).finally(()=>busy=false);
 }
 if(needs){render();needs=false;}
}
mesh=makeCuff();
let guard;
Promise.race([renderer?createSim(mesh,{...config,hardwareOnly:true}).then(async s=>{await s.step(0,0,DEFAULT_SOFT);return s;}):
 Promise.reject(Error('3D 视图未能初始化，无法显示实时求解结果。')),
 new Promise((_,reject)=>{guard=setTimeout(()=>reject(Error('WebGPU 初始化超时。请重载页面，或换支持 WebGPU 的桌面浏览器试试。')),24000);})
]).then(s=>{
 sim=s;sim.reset();shownT=0;dirty=80;
 controlInputs.disabled=false;$('solverIssue').hidden=true;
 mode('TinyNeDO '+s.tier+' · '+s.precision+' · WebGPU 实时');
}).catch(unavailable).finally(()=>clearTimeout(guard));
new ResizeObserver(()=>{needs=true}).observe(canvas);
apply();view('front',0,false);requestAnimationFrame(frame);
