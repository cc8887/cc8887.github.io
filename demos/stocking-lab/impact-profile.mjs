import {H,profileSize} from './native-shape.mjs?v=clearance1';

const sectors=profileSize/(H*3);
const idx=(row,s)=>3*(row*sectors+(s+sectors)%sectors);

// Filter only the displacement relative to the loaded pre-pull shape.
// The static indentation is not smoothed away. A broad motion survives
// without a temporal delay; isolated bumps lose contrast in both axes.
export function impactProfile(pose,loaded,releaseStep){
 if(!loaded||releaseStep<1||releaseStep>=92)return pose;
 const ramp=x=>x*x*(3-2*x);
 const amount=ramp(Math.min(1,releaseStep/4))*ramp(Math.min(1,(92-releaseStep)/15));
 let a=new Float32Array(profileSize),b=new Float32Array(profileSize);
 for(let i=0;i<profileSize;i++)a[i]=pose[i]-loaded[i];
 for(let pass=0;pass<2;pass++){
  for(let j=0;j<H;j++)for(let s=0;s<sectors;s++){
   const i=idx(j,s),l=idx(j,s-1),r=idx(j,s+1);
   for(let c=0;c<3;c++)b[i+c]=.6*a[i+c]+.2*(a[l+c]+a[r+c]);
  }
  [a,b]=[b,a];
 }
 for(let j=0;j<H;j++)for(let s=0;s<sectors;s++){
  const i=idx(j,s),u=idx(Math.min(H-1,j+1),s),d=idx(Math.max(0,j-1),s);
  for(let c=0;c<3;c++){
   const k=i+c;
   const smooth=j===0||j===H-1?pose[k]-loaded[k]:.72*a[k]+.14*(a[u+c]+a[d+c]);
   b[k]=pose[k]+amount*(loaded[k]+smooth-pose[k]);
  }
 }
 return b;
}
