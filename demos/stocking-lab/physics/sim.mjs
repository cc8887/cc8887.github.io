import {TinyNedoWebGPUSolver} from './nedo/engine.js?v=settle1';
import {NX,NY} from './fixture.mjs';
import {limitTension} from './load-level.mjs';
export async function createSim(mesh,profile=null){
 if(profile?.hardwareOnly&&!navigator.gpu)throw Error("当前浏览器未提供 WebGPU。请在支持 WebGPU 的浏览器中打开此页。");
 const adapter=await navigator.gpu?.requestAdapter(profile?.hardwareOnly?{powerPreference:"high-performance"}:undefined);
 if(!adapter)throw Error('浏览器没有可用的 WebGPU 适配器。可检查浏览器硬件加速是否已开启。');
 if(profile?.hardwareOnly&&(adapter.info?.isFallbackAdapter||adapter.isFallbackAdapter))throw Error('浏览器仅提供软件 WebGPU 适配器；此实验需要硬件 GPU。');
 const device=await adapter.requestDevice({requiredLimits:{maxStorageBuffersPerShaderStage:Math.min(12,adapter.limits.maxStorageBuffersPerShaderStage)},requiredFeatures:adapter.features.has('shader-f16')?['shader-f16']:[]});
 const base=new URL('./nedo',import.meta.url).pathname;
 let error=null;
 device.addEventListener('uncapturederror',e=>{error=e.error});
 device.lost.then(e=>{error=Error('WebGPU：'+e.message)});
 device.pushErrorScope('validation');
 const solver=await TinyNedoWebGPUSolver.load(device,mesh,base,{preferSubgroups:false});
 const compile=await device.popErrorScope();
 if(compile)throw Error(compile.message);
 const read=device.createBuffer({size:mesh.positions.byteLength,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const pins=new Float32Array(mesh.positions.length), dm=mesh.faceDmInv.slice();
 let oldL=NaN,oldR=NaN,oldSoft=NaN;
 const tetMat=profile?mesh.tetMat.slice():null;
 function reset(){
  device.queue.writeBuffer(solver.posCurrBuf,0,mesh.positions);
  const v=new Float32Array(mesh.positions.length);
  mesh.pinned.forEach((p,i)=>v[4*i+3]=p);device.queue.writeBuffer(solver.velCurrBuf,0,v);
 }
 async function step(l,r,soft=.82,interaction=null){
  if(error)throw error;
  l=limitTension(l);r=limitTension(r);
  if(l!==oldL||r!==oldR){
   if(!profile){for(let side=0;side<2;side++)for(let j=0;j<NY;j++){
    const i=(side? (NX-1)*NY:0)+j,k=i*4,t=side?r:l;
    pins.set([mesh.positions[k],mesh.positions[k+1],mesh.positions[k+2]-.052*t,1],k);
   }
   solver.setPinTargets(pins); }
   for(let f=0;f<mesh.clothF;f++){
    const i=f*4;
    const x=(mesh.positions[mesh.faces[i]*4]+mesh.positions[mesh.faces[i+1]*4]+mesh.positions[mesh.faces[i+2]*4])/3;
    const q=.5+.5*Math.tanh(x/.24),t=l+(r-l)*q;
    // Shrink only the column direction. Local material axes can rotate for alternating triangles.
    // b-a is either the along-band edge or its diagonal; the normalized height component gives cos/sin of that basis rotation.
    const a=mesh.faces[i]*4,b=mesh.faces[i+1]*4;
    const dx=Math.hypot(mesh.positions[b]-mesh.positions[a],mesh.positions[b+2]-mesh.positions[a+2]);
    const dy=mesh.positions[b+1]-mesh.positions[a+1], len=Math.hypot(dx,dy);
    const y=(mesh.positions[mesh.faces[i]*4+1]+mesh.positions[mesh.faces[i+1]*4+1]+mesh.positions[mesh.faces[i+2]*4+1])/3;
    const shortening=profile?.shorteningAt?.(y,t)??(profile?.shortening??.155)*t;
    const c=dx/len,s=-dy/len,k=1/(1-shortening)-1;
    const m00=1+k*c*c,m01=k*c*s,m11=1+k*s*s;
    const d=mesh.faceDmInv;
    // Inverse rest matrix times inverse directional rest shrink in tangent coordinates.
    dm[i]=d[i]*m00+d[i+2]*m01;dm[i+1]=d[i+1]*m00+d[i+3]*m01;
    dm[i+2]=d[i]*m01+d[i+2]*m11;dm[i+3]=d[i+1]*m01+d[i+3]*m11;
   }
   device.queue.writeBuffer(solver.clothMetricBuf,0,dm);
   oldL=l;oldR=r;
  }
  if(profile&&soft!==oldSoft){
   const factor=profile.stiffness(soft);
   for(let i=0;i<tetMat.length;i+=4){tetMat[i+1]=mesh.tetMat[i+1]*factor;tetMat[i+2]=mesh.tetMat[i+2]*factor;}
   device.queue.writeBuffer(solver.tetMaterialBuf,0,tetMat);oldSoft=soft;
  }
  const enc=device.createCommandEncoder();
  solver.encodeStep(enc,{dt:1/45,substeps:2,iterations:6,gravity:0,damping:7.2,mu:250,ka:470,floorY:-2,contactRadius:.011,queryRadius:.034,contactStiffness:10500,friction:.25,enableEE:true,...profile?.stepOptions,...interaction});
  enc.copyBufferToBuffer(solver.posCurrBuf,0,read,0,mesh.positions.byteLength);
  device.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);
  const result=new Float32Array(read.getMappedRange()).slice();read.unmap();
  if(error)throw error;
  if(!result.every(Number.isFinite))throw Error('求解不稳定：出现无效坐标');
  return result;
 }
 return {step,reset,tier:solver.isV3?'v3':'v2',precision:solver.hasF16?'FP16':'FP32'};
}
