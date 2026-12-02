'use strict';
// Independent WebGL2 sample. All geometry and textures are procedural.
const $ = id => document.getElementById(id);
const canvas=$('scene'), controls=['denier','strain','light','mode','grain','sheen','rip','reset'];
const clamp=(x,l,h)=>Math.max(l,Math.min(h,x));
let gl;
function fail(message) {
  $('hint').textContent=message; canvas.hidden=true; $('fallback').hidden=false;
  controls.forEach(id=>$(id).disabled=true);
}
try { gl=canvas.getContext('webgl2',{alpha:true,antialias:true,premultipliedAlpha:true}); }
catch { /* browser disabled GPU support */ }
if (!gl) fail('此浏览器未启用 WebGL 2。下方参数不可用，展示的是默认参数下的渲染截图。');
else try { init(); } catch (err) { console.error(err); fail('着色器未能初始化。展示默认参数下的渲染截图。'); }

function init(){
const vertex=`#version 300 es
layout(location=0) in vec2 uv;
uniform float aspect, center, layer, load, sidePull;
uniform vec2 grab;
out vec2 vUV;
out vec3 p;
out float e;
const float TAU=6.2831853;
float radius(float v){return .30+.20*pow(sin(3.14159*v),1.3)+.08*v;}
void main(){
  float a=(uv.x-.5)*TAU;
  float r=radius(uv.y)+.012*layer;
  float du=fract(uv.x-grab.x+.5)-.5;
  vec2 d=vec2(du*6.7,(uv.y-grab.y)*5.);
  float w=exp(-dot(d,d)*2.3)*smoothstep(.0,.13,uv.y)*(1.-smoothstep(.87,1.,uv.y))*layer;
  e=load*w;
  float bump=.54*e;
  float y=(uv.y-.5)*2.66;
  p=vec3(center+.14*y+r*sin(a)+sidePull*bump*.36,y,r*cos(a)+bump);
  float halfWidth=max(1.92,1.55*aspect);
  gl_Position=vec4(p.x/halfWidth,p.y*aspect/halfWidth,-p.z*.63,1.);
  vUV=uv;
}`;
const fragment=`#version 300 es
precision highp float;
in vec2 vUV;
in vec3 p;
in float e;
uniform float layer,denier,lighting,grain,sheen;
uniform int mode,holeCount;
uniform vec3 holes[4];
out vec4 color;
const float TAU=6.2831853;
vec3 srgb(vec3 x){return pow(clamp(x,0.,1.),vec3(1./2.2));}
void main(){
  vec3 N=normalize(cross(dFdx(p),dFdy(p)));
  vec3 V=vec3(0.,0.,1.);
  vec3 L=normalize(vec3(sin(lighting),.36,cos(lighting)));
  float mu=clamp(dot(N,V),0.,1.), diffuse=max(dot(N,L),0.);
  vec3 H=normalize(L+V);
  float Nh=max(dot(N,H),0.);
  if(layer<.5){
    vec3 tint=mix(vec3(.37,.18,.105),vec3(.63,.35,.22),vUV.y);
    vec3 lit=tint*(.53+.53*diffuse)+.065*pow(Nh,16.)+vec3(.05,.045,.042)*pow(1.-mu,2.);
    // A small inlaid band gives a clear reference for what is visible through yarn.
    float band=1.-smoothstep(.004,.009,abs(vUV.y-.275));
    lit=mix(lit,lit*.66,band*.64);
    color=vec4(srgb(lit),1.);
    return;
  }
  vec3 along=normalize(vec3(.14,1.,0.)-N*dot(N,vec3(.14,1.,0.)));
  vec3 across=normalize(cross(along,N));
  vec2 slope=vec2(dot(H,across)/.155,dot(H,along)/.60);
  float lobe=exp(-dot(slope,slope))*pow(Nh,3.)*smoothstep(0.,.25,diffuse);
  float wide=exp(-dot(slope,slope)*.22)*pow(Nh,3.);
  vec2 repeat=vec2(vUV.x*196.,vUV.y*247.);
  float fade=1.-smoothstep(.3,.85,max(fwidth(repeat.x),fwidth(repeat.y)));
  float loops=cos(TAU*(repeat.x+.27*sin(TAU*repeat.y)))*.60+cos(TAU*repeat.y)*.31;
  float knit=grain*fade*loops;
  float intact=1., lip=0., fraying=0.;
  for(int i=0;i<4;i++){
    if(i>=holeCount) break;
    vec3 h=holes[i];
    vec2 q=vec2((fract(vUV.x-h.x+.5)-.5)/.041,(vUV.y-h.y)/.078)/h.z;
    float a=atan(q.y,q.x+1.e-8);
    float d=length(q)+.12*sin(a*7.)+.061*cos(a*13.);
    float rim=smoothstep(.86,1.02,d)*(1.-smoothstep(1.02,1.23,d));
    float open=1.-smoothstep(.92,1.04,d);
    intact=min(intact,1.-open);
    lip=max(lip,rim);
    float thread=1.-smoothstep(.055,.17,abs(fract(q.y*4.7+.22*q.x*q.x)-.5));
    fraying=max(fraying,thread*(1.-smoothstep(.75,1.21,d))*smoothstep(.38,.77,abs(q.x)));
  }
  float coverage=max(intact,.58*fraying);
  float tau=.16+denier*.014;
  float retain=1./(1.+2.05*e);
  float opacity=1.-exp(-tau*retain/max(.17,pow(mu,.75)));
  opacity=clamp(opacity+knit*.12+lip*.32,0.,.98)*coverage;
  if(mode==3){color=vec4(vec3(coverage),1.);return;}
  if(mode==1){color=vec4(vec3(opacity),1.);return;}
  if(mode==2){color=vec4(vec3(clamp((lobe*.75+wide*.25)*sheen,0.,1.))*coverage,1.);return;}
  if(coverage<.025) discard;
  vec3 dye=vec3(.023,.024,.029)*(.78+.22*diffuse);
  dye+=vec3(.025,.033,.045)*pow(1.-mu,2.);
  dye+=vec3(.24,.29,.34)*(lobe*.62+wide*.19)*sheen+vec3(.046)*lip+vec3(.095)*fraying+knit*.017;
  color=vec4(srgb(dye),opacity);
}`;
const prog=gl.createProgram();
for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
  const s=gl.createShader(type); gl.shaderSource(s,source);gl.compileShader(s);
  if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s));
  gl.attachShader(prog,s);gl.deleteShader(s);
}
gl.linkProgram(prog);
if(!gl.getProgramParameter(prog,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(prog));
gl.useProgram(prog);
const U=144,W=88, verts=[], ids=[];
for(let j=0;j<=W;j++)for(let i=0;i<=U;i++)verts.push(i/U,j/W);
for(let j=0;j<W;j++)for(let i=0;i<U;i++){
  const a=j*(U+1)+i,b=a+1,c=a+U+1,d=c+1;ids.push(a,b,c,b,d,c);
}
const vao=gl.createVertexArray();gl.bindVertexArray(vao);
gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(verts),gl.STATIC_DRAW);
gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);gl.enableVertexAttribArray(0);
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(ids),gl.STATIC_DRAW);
gl.enable(gl.DEPTH_TEST);gl.enable(gl.CULL_FACE);gl.clearColor(0,0,0,0);
const names=['aspect','center','layer','load','sidePull','grab','denier','lighting','grain','sheen','mode','holeCount','holes[0]'];
const loc=Object.fromEntries(names.map(n=>[n,gl.getUniformLocation(prog,n)]));
const uni=(n,v)=>gl.uniform1f(loc[n],v);
const draw=()=>gl.drawElements(gl.TRIANGLES,ids.length,gl.UNSIGNED_SHORT,0);
let gx=.47,gy=.56,amount=0,goal=0,velocity=0,side=.55,holes=[],pointer=null,last=0,raf=0,px=0,py=0,tore=false;
const reduced=matchMedia('(prefers-reduced-motion: reduce)');
function animate(t){
  raf=0;
  const dt=clamp(last?(t-last)/1000:1/60,1/150,1/30);last=t;
  if(reduced.matches){amount=goal;velocity=0;}
  else {velocity+=(goal-amount)*155*dt;velocity*=Math.exp(-13*dt);amount=clamp(amount+velocity*dt,0.,1.5);}
  if(Math.abs(goal-amount)<.002&&Math.abs(velocity)<.012){amount=goal;velocity=0;}
  const r=canvas.getBoundingClientRect(), dpr=Math.min(2,devicePixelRatio);
  const width=Math.max(1,Math.round(r.width*dpr)),height=Math.max(1,Math.round(r.height*dpr));
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}
  gl.viewport(0,0,width,height);
  gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
  uni('aspect',width/height);uni('load',amount);uni('sidePull',side);gl.uniform2f(loc.grab,gx,gy);
  uni('denier',+$('denier').value);
  uni('lighting',+$('light').value*Math.PI/180);uni('grain',+$('grain').checked);uni('sheen',+$('sheen').checked);
  gl.uniform1i(loc.mode,+$('mode').value);gl.uniform1i(loc.holeCount,holes.length);
  const packed=new Float32Array(12);holes.forEach((h,i)=>packed.set(h,3*i));gl.uniform3fv(loc['holes[0]'],packed);
  gl.disable(gl.BLEND);uni('layer',0);uni('center',-.91);draw();uni('center',.91);draw();
  gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
  uni('layer',1);draw();
  canvas.dataset.ready='true'; canvas.dataset.holes=holes.length;canvas.dataset.load=amount.toFixed(3);
  if(amount!==goal||velocity) invalidate();
}
function invalidate(){if(!raf)raf=requestAnimationFrame(animate);}
function ui(){
  $('dOut').value=$('denier').value+' D';$('sOut').value=$('strain').value+'%';$('lOut').value=$('light').value+'°';
  $('label').textContent='02 / '+$('mode').selectedOptions[0].textContent;invalidate();
}
function tear(){
  if(holes.length>=4){$('state').textContent='已达到 4 处破口，复原后可再试';return;}
  let x=gx,y=gy;
  if(holes.some(h=>Math.hypot((h[0]-x)*2,h[1]-y)<.105)){
    const fresh=[[.44,.71],[.57,.33],[.43,.35],[.52,.81],[.60,.62]].find(q=>holes.every(h=>Math.hypot((h[0]-q[0])*2,h[1]-q[1])>=.105));
    if(!fresh){$('state').textContent='该处已经破损，请换一个抓点';return;}
    [x,y]=fresh;
  }
  holes.push([x,y,.83+.07*holes.length]);$('state').textContent='破口 '+holes.length+' / 4 · 松手后仍保留';
  invalidate();
}
$('rip').onclick=tear;
$('reset').onclick=()=>{
  holes=[];goal=amount=velocity=0;gx=.47;gy=.56;side=.55;
  $('strain').value=0;$('state').textContent='织物完好';ui();
};
for(const id of controls.slice(0,6))$(id).addEventListener('input',()=>{
  if(id==='strain')goal=+$('strain').value*.012;ui();
});
canvas.addEventListener('pointerdown',e=>{
  if(pointer!==null||e.button!==0)return;
  const r=canvas.getBoundingClientRect(), a=r.width/r.height, w=Math.max(1.92,1.55*a);
  const y=(1-2*(e.clientY-r.top)/r.height)*w/a;
  const v=y/2.66+.5,x=(2*(e.clientX-r.left)/r.width-1)*w-.91-.14*y;
  if(v<.06||v>.94)return;
  const radius=.30+.20*Math.pow(Math.sin(Math.PI*v),1.3)+.08*v;
  if(Math.abs(x)>radius)return;
  gx=.5+Math.asin(clamp(x/radius,-1,1))/(2*Math.PI);gy=v;
  px=e.clientX;py=e.clientY;pointer=e.pointerId;tore=false;
  canvas.setPointerCapture(pointer);invalidate();
});
canvas.addEventListener('pointermove',e=>{
  if(e.pointerId!==pointer)return;
  const dx=e.clientX-px,dy=e.clientY-py;
  side=clamp(dx/60,-1,1);goal=clamp(Math.hypot(dx,dy)/105,0,1.5);
  if(goal>1.22&&!tore){tear();tore=true;}
  $('strain').value=Math.round(clamp(goal/1.2,0,1)*100);ui();
});
for(const event of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(event,e=>{
  if(e.pointerId!==pointer)return;pointer=null;goal=0;$('strain').value=0;ui();
});
canvas.addEventListener('keydown',e=>{
  if(e.key.toLowerCase()==='r')$('reset').click();
  else if(e.key===' '){$('strain').value=goal>.1?0:78;}
  else if(e.key==='ArrowUp'||e.key==='ArrowDown')$('strain').value=clamp(+$('strain').value+(e.key==='ArrowUp'?8:-8),0,100);
  else if(e.key==='ArrowLeft'||e.key==='ArrowRight')gx=clamp(gx+(e.key==='ArrowRight'?.025:-.025),.30,.70);
  else return;
  e.preventDefault();$('strain').dispatchEvent(new Event('input'));
});
canvas.addEventListener('webglcontextlost',ev=>{ev.preventDefault();cancelAnimationFrame(raf);raf=0;fail('WebGL 上下文已丢失。可刷新页面重试。');});
new ResizeObserver(invalidate).observe(canvas);ui();
}
