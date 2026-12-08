export function bindSelectAllChannels(selectAll, controls) {
  function sync() {
    selectAll.checked=controls.every(control=>control.checked);
    selectAll.indeterminate=!selectAll.checked&&controls.some(control=>control.checked);
  }
  selectAll.addEventListener('change',()=>{
    for(const control of controls) control.checked=selectAll.checked;
    sync();
  });
  for(const control of controls) control.addEventListener('change',sync);
  sync();
}
