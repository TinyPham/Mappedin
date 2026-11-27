/** One versioned search session across origin, destination and all stopover fields. */
export function createJourneyPlaceSearch({findIndoor,searchOutdoor,onResults,delayMs=300}={}) {
 let version=0,timer=null,aborter=null;
 function cancel(){version++;clearTimeout(timer);timer=null;aborter?.abort();aborter=null;}
 function search(value,context={}){
  cancel();const query=String(value||'').trim(),token=version;
  const indoor=findIndoor?.(query,context)||[];
  const shouldSearch=query.length>=2&&typeof searchOutdoor==='function';
  onResults?.({query,context,indoor,outdoor:[],pending:shouldSearch,error:false});
  if(!shouldSearch)return;
  timer=setTimeout(async()=>{
   timer=null;const controller=new AbortController();aborter=controller;
   try{
    const outdoor=await searchOutdoor(query,{signal:controller.signal});
    if(version===token&&!controller.signal.aborted)onResults?.({query,context,indoor,outdoor:outdoor||[],pending:false,error:false});
   }catch(error){
    if(version===token&&!controller.signal.aborted)onResults?.({query,context,indoor,outdoor:[],pending:false,error:true});
   }
  },delayMs);
 }
 return Object.freeze({search,cancel});
}
