const template='\uFEFFplace_id,name_vi,name_en,description_vi,phone,type,synonyms,active\r\n,Quầy thông tin,Information desk,Hỗ trợ hành khách,,poi,thông tin|hỗ trợ,true\r\n';

export function mountPlaceImport(parent,{request,onSaved}) {
  const node=(container,tag,text)=>{
    const child=container.ownerDocument.createElement(tag);
    if(text!==undefined) child.textContent=text;
    container.append(child);return child;
  };
  const root=node(parent,'details');root.className='v3-details';
  node(root,'summary','Nhập nhiều hồ sơ từ CSV');
  const body=node(root,'div');body.className='stack-form';
  body.dataset.scopeEditor='place-import';
  node(body,'p','Tối đa 100 dòng. Để trống place_id nếu tạo địa điểm. Ô trống giữ nguyên giá trị. Dùng #CLEAR để xóa một giá trị hoặc danh sách.');
  const download=node(body,'button','Tải CSV mẫu');download.type='button';download.className='secondary-button compact';
  download.onclick=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([template],{type:'text/csv;charset=utf-8'}));
    link.download='mau-ho-so-dia-diem.csv';link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  const file=node(node(body,'label','Chọn tệp CSV'),'input');file.type='file';file.accept='.csv,text/csv';
  const actions=node(body,'div');actions.className='v3-toolbar';
  const preview=node(actions,'button','Xem trước tệp');preview.type='button';preview.className='secondary-button compact';
  const apply=node(actions,'button','Áp dụng vào bản nháp');apply.type='button';apply.className='primary-button compact';apply.disabled=true;
  const status=node(body,'p');status.setAttribute('role','status');status.className='form-message';
  const result=node(body,'div');
  let checked=null, busy=false;
  const reset=()=>{checked=null;apply.disabled=true;result.replaceChildren();status.textContent='';};
  file.addEventListener('change',reset);
  function render(data) {
    result.replaceChildren();
    const table=node(node(result,'div'),'table');table.parentElement.className='table-wrap';
    const heading=node(node(table,'thead'),'tr');
    for(const title of ['Dòng','Hồ sơ','Thay đổi trước và sau','Kết quả kiểm tra']) node(heading,'th',title);
    const content=node(table,'tbody');
    for(const row of data.rows) {
      const tr=node(content,'tr');
      node(tr,'td',row.line);node(tr,'td',row.name||row.placeId||'Địa điểm mới');
      const fields=node(node(tr,'td'),'ul');
      for(const diff of row.changes) {
        const value=x=>x==null?'—':String(x).slice(0,200);
        node(fields,'li',`${diff.field} · ${value(diff.before)} → ${value(diff.after)}`);
      }
      node(tr,'td',row.issue??'Hợp lệ');
    }
  }
  async function run(job) {
    if(busy)return;
    busy=true;file.disabled=preview.disabled=apply.disabled=true;
    status.classList.remove('error');status.textContent='Đang kiểm tra…';
    try {await job();}catch(error){status.textContent=error.message;status.classList.add('error');}
    finally {busy=false;file.disabled=preview.disabled=false;apply.disabled=!checked?.ready;}
  }
  const post=(action,body)=>request(`/admin/v3/place-import/${action}`,{method:'POST',body:JSON.stringify(body)});
  preview.onclick=()=>void run(async()=>{
    reset();
    const source=file.files?.[0];
    if(!source||source.size>512*1024) throw Error('Chọn tệp CSV không quá 512 KiB.');
    const csv=new TextDecoder('utf-8',{fatal:true}).decode(await source.arrayBuffer());
    const data=await post('preview',{csv});
    checked={csv,digest:data.digest,ready:data.ready};render(data);
    status.textContent=data.ready?`Đã kiểm tra ${data.rows.length} dòng. Bạn có thể áp dụng vào bản nháp.`:'Tệp có lỗi hoặc đã được áp dụng.';
  });
  apply.onclick=()=>void run(async()=>{
    const payload=checked;checked=null;
    const data=await post('apply',{csv:payload.csv,digest:payload.digest});
    status.textContent=`Đã lưu ${data.applied.length} hồ sơ vào bản nháp.`;
    onSaved?.();
  });
}
