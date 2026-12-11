import * as T from './vendor/three.module.js';
import {MAX_HOLES} from './tear-uv.mjs';
import {cuffUV} from './whole-shape.mjs';
export function stockingMaterial(holes){
 const holeData=Array.from({length:MAX_HOLES},()=>new T.Vector4(-2,-2,.001,.001));
 const direction=new Float32Array(MAX_HOLES);
 const mat=new T.MeshStandardMaterial({color:0xffffff,roughness:.61,side:T.FrontSide,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1});
 mat.customProgramCacheKey=()=>'whole-stocking-uv2';
 mat.onBeforeCompile=shader=>{
   shader.uniforms.tearUV={value:holeData};
   shader.uniforms.tearShear={value:direction};
   shader.vertexShader=shader.vertexShader
    .replace('#include <common>','#include <common>\nattribute float liftStrain; varying vec2 vStockUV; varying float vStrain;')
    .replace('#include <begin_vertex>','#include <begin_vertex>\nvStockUV=uv; vStrain=liftStrain;');
   shader.fragmentShader=shader.fragmentShader
    .replace('#include <common>',`#include <common>
     varying vec2 vStockUV; varying float vStrain;
     uniform vec4 tearUV[${MAX_HOLES}]; uniform float tearShear[${MAX_HOLES}];`)
    .replace('#include <color_fragment>',`#include <color_fragment>
     float band=smoothstep(${(cuffUV-.002).toFixed(6)},${(cuffUV+.001).toFixed(6)},vStockUV.y);
     vec2 knit=vStockUV*vec2(132.0,358.0);
     float loom=(sin(knit.x*6.283185)*sin(knit.y*6.283185));
     loom*=1.0-smoothstep(.33,.91,max(fwidth(knit.x),fwidth(knit.y)));
     float graze=1.0-abs(dot(normalize(vNormal),normalize(vViewPosition)));
     float stretch=smoothstep(.02,.49,vStrain);
     float coverage=clamp(.60+.25*graze-.23*stretch+.052*loom,0.18,.97);
     vec3 nylon=mix(vec3(.042,.019,.014),vec3(.060,.087,.099),band);
     float ribs=(1.0-smoothstep(.28,.84,fwidth(knit.x)))*sin(knit.x*6.283185);
     nylon *= 1.0+.10*loom+band*(.14*ribs+.24*stretch);
     float fray=0.0;
     for(int i=0;i<${MAX_HOLES};i++){
      vec4 h=tearUV[i]; if(h.y<0.0) continue;
      vec2 d=vec2(fract(vStockUV.x-h.x+.5)-.5,vStockUV.y-h.y);
      d.x-=tearShear[i]*.35*d.y;
      vec2 p=d/max(h.zw,vec2(.001));
      float a=atan(p.y,p.x),l=length(p);
      float jag=.92+.09*sin(7.0*a+float(i))+.055*sin(19.0*a+2.3*float(i));
      float edgeAA=clamp(fwidth(l),.022,.15);
      float cut=1.0-smoothstep(jag-edgeAA,jag+edgeAA,l);
      float threads=pow(.5+.5*sin(knit.x*6.283185),12.0);
      float runs=(1.0-smoothstep(.06,.24,abs(p.x)))*smoothstep(.70,1.05,abs(p.y))*(1.0-smoothstep(1.35,3.1,abs(p.y)));
      fray=max(fray,threads*max(runs,(1.0-smoothstep(.03,.22,abs(l-jag)))));
      coverage *= 1.0-cut*(1.0-.66*threads*smoothstep(.47,.98,l));
     }
     float textileAlpha = max(coverage,mix(0.0,.96,band)*(coverage/max(.60+.25*graze-.23*stretch+.052*loom,.18)));
     if(textileAlpha<.024) discard;
     diffuseColor.rgb=nylon+fray*.21;
     diffuseColor.a*=clamp(textileAlpha,0.0,1.0);`);
 };
 return {mat,update(){
  for(let i=0;i<MAX_HOLES;i++){
   const h=holes[i];
   if(h){holeData[i].set(h.u,h.v,h.width,h.height);direction[i]=h.bend;}
   else{holeData[i].set(-2,-2,.001,.001);direction[i]=0;}
  }
 }};
}
