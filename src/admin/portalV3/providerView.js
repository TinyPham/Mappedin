const base='/admin/v3/providers';
const transportLabels={fixture:'Giả lập',rest:'REST API',webhook:'Webhook',rabbitmq:'RabbitMQ'};
const healthLabels={fresh:'Còn hiệu lực',stale:'Quá hạn',unknown:'Chưa xác định',partial:'Thiếu dữ liệu',disabled:'Đã tắt',unconnected:'Chưa kết nối thật'};
const decisionLabels={newer:'Đã nhận',gap:'Đã nhận bản chụp qua khoảng trống',duplicate:'Trùng lặp',conflict:'Xung đột',rejected:'Từ chối','out-of-order':'Sự kiện cũ'};
const jobLabels={queued:'Đang chờ',processing:'Đang xử lý',retry:'Chờ thử lại',completed:'Đã hoàn tất','dead-letter':'Dừng xử lý'};

export async function mountProviderView({area,request,status,alive=()=>true,fixtures=true}) {
  const doc=area.ownerDocument;
  const node=(parent,tag,value,cls)=>{
    const child=doc.createElement(tag);
    if(value!==undefined)child.textContent=String(value);
    if(cls)child.className=cls;
    parent.append(child);return child;
  };
  const field=(parent,label,tag='input',value='')=>{
    const input=node(node(parent,'label',label),tag);
    if(tag==='select')input.setAttribute('aria-label',label);
    input.value=value;return input;
  };
  const options=(select,entries)=>{
    select.replaceChildren();
    for(const [value,label] of entries){const item=node(select,'option',label);item.value=value;}
  };
  const section=(label)=>{
    const root=node(area,'details',undefined,'v3-details');
    root.open=true;node(root,'summary',label);return node(root,'div',undefined,'stack-form');
  };
  const post=(path,body)=>request(base+path,{method:'POST',body:JSON.stringify(body)});
  const message=(value,error=false)=>{if(status&&alive()){status.textContent=value;status.classList.toggle('error',error);}};
  let busy=false;
  function button(parent,label,action,primary=false,enabled=()=>true){
    const item=node(parent,'button',label,primary?'primary-button compact':'secondary-button compact');
    item.type='button';item.disabled=!enabled();
    item.onclick=async()=>{
      if(busy||!alive())return;
      busy=true;item.disabled=true;message('Đang xử lý…');
      try{await action();if(status?.textContent==='Đang xử lý…')message('');}
      catch(error){message(error.message||'Không hoàn tất được thao tác.',true);}
      finally{busy=false;item.disabled=!enabled();}
    };
    return item;
  }
  function table(parent,headings,rows,action){
    const table=node(node(parent,'div',undefined,'table-wrap'),'table');
    const head=node(node(table,'thead'),'tr');
    headings.forEach(value=>node(head,'th',value));
    const body=node(table,'tbody');
    rows.forEach((values,index)=>{
      const row=node(body,'tr');values.forEach(value=>node(row,'td',value??'—'));
      if(action)action(node(row,'td'),index);
    });
  }
  const data=await request(base+'/overview');
  if(!alive())return;
  area.replaceChildren();
  const refresh=()=>mountProviderView({area,request,status,alive,fixtures});
  button(area,'Làm mới trạng thái',refresh);
  const profiles=section('Cấu hình nguồn kết nối');
  node(profiles,'p',fixtures?'Môi trường kiểm thử sử dụng dữ liệu giả lập. Hồ sơ REST, webhook và RabbitMQ chỉ lưu khai báo giao thức.':'Hồ sơ REST, webhook và RabbitMQ chỉ lưu khai báo giao thức. Chưa kết nối nguồn thực tế.', 'field-help');
  const source=field(profiles,'Nguồn','select');
  options(source,[['','Thêm nguồn mới'],...data.profiles.map(row=>[row.value.key,row.value.name])]);
  const editor=node(profiles,'div',undefined,'stack-form');
  editor.dataset.scopeEditor='provider';
  editor.dataset.scopeAction='create';
  const key=field(editor,'Mã nguồn'),name=field(editor,'Tên nguồn'),transport=field(editor,'Giao thức','select');
  options(transport,Object.entries(transportLabels).filter(([key])=>fixtures||key!=='fixture'));
  const secret=field(editor,'Tham chiếu bí mật');
  const active=field(editor,'Cho phép sử dụng cấu hình');active.type='checkbox';active.checked=true;
  let revision=0;
  const updateSecret=()=>{secret.disabled=transport.value==='fixture';if(secret.disabled)secret.value='';};
  transport.onchange=updateSecret;
  source.onchange=()=>{
    const row=data.profiles.find(item=>item.value.key===source.value);
    editor.dataset.scopeAction=row?'edit':'create';
    revision=row?.revision??0;key.value=row?.value.key??'';key.readOnly=Boolean(row);
    name.value=row?.value.name??'';transport.value=row?.value.transport??(fixtures?'fixture':'rest');
    secret.value=row?.value.secretRef??'';active.checked=row?.value.active??true;updateSecret();
  };
  updateSecret();
  button(editor,'Lưu cấu hình',async()=>{
    await post('',{expectedRevision:revision,value:{key:key.value.trim(),name:name.value.trim(),transport:transport.value,
      secretRef:transport.value==='fixture'?null:secret.value.trim(),active:active.checked}});
    await refresh();message('Đã lưu cấu hình.');
  },true);
  table(profiles,['Nguồn','Giao thức','Trạng thái','Số sự kiện','Lần nhận gần nhất'],data.profiles.map(row=>{
    const counts=row.receiptSummary??[];
    const last=counts.map(item=>item.LastReceivedAt).filter(Boolean).sort().at(-1);
    return [row.value.name,transportLabels[row.value.transport],healthLabels[row.health],
      counts.map(item=>`${decisionLabels[item.Decision]??item.Decision}: ${item.Total}`).join(' · ')||'—',last??'—'];
  }));
  const mapping=section('Mapping mã ngoài → tài nguyên');
  mapping.dataset.scopeEditor='provider-mapping';
  node(mapping,'p','Chọn tài nguyên trong bản nháp, xem trước thay đổi rồi áp dụng. Phát hành dịch vụ theo quy trình phát hành hiện có.','field-help');
  const resource=field(mapping,'Dịch vụ / tài nguyên','select');
  options(resource,data.mappings.map((row,index)=>[String(index),`${row.serviceName} / ${row.resourceName}`]));
  const provider=field(mapping,'Nguồn','select');
  options(provider,data.profiles.map(row=>[row.value.key,row.value.name]));
  const code=field(mapping,'Mã tài nguyên bên cung cấp');
  const diff=node(mapping,'p',undefined,'field-help');
  let preview=null;
  const apply=button(mapping,'Áp dụng mapping',async()=>{
    if(!preview)throw Error('Xem trước mapping trước khi lưu.');
    await post('/mapping/apply',{mapping:preview.mapping,digest:preview.digest});
    await refresh();message('Đã lưu mapping vào bản nháp.');
  },true,()=>Boolean(preview));
  const resetPreview=()=>{preview=null;apply.disabled=true;diff.textContent='';};
  const chooseResource=()=>{
    const row=data.mappings[Number(resource.value)];
    if(row?.providerKey)provider.value=row.providerKey;
    code.value=row?.externalCode??'';resetPreview();
  };
  resource.onchange=chooseResource;provider.onchange=resetPreview;code.oninput=resetPreview;
  chooseResource();
  const previewButton=button(mapping,'Xem trước mapping',async()=>{
    const row=data.mappings[Number(resource.value)];
    if(!row||!provider.value||!code.value.trim())throw Error('Chọn tài nguyên, nguồn và nhập mã ngoài.');
    const payload={serviceId:row.serviceId,resourceKey:row.resourceKey,providerKey:provider.value,
      externalCode:code.value.trim(),expectedRevision:row.revision};
    const result=await post('/mapping/preview',payload);
    if(data.mappings[Number(resource.value)]!==row||provider.value!==payload.providerKey||code.value.trim()!==payload.externalCode)
      throw Error('Mapping đã thay đổi. Xem trước lại.');
    preview={mapping:payload,digest:result.digest};
    diff.textContent=`${result.before?result.before.providerKey+' / '+result.before.code:'Chưa gán'} → ${result.after.providerKey} / ${result.after.code}`;
    apply.disabled=false;message('Đã kiểm tra mapping.');
  });
  // Preview is visually before apply.
  mapping.insertBefore(previewButton,apply);
  table(mapping,['Dịch vụ','Tài nguyên','Nguồn','Mã ngoài','Kỳ lưu trú','Trạng thái','Sequence','Quan sát'],data.mappings.flatMap(row=>{
    const observations=row.observations.length?row.observations:[{status:'unknown'}];
    return observations.map(item=>[row.serviceName,row.resourceName,row.providerKey,row.externalCode,
      item.period||null,healthLabels[item.status],item.sequence,item.observedAt]);
  }));
  if(!fixtures)return;
  const fixture=section('Nhận và đối chiếu fixture');
  const pullProviders=data.profiles.filter(row=>row.value.active&&row.capabilities.fixtureIngest);
  const pullGroup=node(fixture,'fieldset',undefined,'v3-details');
  node(pullGroup,'legend','Kéo bản chụp REST giả lập');
  const pull=node(pullGroup,'div',undefined,'stack-form');
  node(pull,'p','Chỉ dùng fixture để kéo bản chụp cho các tài nguyên đã gán cho nguồn đã chọn.','field-help');
  const pullSource=field(pull,'Nguồn kéo giả lập','select');
  options(pullSource,pullProviders.map(row=>[row.value.key,row.value.name]));
  const pullScenario=field(pull,'Kịch bản REST giả lập','select');
  options(pullScenario,[['snapshot','Bản chụp hợp lệ'],['timeout','Quá thời gian ở lần thử đầu'],['malformed','Phản hồi sai định dạng']]);
  const pullScope=node(pull,'p',undefined,'field-help');
  pullSource.onchange=()=>{
    const count=data.mappings.filter(row=>row.providerKey===pullSource.value).length;
    pullScope.textContent=pullSource.value?`${count} tài nguyên đã gán cho nguồn này.`:'Không có nguồn giả lập đang hoạt động.';
  };
  pullSource.onchange();
  let pullSubmission;
  button(pull,'Kéo bản chụp',async()=>{
    const row=pullProviders.find(item=>item.value.key===pullSource.value);
    if(!row)throw Error('Chọn nguồn giả lập đang hoạt động.');
    const providerKey=row.value.key,payload={expectedRevision:row.revision,scenario:pullScenario.value};
    const draft=JSON.stringify([providerKey,payload]);
    if(pullSubmission?.draft!==draft)pullSubmission={draft,runId:doc.defaultView.crypto.randomUUID()};
    const {runId}=pullSubmission;
    const result=await post('/'+encodeURIComponent(providerKey)+'/rest-pull',{runId,...payload});
    if(result?.runId!==runId)throw Error('Không xác nhận được lượt kéo. Gửi lại để kiểm tra.');
    pullSubmission=null;
    showOutcome(result);
  },true,()=>pullProviders.length>0);

  const fixtureSource=field(fixture,'Nguồn giả lập','select');
  options(fixtureSource,data.profiles.filter(row=>row.capabilities.fixtureIngest).map(row=>[row.value.key,row.value.name]));
  const mode=field(fixture,'Chế độ','select');
  options(mode,[['events','Sự kiện rời rạc'],['snapshot','Đối chiếu bản chụp']]);
  const protocol=field(fixture,'Giao thức nhận giả lập','select');
  options(protocol,[['manual','Nhập JSON'],['webhook','Webhook có chữ ký giả lập'],['rabbitmq','RabbitMQ giả lập']]);
  const scenario=field(fixture,'Kịch bản nhận giả lập','select');
  const protocolScenarios={webhook:[['valid','Chữ ký hợp lệ'],['tampered','Nội dung bị sửa'],['stale','Chữ ký hết hạn']],
    rabbitmq:[['valid','Nhận thành công'],['retry-once','Lỗi tạm thời lần đầu'],['retry-limit','Lỗi đến giới hạn thử lại'],['malformed','Nội dung sai định dạng']]};
  const updateProtocol=()=>{
    const cases=protocolScenarios[protocol.value];
    scenario.disabled=!cases;
    options(scenario,cases??[]);
    mode.disabled=Boolean(cases);
    if(cases)mode.value='events';
  };
  protocol.onchange=updateProtocol;updateProtocol();
  node(fixture,'p','Webhook và RabbitMQ mô phỏng một sự kiện qua hàng đợi kiểm thử. Không sử dụng endpoint, broker hay bí mật của đối tác.','field-help');
  const input=field(fixture,'JSON danh sách sự kiện','textarea');input.rows=10;
  const fixtureHint=node(fixture,'p','Tối đa 100 sự kiện / 64 KiB. Gửi lại cùng eventId để kiểm tra trùng lặp. Dữ liệu hết TTL hiển thị quá hạn.','field-help');
  button(fixture,'Tạo JSON mẫu',async()=>{
    const mapped=data.mappings.filter(item=>item.providerKey===fixtureSource.value&&item.externalCode);
    if(!mapped.length)throw Error('Gán mapping cho nguồn giả lập trước.');
    const sample=mode.value==='snapshot'?mapped:mapped.slice(0,1);
    if(sample.length>100)throw Error('JSON mẫu hỗ trợ tối đa 100 tài nguyên.');
    const observedAt=new Date().toISOString();
    const checkIn=observedAt.slice(0,10),checkOut=new Date(Date.parse(observedAt)+86400000).toISOString().slice(0,10);
    input.value=JSON.stringify(sample.map(row=>({
      schemaVersion:1,eventId:doc.defaultView.crypto.randomUUID(),resourceId:row.externalCode,
      sequence:Math.max(0,...row.observations.filter(item=>row.kind!=='hotel'||item.period===`${checkIn}/${checkOut}`)
        .map(item=>item.sequence??0))+1,observedAt,kind:row.kind,
      data:row.kind==='parking'?{total:20,occupied:7,available:13}:{checkIn,checkOut,availableRooms:4}
    })),null,2);
    fixtureHint.textContent='Có thể sửa JSON mẫu trước khi gửi.';
  });
  const outcomes=node(fixture,'div');
  let submission;
  function showOutcome(result) {
    if(!alive())return;
    jobs=[result,...jobs.filter(row=>row.runId!==result.runId)].slice(0,100);
    renderQueue();
    outcomes.replaceChildren();
    node(outcomes,'p',`${jobLabels[result.status]??result.status} · ${result.runId} · Lượt thử ${result.attemptCount}`);
    if(result.errorCode)node(outcomes,'p',result.errorCode);
    if(result.availableAt)node(outcomes,'p',`Có thể thử lại từ ${new Date(result.availableAt).toLocaleString('vi-VN')}.`);
    if(['queued','processing','retry'].includes(result.status))
      button(outcomes,'Kiểm tra / thử lại',()=>resume(result.providerKey,result.runId));
    if(result.status!=='completed'){
      message(jobLabels[result.status]??result.status,result.status==='dead-letter');
      return;
    }
    if(result.mode==='snapshot')node(outcomes,'p',result.missingMappings.length
      ?'Thiếu tài nguyên: '+result.missingMappings.map(item=>item.externalCode).join(', ')+'. Dữ liệu cũ tiếp tục hết hạn theo TTL.'
      :'Bản chụp đã bao phủ tất cả tài nguyên được gán.');
    table(outcomes,['Dòng','Mã sự kiện','Kết quả','Lý do','Thiếu sequence'],result.outcomes.map(row=>[
      row.row,row.eventId,decisionLabels[row.decision]??row.decision,row.reason,row.missingSequences]));
    message('Đã lưu kết quả mô phỏng. Làm mới trạng thái để xem sức khỏe nguồn.');
  }
  const reconcile=(providerKey,body)=>post('/'+encodeURIComponent(providerKey)+'/reconcile',body);
  async function resume(providerKey,runId) {
    showOutcome(await reconcile(providerKey,{runId}));
  }
  button(fixture,'Đối chiếu fixture',async()=>{
    if(!fixtureSource.value)throw Error('Chọn nguồn giả lập đang hoạt động.');
    let events;
    try {events=JSON.parse(input.value);}
    catch {throw Error('Nhập danh sách sự kiện JSON hợp lệ.');}
    const providerKey=fixtureSource.value,payload={mode:mode.value,events};
    if(protocol.value!=='manual'){
      if(!Array.isArray(events)||events.length!==1)throw Error('Fixture giao thức yêu cầu đúng một sự kiện.');
      payload.transport={protocol:protocol.value,scenario:scenario.value};
    }
    const draft=JSON.stringify([providerKey,payload]);
    if(submission?.draft!==draft)submission={draft,runId:doc.defaultView.crypto.randomUUID()};
    const result=await reconcile(providerKey,{...payload,runId:submission.runId});
    submission=null;
    showOutcome(result);
  },true);
  const queue=section('Hàng đợi fixture');
  let jobs=data.jobs??[];
  function renderQueue(){
    queue.replaceChildren();
    if(!jobs.length)node(queue,'p','Chưa có lượt nhận fixture.');
    else table(queue,['Nguồn','Lượt đối chiếu','Trạng thái','Lượt thử','Lý do','Người thao tác','Thao tác'],
      jobs.map(row=>[row.providerKey,row.runId,jobLabels[row.status]??row.status,row.attemptCount,row.errorCode,row.lastActor]),
      (cell,index)=>{
        const row=jobs[index];
        if(row.status!=='dead-letter')button(cell,row.status==='completed'?'Xem kết quả':'Mở lượt đối chiếu',()=>resume(row.providerKey,row.runId));
      });
  }
  renderQueue();
  const history=section('Lịch sử tiếp nhận (100 gần nhất)');
  table(history,['Nguồn','Lượt đối chiếu','Chế độ','Số sự kiện','Thiếu tài nguyên','Hoàn tất'],(data.runs??[]).map(row=>[
    row.ProviderKey,row.RunId,row.Mode,row.eventCount,row.missingMappings.map(item=>item.externalCode).join(', ')||'—',row.CompletedAt]));
  table(history,['Nguồn','Lượt đối chiếu','Dòng','Mã sự kiện','Kết quả','Lý do','Thiếu sequence','Thời điểm nhận'],data.receipts.map(row=>[
    row.ProviderKey,row.RunId,row.RowNumber,row.EventId,decisionLabels[row.Decision]??row.Decision,row.Reason,row.MissingSequences,row.ReceivedAt]));
}


