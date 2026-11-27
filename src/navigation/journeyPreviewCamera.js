/** SDK cancelAnimation need not settle animateTo. Abort and external interruption cannot block our queue. */
export async function animateJourneyPreviewCamera(camera,frame,{signal,isCurrent=()=>true,discontinuity=false}={},maxWaitMs=1000){
 if(signal?.aborted||!isCurrent())return false;
 if(discontinuity){camera.cancelAnimation();camera.set(frame);return true;}
 let release;
 const aborted=new Promise(resolve=>{release=resolve;});
 const cancel=()=>{try{camera.cancelAnimation();}finally{release(false);}};
 // Another camera owner can interrupt without aborting our signal. Bound that
 // wait without cancelling the newer owner's animation when the timer expires.
 const timer=setTimeout(()=>release(false),Number.isFinite(maxWaitMs)&&maxWaitMs>0?maxWaitMs:1000);
 signal?.addEventListener('abort',cancel,{once:true});
 try{
  const completed=Promise.resolve(camera.animateTo(frame,{duration:180})).then(()=>true);
  return await Promise.race([completed,aborted])&& !signal?.aborted && isCurrent();
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
}
