const statuses={pending:'Đang chờ đối tác',confirmed:'Đã xác nhận',failed:'Thất bại',cancelled:'Đã hủy',expired:'Hết hạn'};
const scenarios={timeout:'Mô phỏng timeout',confirmed:'Mô phỏng xác nhận',failed:'Mô phỏng thất bại',cancelled:'Mô phỏng hủy'};
function el(parent,tag,text) {
  const node=parent.ownerDocument.createElement(tag);
  if(text!==undefined) node.textContent=text;
  parent.append(node);
  return node;
}
function button(parent,label,action) {
  const node=el(parent,'button',label);node.type='button';node.className='secondary-button compact';
  node.addEventListener('click',action);return node;
}
function date(value) {return value?new Date(value).toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'}):'—';}

/** request uses the same authenticated API helper as createPortalV3View. */
export function mountBookingView(root,{request,channel,fixtures=true}) {
  const base=`/admin/v3/bookings/${encodeURIComponent(channel)}`;
  root.replaceChildren();
  let disposed=false,sequence=0,offset=0;
  const title=el(root,'h3','Yêu cầu đặt chỗ');
  el(root,'p',fixtures?'Chỉ các liên kết thử nghiệm .test có thể nhận kết quả mô phỏng. Giờ hiển thị theo Việt Nam.':'Giờ hiển thị theo Việt Nam. Chưa kết nối xác nhận tự động từ đối tác.');
  const toolbar=el(root,'div');const status=el(root,'p');status.setAttribute('role','status');
  const rows=el(root,'div');rows.className='stack-form';
  const previous=button(toolbar,'Trang trước',()=>{offset=Math.max(0,offset-50);void load();});
  const refresh=button(toolbar,'Tải lại',()=>void load());
  const next=button(toolbar,'Trang sau',()=>{offset+=50;void load();});
  function message(value){if(!disposed) status.textContent=value;}
  function render(row) {
    const card=el(rows,'fieldset');el(card,'legend',`${statuses[row.status]??row.status} · ${row.id}`);
    el(card,'p',`Dịch vụ: ${row.serviceId} · Hành động: ${row.actionKey}`);
    el(card,'p',`Tạo: ${date(row.createdAt)} · Chuyển đối tác: ${date(row.handoffAt)} · Hết hạn: ${date(row.expiresAt)}`);
    const eventHost=el(card,'div');
    button(card,'Lịch sử mô phỏng',async()=>{
      try {
        const result=await request(`${base}/${encodeURIComponent(row.id)}/events`);
        if(disposed||!card.isConnected) return;
        eventHost.replaceChildren();
        if(!result.items.length) el(eventHost,'p','Chưa có sự kiện.');
        for(const event of result.items) el(eventHost,'p',`${date(event.receivedAt)} · ${scenarios[event.scenario]??event.scenario} · ${statuses[event.beforeStatus]} → ${statuses[event.afterStatus]} · ${event.actor}`);
      } catch(error){message(error.message);}
    });
    if(!fixtures||!row.fixture) return;
    const form=el(card,'form');form.className='form-grid';
    const choiceLabel=el(form,'label','Kết quả thử nghiệm');const choice=el(choiceLabel,'select');
    for(const [key,label] of Object.entries(scenarios)) el(choice,'option',label).value=key;
    const lateLabel=el(form,'label','Thời điểm quan sát (UTC ISO, tùy chọn để mô phỏng sự kiện đến muộn)');
    const observed=el(lateLabel,'input');observed.type='text';observed.placeholder='2026-11-26T01:00:00.000Z';
    const submit=el(form,'button','Ghi nhận kết quả mô phỏng');submit.type='submit';submit.className='primary-button compact';
    let pending;
    form.addEventListener('submit',async event=>{
      event.preventDefault();if(submit.disabled) return;
      const raw=observed.value.trim();
      const timestamp=raw?Date.parse(raw):Date.now();
      if(raw&&(!/Z$/i.test(raw)||!Number.isFinite(timestamp))) {message('Nhập thời điểm UTC hợp lệ kết thúc bằng Z.');return;}
      const signature=`${choice.value}|${raw}`;
      if(!pending||pending.signature!==signature) pending={signature,body:{eventId:crypto.randomUUID(),scenario:choice.value,observedAt:timestamp}};
      submit.disabled=true;choice.disabled=true;observed.disabled=true;
      try {
        await request(`${base}/${encodeURIComponent(row.id)}/fixture-outcome`,{method:'POST',body:JSON.stringify(pending.body)});
        pending=undefined;await load();message('Đã ghi nhận kết quả mô phỏng.');
      } catch(error){message(error.message);}
      finally {submit.disabled=false;choice.disabled=false;observed.disabled=false;}
    });
  }
  async function load() {
    const token=++sequence;message('Đang tải…');previous.disabled=next.disabled=refresh.disabled=true;
    try {
      const data=await request(`${base}?offset=${offset}&limit=50`);
      if(disposed||token!==sequence) return;
      rows.replaceChildren();
      if(!data.items.length) el(rows,'p','Chưa có yêu cầu đặt chỗ.');
      for(const row of data.items) render(row);
      previous.disabled=offset===0;next.disabled=data.nextOffset===null;message('');
    } catch(error){if(!disposed&&token===sequence){message(error.message);previous.disabled=offset===0;}}
    finally {if(!disposed&&token===sequence) refresh.disabled=false;}
  }
  void load();
  return ()=>{disposed=true;sequence++;};
}
