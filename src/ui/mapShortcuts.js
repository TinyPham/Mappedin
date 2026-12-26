export function shortcutCatalog(tree) {
  return tree.flatMap(c => [
    {...c, key:'cat:'+c.id, ids:c.subcategories.map(s=>Number(s.id))},
    ...c.subcategories.map(s=>({...s, key:'sub:'+s.id, ids:[Number(s.id)], parent:c.vn}))
  ]);
}

export function buildShortcuts(keys,tree,assigned,lang) {
  const catalog = new Map(shortcutCatalog(tree).map(item=>[item.key,item]));
  return keys.flatMap(key=>{
    const item = catalog.get(key);
    if (!item) return [];
    const ids = new Set(assigned.filter(a=>item.ids.includes(Number(a.SubCategoryID))).map(a=>a.MappedinID));
    if (!ids.size) return [];
    const name = item[lang] || item.vn || item.name;
    const label = key==='sub:101' && (lang==='vn'||lang==='en') ? 'WC' : name;
    return [{key,name,label,icon:item.icon,ids}];
  });
}

export function renderShortcutBar(bar,items,choose) {
  bar.replaceChildren();
  bar.hidden = !items.length;
  for (const item of items) {
    const button = document.createElement('button');
    button.type='button';
    button.dataset.shortcut=item.key;
    button.title=item.name;
    button.setAttribute('aria-label',item.name);
    if(item.icon) {
      const icon = document.createElement('img');
      icon.src = item.icon.startsWith('/') ? item.icon : '/icon-category/'+item.icon;
      icon.alt='';
      icon.onerror=()=>icon.remove();
      button.append(icon);
    }
    const label=document.createElement('span');
    label.textContent=item.label;
    button.append(label);
    button.onclick=e=>{e.stopPropagation();choose(item)};
    bar.append(button);
  }
}
